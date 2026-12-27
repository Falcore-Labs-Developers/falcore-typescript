import { APIConnectionError, FalcoreError } from "./errors.js";
import type { Falcore } from "./client.js";
import type { RequestOptions } from "./core.js";
import type { EditorContext } from "./editor.js";
import type { Envelope, FalcoreFile, Frame, ToolCall, ToolCallResult, ToolCapabilities, ToolResult } from "./models.js";
import { planMarkdownOf } from "./models.js";
import type { FileInput, ToolDef } from "./resources.js";
import { finalFromFrames, type Stream } from "./streaming.js";

// ------------------------------------------------------------------------------------------------ tool runner
/** @internal What `catalyst.toolRunner` adds so the tools belong to a session. */
export interface RunnerScope {
  session(): string;
  clientIdFor(session: string): string;
  register(defs: ToolDef[], session: string, mode: "upsert" | "replace" | "delete", capabilities?: ToolCapabilities): Promise<unknown>;
}

/** What a tool handler gets next to the call: the run's session and ways to fetch the call's files. */
export interface ToolContext {
  session_id: string;
  /** The `<client_id>:<session_id>` sent to the API. */
  client_id: string;
  /** Every call of the turn this one belongs to, in `sequence` order (a single call is a batch of one). */
  batch: readonly ToolCall[];
  /** A short-lived link to one of `call.files` (`POST /v1/download`). Download it before the link expires. */
  fileUrl(file: FalcoreFile | string, options?: { format?: string }): Promise<string>;
  /** Download one of `call.files`: to `dest` (Node; returns the path) or as bytes. */
  download(file: FalcoreFile | string, dest?: string, options?: { format?: string }): Promise<string | Uint8Array>;
}

/**
 * Runs one tool call. Return data (an object, or any value: it becomes `{ success: true, data }`), return `toolResult.fail("why")` to report a
 * failure without throwing, or throw (the message, cut to 500 characters, becomes `{ success: false, error }`).
 */
export type ToolHandler = (call: ToolCall, ctx: ToolContext) => unknown | Promise<unknown>;

const BRANDED = new WeakSet<object>();
const brand = (r: ToolResult): ToolResult => { BRANDED.add(r); return r; };

/**
 * Build a result a handler returns as it is, so it can say `success: false` (or carry a `failed` list) without an exception.
 * `ok(data)` is `{ success: true, data }`; `fail(message, data?)` is `{ success: false, error, data? }`.
 */
export const toolResult = {
  ok: (data?: Record<string, unknown> | null): ToolResult => brand({ success: true, data: data ?? null }),
  fail: (error: string, data?: Record<string, unknown> | null): ToolResult => brand({ success: false, error: error.slice(0, 500), ...(data ? { data } : {}) }),
};

/** The error a call gets when the call it depends on failed (the contract's exact words). */
export const SKIPPED_DEPENDENCY = "skipped: dependency failed";

/** Turn what a handler returned (or threw) into the `result` of a `client_tool_results` entry. */
function toResult(v: unknown): ToolResult {
  if (v && typeof v === "object" && BRANDED.has(v)) return v as ToolResult;
  return { success: true, data: v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : v === undefined || v === null ? null : { value: v } };
}

/** The tool calls of one turn, in the order to run them: by `sequence` when the server numbered them, else as they arrived. Repeats are dropped. */
export function orderCalls(calls: ToolCall[]): ToolCall[] {
  const seen = new Set<string>();
  const unique = calls.filter((c) => {
    if (!c.tool_call_id) return true;
    if (seen.has(c.tool_call_id)) return false;
    seen.add(c.tool_call_id);
    return true;
  });
  return unique.map((c, i) => ({ c, i })).sort((a, b) => (a.c.sequence ?? 0) - (b.c.sequence ?? 0) || a.i - b.i).map((x) => x.c);
}

/** One call and what became of it, as `runner.log` and `onToolResult` report it. */
export interface ToolOutcome { call: ToolCall; result: ToolResult; skipped: boolean; ms: number }

export interface ToolRunnerOptions {
  /** Called before every turn: what the editor shows now (`editor_get_state` is the same shape). */
  editorContext?: () => EditorContext | Record<string, unknown> | Promise<EditorContext | Record<string, unknown>>;
  /** Most chat turns one `run()` may take. Default 25. */
  maxTurns?: number;
  /** Registered with the tools: `{ multi_call: true, max_calls: 16 }` asks for several calls per turn. */
  capabilities?: ToolCapabilities;
  /** Give up on one handler after this many ms and report `success: false` (default: no limit). */
  handlerTimeoutMs?: number;
  /**
   * Send at most this many answers per request. The agent waits until every call is answered, so you may answer a batch in pieces (for
   * example after each slow call). Default: all in one request.
   */
  resultsPerRequest?: number;
  /** How many times a dropped stream is picked up again where it stopped (`requests.events`). Default 2. */
  maxStreamResumes?: number;
  /** @internal */
  scope?: RunnerScope;
}

/** Run the agent's calls to tools in YOUR editor or plugin: register definitions, then `run()` answers each `tool_call` with `client_tool_result(s)`. */
export class ClientToolRunner {
  private readonly handlers = new Map<string, ToolHandler>();
  private defs: ToolDef[] = [];
  private readonly registered = new Set<string>();
  /** Every call run so far and its result, oldest first. */
  readonly log: ToolOutcome[] = [];
  constructor(private readonly client: Falcore, readonly clientId: string, private readonly opts: ToolRunnerOptions = {}) {}

  tool(name: string, def: { description: string; input_schema?: Record<string, unknown> }, handler: ToolHandler): this {
    this.handlers.set(name, handler);
    this.defs = [...this.defs.filter((d) => d.name !== name), { name, description: def.description, input_schema: def.input_schema ?? { type: "object", properties: {} } }];
    return this;
  }
  /** Add several tools in one go: the façade of {@link EDITOR_TOOLS} with `handlers` keyed by tool name. A tool without a handler fails with "No handler". */
  tools(defs: ToolDef[], handlers: Record<string, ToolHandler>): this {
    for (const d of defs) {
      const h = handlers[d.name];
      if (h) this.tool(d.name, { description: d.description, ...(d.input_schema ? { input_schema: d.input_schema } : {}) }, h);
      else this.defs = [...this.defs.filter((x) => x.name !== d.name), { ...d }];
    }
    return this;
  }
  get definitions(): ToolDef[] { return [...this.defs]; }
  /** Tell the API which tools you can run. From `catalyst.toolRunner` they are registered for the session (the client's own unless `session_id` is given). */
  register(mode: "upsert" | "replace" | "delete" = "replace", session_id?: string): Promise<unknown> {
    const scope = this.opts.scope;
    return scope
      ? scope.register(this.defs, session_id ?? scope.session(), mode, this.opts.capabilities)
      : this.client.tools.register(this.clientId, this.defs, mode, this.opts.capabilities ? { capabilities: this.opts.capabilities } : undefined);
  }

  /** Run one call: handler, timeout, and the failure rules. Never throws. */
  private async execute(call: ToolCall, batch: readonly ToolCall[], sessionId: string, wire: string): Promise<ToolResult> {
    const handler = this.handlers.get(call.tool_name);
    const ctx: ToolContext = {
      session_id: sessionId, client_id: wire, batch,
      fileUrl: async (file, options) => {
        const id = typeof file === "string" ? file : file.file_id;
        return (await this.client.files.url({ session_id: sessionId, file_id: id, ...(options?.format ? { format: options.format } : {}) })).url;
      },
      download: (file, dest, options) => {
        const id = typeof file === "string" ? file : file.file_id;
        return this.client.files.download({ session_id: sessionId, file_id: id, ...(options?.format ? { format: options.format } : {}) }, dest);
      },
    };
    try {
      if (!handler) throw new FalcoreError(`No handler registered for tool ${JSON.stringify(call.tool_name)}.`);
      const limit = this.opts.handlerTimeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const work = Promise.resolve().then(() => handler(call, ctx));
      const v = limit
        ? await Promise.race([work, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new FalcoreError(`Tool ${call.tool_name} took longer than ${limit} ms.`)), limit); })]).finally(() => clearTimeout(timer))
        : await work;
      return toResult(v);
    } catch (e) {
      return { success: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 500) };
    }
  }

  /** Read one turn's frames; a dropped connection is picked up again from the last event the server sent. */
  private async collect(stream: Stream, onFrame?: (f: Frame) => void): Promise<Frame[]> {
    const frames: Frame[] = [];
    let current = stream;
    for (let resumes = 0; ; resumes++) {
      try {
        for await (const f of current) { frames.push(f); onFrame?.(f); }
        return frames;
      } catch (e) {
        const id = current.requestId ?? frames.find((f) => f.request_id)?.request_id;
        const last = current.lastEventId;
        const done = frames.some((f) => f.event === "done" || f.event === "error" || f.event === "cancelled");
        if (done || !(e instanceof APIConnectionError) || resumes >= (this.opts.maxStreamResumes ?? 2) || !id) throw e;
        current = await this.client.requests.events(id, last !== undefined ? { after: last } : {});
      }
    }
  }

  async run(p: { session_id?: string; message?: string; video_id?: string; onFrame?: (f: Frame) => void; uploadVideo?: () => FileInput | Promise<FileInput>; onToolResult?: (o: ToolOutcome) => void; request?: RequestOptions }): Promise<Envelope> {
    let pending: ToolCallResult[] = [];
    let videoId = p.video_id;
    const max = this.opts.maxTurns ?? 25;
    const scope = this.opts.scope;
    const sessionId = p.session_id ?? scope?.session();
    if (!sessionId) throw new FalcoreError("run() needs a session_id (a Catalyst client supplies its own).");
    if (scope && !this.registered.has(sessionId)) { await this.register("replace", sessionId); this.registered.add(sessionId); }
    const wire = scope ? scope.clientIdFor(sessionId) : this.clientId;
    const per = Math.max(1, Math.floor(this.opts.resultsPerRequest ?? Infinity));
    const send = async (answers: ToolCallResult[]): Promise<Stream> => this.client.chat.stream({
      session_id: sessionId, ...(answers.length || !p.message ? {} : { message: p.message }), ...(videoId ? { video_id: videoId } : {}), client_id: wire,
      ...(answers.length === 1 ? { client_tool_result: answers[0]! } : answers.length > 1 ? { client_tool_results: answers } : {}),
      ...(this.opts.editorContext ? { editor_context: await this.opts.editorContext() } : {}),
    }, p.request);
    for (let turn = 0; turn < max; turn++) {
      // Answer in pieces if asked to: the agent stays "waiting" until the last id is answered, so earlier pieces only need draining.
      while (pending.length > per) {
        const piece = pending.splice(0, per);
        finalFromFrames(await this.collect(await send(piece), p.onFrame)); // throws if the server refused the answers
      }
      const stream = await send(pending);
      const frames = await this.collect(stream, p.onFrame);
      const calls = orderCalls(frames.filter((f) => f.event === "tool_call").map((f) => ({ ...(f.data as unknown as ToolCall), arguments: (f.data.arguments as Record<string, unknown>) ?? {}, files: (f.data.files as FalcoreFile[]) ?? [] })));
      const needsVideo = frames.some((f) => f.event === "needs_video");
      if (!calls.length && !needsVideo) return finalFromFrames(frames);
      if (needsVideo) {
        if (!p.uploadVideo) throw new FalcoreError("The agent needs a video; pass uploadVideo: () => 'path.mp4'.");
        videoId = String((await this.client.uploads.create({ session_id: sessionId, file: await p.uploadVideo() })).data.video_id);
        pending = [];
        continue;
      }
      pending = [];
      const failed = new Set<number>();
      for (const call of calls) {
        const t0 = Date.now();
        const dep = call.depends_on;
        const skipped = dep !== null && dep !== undefined && failed.has(dep);
        const result: ToolResult = skipped ? { success: false, error: SKIPPED_DEPENDENCY } : await this.execute(call, calls, sessionId, wire);
        if (!result.success && call.sequence !== undefined) failed.add(call.sequence);
        const outcome: ToolOutcome = { call, result, skipped, ms: Date.now() - t0 };
        this.log.push(outcome);
        p.onToolResult?.(outcome);
        pending.push({ tool_call_id: call.tool_call_id, result });
      }
    }
    throw new FalcoreError(`The agent was still asking for tools after ${max} turns.`);
  }
}

// ------------------------------------------------------------------------------------------------ sound design
export type Approve = "auto" | "never" | boolean | ((plan: string) => boolean | string | undefined | Promise<boolean | string | undefined>);

export interface ScoreResult {
  session_id: string;
  video_id: string;
  plan_markdown: string | undefined;
  files: FalcoreFile[];
  downloaded: string[];
  approved: boolean;
  envelope: Envelope;
}

export class SoundDesign {
  constructor(private readonly c: Falcore) {}

  /** upload -> chat(video) -> plan -> optional `edit(plan)` -> `approve` -> PROCEED -> download every layer (when `outDir` is given). */
  async scoreVideo(p: { file: FileInput; prompt?: string; session_id?: string; approve?: Approve; edit?: (plan: string) => string; outDir?: string; timeoutMs?: number; onProgress?: (stage: string) => void }): Promise<ScoreResult> {
    const say = p.onProgress ?? (() => undefined);
    const sid = p.session_id ?? `sd-${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const timeoutMs = p.timeoutMs ?? 1_800_000;
    say("uploading");
    const up = await this.c.uploads.create({ session_id: sid, file: p.file });
    const video_id = String(up.data.video_id);
    say("planning");
    const job = await this.c.chat.create({ session_id: sid, message: p.prompt ?? "Add sound design: ambience, foley and effects.", video_id, async: true });
    let env = await job.wait({ timeoutMs });
    const result: ScoreResult = { session_id: sid, video_id, plan_markdown: planMarkdownOf(env), files: [], downloaded: [], approved: false, envelope: env };
    if (env.status === "needs_input" && result.plan_markdown !== undefined) {
      let plan = result.plan_markdown;
      if (p.edit) {
        const edited = p.edit(plan);
        if (edited !== plan) { env = await this.c.chat.create({ session_id: sid, plan_markdown: edited }); plan = planMarkdownOf(env) ?? edited; }
      }
      const approve = p.approve ?? "auto";
      let go: boolean;
      let replacement: string | undefined;
      if (approve === "auto" || approve === true) go = true;
      else if (approve === "never" || approve === false) go = false;
      else { const v = await approve(plan); if (typeof v === "string") { go = true; replacement = v; } else go = !!v; }
      if (replacement !== undefined && replacement !== plan) { env = await this.c.chat.create({ session_id: sid, plan_markdown: replacement }); plan = planMarkdownOf(env) ?? replacement; }
      result.plan_markdown = plan;
      if (!go) { result.envelope = env; return result; }
      say("generating");
      env = await (await this.c.chat.create({ session_id: sid, message: "PROCEED", async: true })).wait({ timeoutMs });
      result.approved = true;
    }
    result.envelope = env;
    result.files = [...env.files];
    if (p.outDir) {
      say("downloading");
      const fs = await import("node:fs/promises");
      await fs.mkdir(p.outDir, { recursive: true });
      let i = 0;
      for (const f of result.files) {
        const name = `${String(++i).padStart(2, "0")}-${f.role ?? f.kind}-${f.file_id}.${f.format ?? "wav"}`;
        result.downloaded.push(String(await this.c.files.download({ session_id: sid, file_id: f.file_id }, `${p.outDir}/${name}`)));
      }
    }
    return result;
  }
}

// ------------------------------------------------------------------------------------------------ realtime
interface WS {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, fn: (ev: { data?: unknown; code?: number }) => void): void;
}
type WSCtor = new (url: string) => WS;

/** One socket carries many requests; every server message is a stream frame with `seq`. Needs a global `WebSocket` (Node 22+, browsers) or `{ WebSocket }`. */
export class Connection {
  lastSeq = 0;
  private queue: Frame[] = [];
  private waiters: ((f: Frame | null) => void)[] = [];
  private closed = false;
  constructor(private readonly ws: WS) {
    ws.addEventListener("message", (ev) => {
      const f = JSON.parse(String(ev.data)) as Frame;
      if (f.seq !== undefined) this.lastSeq = f.seq;
      const w = this.waiters.shift();
      if (w) w(f); else this.queue.push(f);
    });
    ws.addEventListener("close", () => { this.closed = true; for (const w of this.waiters.splice(0)) w(null); });
  }
  private send(payload: Record<string, unknown>): string {
    const id = (payload.id as string | undefined) ?? globalThis.crypto.randomUUID().slice(0, 12);
    this.ws.send(JSON.stringify({ ...payload, id }));
    return id;
  }
  sendChat(message: string, body: Record<string, unknown> = {}): string { return this.send({ type: "chat", body: { input: { prompt: message }, ...body } }); }
  resume(requestId: string, after?: number): string { return this.send({ type: "resume", request_id: requestId, after: after ?? this.lastSeq }); }
  cancel(requestId: string): string { return this.send({ type: "cancel", request_id: requestId }); }
  ping(): string { return this.send({ type: "ping" }); }
  close(): void { this.ws.close(); }
  recv(timeoutMs?: number): Promise<Frame> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(new APIConnectionError("WebSocket closed."));
    return new Promise((resolve, reject) => {
      const timer = timeoutMs ? setTimeout(() => reject(new APIConnectionError("Timed out waiting for a frame.")), timeoutMs) : undefined;
      this.waiters.push((f) => { clearTimeout(timer); if (f) resolve(f); else reject(new APIConnectionError("WebSocket closed.")); });
    });
  }
  async *frames(): AsyncGenerator<Frame> {
    for (;;) { try { yield await this.recv(); } catch { return; } }
  }
}

export class Realtime {
  constructor(private readonly c: Falcore, private readonly impl?: WSCtor) {}
  async connect(session_id: string): Promise<Connection> {
    const Ctor = this.impl ?? (globalThis as { WebSocket?: WSCtor }).WebSocket;
    if (!Ctor) throw new FalcoreError("No WebSocket available. Use Node 22+, a browser, or pass { WebSocket } to the client.");
    const env = await this.c.call({ method: "POST", path: "/ws/ticket", body: {}, retry: true }, (await import("./core.js")).parseEnvelope);
    const ticket = String((env.data as Record<string, unknown>).ticket);
    const url = `${this.c.baseURL.replace(/^http/, "ws")}/v1/ws/chat/${encodeURIComponent(session_id)}?ticket=${encodeURIComponent(ticket)}`;
    const ws = new Ctor(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new APIConnectionError("WebSocket failed to open.")));
    });
    return new Connection(ws);
  }
}
