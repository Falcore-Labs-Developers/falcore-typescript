import { APIConnectionError, InvalidRequestError, WebhookVerificationError } from "./errors.js";
import { BaseClient, compact, dataOf, parseEnvelope, type RequestOptions } from "./core.js";
import type { Falcore } from "./client.js";
import { Job } from "./jobs.js";
import type {
  AccountUsage, BrowserToken, DownloadLink, Envelope, FalcoreFile, Frame, Page, Timeline, ToolCallResult, ToolCapabilities, UploadPlan,
} from "./models.js";
import { cleanEditorContext, type EditorContext } from "./editor.js";
import { trimmedClips, type TrimmedClip } from "./timeline.js";
import * as V from "./validate.js";
import { Stream } from "./streaming.js";
import { SINGLE_UPLOAD_LIMIT } from "./version.js";

type Meta = Record<string, unknown>;
interface JobParams { stream?: boolean; async?: boolean; webhook_url?: string; webhook_secret?: string }

function check(p: JobParams): void {
  if (p.stream && p.async) throw new InvalidRequestError("stream and async cannot be combined. Follow a background request with job.events().", { status: 422, code: "INVALID_REQUEST" });
  if (p.webhook_url && !p.async) throw new InvalidRequestError("webhook_url needs async: true.", { status: 422, code: "INVALID_REQUEST" });
}

function jobOptions(p: JobParams, extra: Meta = {}): Meta {
  const o: Meta = { ...compact(extra), ...compact({ webhook_url: p.webhook_url, webhook_secret: p.webhook_secret }), stream: !!p.stream };
  if (p.async) o.async = true;
  return o;
}

class Generating {
  constructor(protected readonly c: Falcore) {}
  protected async run(path: string, body: Meta, p: JobParams, options?: RequestOptions): Promise<Envelope | Job | Stream> {
    check(p);
    const req = { method: "POST", path, body, long: true, idempotent: true, ...(options ? { options } : {}) };
    if (p.stream) {
      const res = await this.c.send(req, true);
      return new Stream(res);
    }
    const res = await this.c.send(req);
    const env = await parseEnvelope(res);
    return res.status === 202 ? new Job(this.c, env) : env;
  }
}

export interface ChatParams extends JobParams {
  session_id: string;
  message?: string;
  video_id?: string;
  plan_markdown?: string;
  client_id?: string;
  /** The answer to ONE tool call. For a turn with several calls use `client_tool_results`. */
  client_tool_result?: ToolCallResult;
  /**
   * The answers to a multi-call turn (the client registered `capabilities.multi_call`): one `{ tool_call_id, result }` per `tool_call` it was sent.
   * You may answer in one request or across several; the agent resumes when every id is answered. At most 64.
   */
  client_tool_results?: ToolCallResult[];
  /** What the editor shows now: playhead, clips, `timebase`, `sample_rate`, `video_clip`. Malformed geometry fields are dropped before sending. */
  editor_context?: EditorContext | Meta;
  metadata?: Meta;
}

/** Checks `client_tool_result(s)` locally: ids present, `success` a real boolean, at most 64 answers, not both forms at once. */
export function checkToolResults(p: Pick<ChatParams, "client_tool_result" | "client_tool_results">): void {
  if (p.client_tool_result && p.client_tool_results) throw V.bad("client_tool_results", "give client_tool_result (one call) or client_tool_results (several), not both.");
  const list = p.client_tool_results ?? (p.client_tool_result ? [p.client_tool_result] : []);
  if (p.client_tool_results && (list.length < 1 || list.length > 64)) throw V.bad("client_tool_results", `needs 1 to 64 answers, got ${list.length}.`);
  const seen = new Set<string>();
  list.forEach((r, i) => {
    const at = p.client_tool_results ? `client_tool_results[${i}]` : "client_tool_result";
    if (p.client_tool_results && (!r || typeof r !== "object" || typeof r.tool_call_id !== "string" || !r.tool_call_id)) throw V.bad(`${at}.tool_call_id`, "must be the id the tool_call gave you.");
    if (!r || !r.result || typeof r.result.success !== "boolean") throw V.bad(`${at}.result.success`, "must be a real true or false.");
    if (typeof r.tool_call_id !== "string") return;
    if (seen.has(r.tool_call_id)) throw V.bad(at, `answers ${JSON.stringify(r.tool_call_id)} twice.`);
    seen.add(r.tool_call_id);
  });
}

export class Chat extends Generating {
  create(p: ChatParams & { stream: true }, o?: RequestOptions): Promise<Stream>;
  create(p: ChatParams & { async: true }, o?: RequestOptions): Promise<Job>;
  create(p: ChatParams, o?: RequestOptions): Promise<Envelope>;
  create(p: ChatParams, o?: RequestOptions): Promise<Envelope | Job | Stream> {
    checkToolResults(p);
    const body = compact({
      session_id: p.session_id,
      input: compact({ prompt: p.message, video_id: p.video_id }),
      plan_markdown: p.plan_markdown, client_id: p.client_id, client_tool_result: p.client_tool_result, client_tool_results: p.client_tool_results,
      editor_context: cleanEditorContext(p.editor_context as EditorContext | undefined), metadata: p.metadata,
      options: jobOptions(p),
    });
    return this.run("/chat", body, p, o);
  }
  /** `create({ ...params, stream: true })`: iterate the frames, or `getFinal()` for the answer. */
  stream(p: Omit<ChatParams, "stream" | "async">, o?: RequestOptions): Promise<Stream> {
    return this.create({ ...p, stream: true }, o);
  }
}

export interface WaveParams extends JobParams {
  session_id: string; prompt?: string; prompts?: string[]; model?: string; duration?: number; steps?: number; guidance_scale?: number; metadata?: Meta;
}
export class Wave extends Generating {
  generate(p: WaveParams & { stream: true }, o?: RequestOptions): Promise<Stream>;
  generate(p: WaveParams & { async: true }, o?: RequestOptions): Promise<Job>;
  generate(p: WaveParams, o?: RequestOptions): Promise<Envelope>;
  generate(p: WaveParams, o?: RequestOptions): Promise<Envelope | Job | Stream> {
    const body = compact({
      session_id: p.session_id, model: p.model ?? "wave-apex-v1", input: compact({ prompt: p.prompt, prompts: p.prompts }), metadata: p.metadata,
      options: jobOptions(p, { duration: p.duration, steps: p.steps, guidance_scale: p.guidance_scale }),
    });
    return this.run("/wave", body, p, o);
  }
}

export interface ComposeParams extends JobParams { session_id: string; prompt: string; model?: string; effort?: string; duration?: number; metadata?: Meta }
export class Composer extends Generating {
  compose(p: ComposeParams & { stream: true }, o?: RequestOptions): Promise<Stream>;
  compose(p: ComposeParams & { async: true }, o?: RequestOptions): Promise<Job>;
  compose(p: ComposeParams, o?: RequestOptions): Promise<Envelope>;
  compose(p: ComposeParams, o?: RequestOptions): Promise<Envelope | Job | Stream> {
    const body = compact({
      session_id: p.session_id, model: p.model ?? "composer-omni-2.5", input: { prompt: p.prompt }, metadata: p.metadata,
      options: jobOptions(p, { effort: p.effort, duration: p.duration }),
    });
    return this.run("/composer/compose", body, p, o);
  }
}

export interface RegenerateParams extends Omit<JobParams, "stream"> {
  session_id: string; track_id: string; chunk_id?: string; mode?: "improve_prompt" | "vary_params" | "custom_prompt"; prompt?: string; client_id?: string;
}
export class Assets extends Generating {
  regenerate(p: RegenerateParams & { async: true }, o?: RequestOptions): Promise<Job>;
  regenerate(p: RegenerateParams, o?: RequestOptions): Promise<Envelope>;
  regenerate(p: RegenerateParams, o?: RequestOptions): Promise<Envelope | Job> {
    const opts = jobOptions(p);
    delete opts.stream;
    const body = compact({ session_id: p.session_id, track_id: p.track_id, chunk_id: p.chunk_id, mode: p.mode, prompt: p.prompt, client_id: p.client_id, options: Object.keys(opts).length ? opts : undefined });
    return this.run("/assets/regenerate", body, p, o) as Promise<Envelope | Job>;
  }
}

// ------------------------------------------------------------------------------------------------ requests
export class Requests {
  constructor(private readonly c: Falcore) {}
  /** The request's state. `wait: N` (<= 25) holds the call until it changes or N seconds pass. */
  get(id: string, o: { wait?: number; signal?: AbortSignal } & RequestOptions = {}): Promise<Envelope> {
    const wait = o.wait ? Math.min(Math.max(Math.floor(o.wait), 1), 25) : undefined;
    return this.c.call({ method: "GET", path: `/requests/${id}`, ...(wait ? { headers: { Prefer: `wait=${wait}` } } : {}),
      options: { timeout: o.timeout ?? 35_000, ...(o.signal ? { signal: o.signal } : {}) } }, parseEnvelope);
  }
  cancel(id: string, o?: RequestOptions): Promise<Envelope> {
    return this.c.call({ method: "POST", path: `/requests/${id}/cancel`, retry: true, ...(o ? { options: o } : {}) }, parseEnvelope);
  }
  async events(id: string, o: { after?: string | number } & RequestOptions = {}): Promise<Stream> {
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    if (o.after !== undefined) headers["Last-Event-ID"] = String(o.after);
    const res = await this.c.send({ method: "GET", path: `/requests/${id}/events`, headers, query: { after: o.after }, long: true, options: o }, true);
    return new Stream(res);
  }
  async list(q: { session_id?: string; status?: string; limit?: number; cursor?: string } = {}): Promise<Page<Record<string, unknown>>> {
    const env = await this.c.call({ method: "GET", path: "/requests", query: q }, parseEnvelope);
    const d = dataOf(env);
    return { items: (d.requests as Record<string, unknown>[]) ?? [], next_cursor: (d.next_cursor as string | null) ?? null };
  }
  /** Every request, following the cursor. */
  async *iter(q: { session_id?: string; status?: string; limit?: number } = {}): AsyncGenerator<Record<string, unknown>> {
    let cursor: string | undefined;
    for (;;) {
      const page = await this.list({ ...q, ...(cursor ? { cursor } : {}) });
      yield* page.items;
      if (!page.next_cursor) return;
      cursor = page.next_cursor;
    }
  }
}

// ------------------------------------------------------------------------------------- usage, tokens, webhooks
export class UsageResource {
  constructor(private readonly c: Falcore) {}
  /** Plumes remaining and used this month, requests by route, limits. Free; works at a zero balance. */
  async get(o?: RequestOptions): Promise<AccountUsage> {
    return dataOf(await this.c.call({ method: "GET", path: "/usage", ...(o ? { options: o } : {}) }, parseEnvelope)) as unknown as AccountUsage;
  }
}

export class Tokens {
  constructor(private readonly c: Falcore) {}
  /** A short-lived (30 to 600 s) token for a browser. Call this on your server and give the page `token.token`. */
  async create(p: { ttl_seconds?: number; scopes?: string[]; origin?: string } = {}, o?: RequestOptions): Promise<BrowserToken> {
    const env = await this.c.call({ method: "POST", path: "/tokens", body: compact({ ttl_seconds: p.ttl_seconds ?? 300, scopes: p.scopes, origin: p.origin }), retry: true, ...(o ? { options: o } : {}) }, parseEnvelope);
    return dataOf(env) as unknown as BrowserToken;
  }
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Check a `Falcore-Signature: t=<unix>,v1=<hex>` header against the raw body and return the decoded event. Works for request and account webhooks. */
export async function verifyWebhook(payload: string | Uint8Array, signature: string, secret: string, opts: { toleranceSeconds?: number; now?: number } = {}): Promise<Record<string, unknown>> {
  const body = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
  const parts = new Map<string, string[]>();
  for (const piece of (signature ?? "").split(",")) {
    const i = piece.indexOf("=");
    if (i > 0) { const k = piece.slice(0, i).trim(); parts.set(k, [...(parts.get(k) ?? []), piece.slice(i + 1).trim()]); }
  }
  const t = Number(parts.get("t")?.[0]);
  if (!Number.isInteger(t)) throw new WebhookVerificationError("The signature header has no valid timestamp (t=).");
  const candidates = parts.get("v1");
  if (!candidates) throw new WebhookVerificationError("The signature header has no v1 signature.");
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const msg = new Uint8Array([...enc.encode(`${t}.`), ...body]);
  const expected = hex(await globalThis.crypto.subtle.sign("HMAC", key, msg));
  if (!candidates.some((c) => safeEqual(expected, c))) throw new WebhookVerificationError("The signature does not match.");
  const now = opts.now ?? Date.now() / 1000;
  if (Math.abs(now - t) > (opts.toleranceSeconds ?? 300)) throw new WebhookVerificationError("The timestamp is outside the tolerance window.");
  try {
    const ev = JSON.parse(new TextDecoder().decode(body)) as unknown;
    return ev && typeof ev === "object" && !Array.isArray(ev) ? (ev as Record<string, unknown>) : { data: ev };
  } catch { throw new WebhookVerificationError("The body is not JSON."); }
}

export class Webhooks {
  constructor(private readonly c: Falcore) {}
  readonly verify = verifyWebhook;
  async get(): Promise<Record<string, unknown>> { return dataOf(await this.c.call({ method: "GET", path: "/webhook" }, parseEnvelope)); }
  /** Register an https URL. The answer carries the signing `secret` ONCE; store it. */
  async set(url: string): Promise<Record<string, unknown>> { return dataOf(await this.c.call({ method: "PUT", path: "/webhook", body: { url } }, parseEnvelope)); }
  async delete(): Promise<Record<string, unknown>> { return dataOf(await this.c.call({ method: "DELETE", path: "/webhook" }, parseEnvelope)); }
}

// -------------------------------------------------------------------------------------------- sessions, tools
export class Sessions {
  constructor(private readonly c: Falcore) {}
  fetch(session_id: string, q: { file_id?: string; video_id?: string } = {}, o?: RequestOptions): Promise<Envelope> {
    return this.c.call({ method: "GET", path: `/fetch/${session_id}`, query: q, ...(o ? { options: o } : {}) }, parseEnvelope);
  }
  /** The sounds on the timeline with stable public ids (`trk_…`, `chk_…`) for `assets.regenerate`. */
  async timeline(session_id: string): Promise<Timeline> {
    const t = (dataOf(await this.fetch(session_id)).timeline ?? {}) as Partial<Timeline>;
    return { chunks: t.chunks ?? [], tracks: t.tracks ?? [] };
  }
  /** The timeline's sounds with `trim_start_seconds` applied: where each clip sits and which part of its file it plays. See `applyTrim`. */
  async clips(session_id: string, fileIds?: Iterable<string>): Promise<TrimmedClip[]> {
    return trimmedClips(await this.timeline(session_id), fileIds);
  }
}

/** Checks `capabilities` locally: `multi_call` a real boolean, `max_calls` a whole number from 1 to 64. */
export function checkCapabilities(c: ToolCapabilities | undefined): ToolCapabilities | undefined {
  if (c === undefined) return undefined;
  if (c === null || typeof c !== "object") throw V.bad("capabilities", "must be an object like { multi_call: true, max_calls: 16 }.");
  if (c.multi_call !== undefined && typeof c.multi_call !== "boolean") throw V.bad("capabilities.multi_call", "must be true or false.");
  if (c.max_calls !== undefined && !(Number.isInteger(c.max_calls) && c.max_calls >= 1 && c.max_calls <= 64)) throw V.bad("capabilities.max_calls", "must be a whole number from 1 to 64.");
  return { ...c };
}

export interface ToolDef { name: string; description: string; input_schema?: Meta }
export class Tools {
  constructor(private readonly c: Falcore) {}
  /**
   * Tell the agent which tools your editor can run; `mode`: upsert, replace or delete. See `ClientToolRunner`.
   * Pass `capabilities: { multi_call: true, max_calls: 16 }` (inside the last argument) to be given several tool calls in one turn.
   */
  register(client_id: string, tools: ToolDef[], mode: "upsert" | "replace" | "delete" = "upsert", o?: RequestOptions & { capabilities?: ToolCapabilities }): Promise<Envelope> {
    const { capabilities, ...request } = o ?? {};
    const caps = checkCapabilities(capabilities);
    return this.c.call({ method: "POST", path: "/tools", body: { client_id, tools, mode, ...(caps ? { capabilities: caps } : {}) }, retry: true, ...(Object.keys(request).length ? { options: request } : {}) }, parseEnvelope);
  }
}

// --------------------------------------------------------------------------------------------- files, uploads
export type Bytes = Uint8Array | ArrayBuffer | Blob;
export type FileInput = string | Bytes;
export type Progress = (done: number, total: number) => void;

async function nodeFs() { return import("node:fs/promises"); }

class Source {
  size = 0;
  filename = "video.mp4";
  private data: Blob | undefined;
  private path: string | undefined;
  private constructor() {}
  static async from(file: FileInput, filename?: string): Promise<Source> {
    const s = new Source();
    if (typeof file === "string") {
      const fs = await nodeFs();
      s.path = file;
      s.size = (await fs.stat(file)).size;
      s.filename = filename ?? file.split(/[\\/]/).pop() ?? s.filename;
    } else {
      s.data = file instanceof Blob ? file : new Blob([file as BlobPart]);
      s.size = s.data.size;
      s.filename = filename ?? (file instanceof File ? file.name : s.filename);
    }
    return s;
  }
  async blob(): Promise<Blob> {
    // The API accepts MP4 only and checks the declared type, so a Blob without one is labelled here.
    if (this.data) return this.data.type ? this.data : new Blob([this.data], { type: "video/mp4" });
    return new Blob([await (await nodeFs()).readFile(this.path!)], { type: "video/mp4" });
  }
  async part(n: number, size: number): Promise<Uint8Array> {
    const start = (n - 1) * size;
    if (this.data) return new Uint8Array(await this.data.slice(start, start + size).arrayBuffer());
    const fh = await (await nodeFs()).open(this.path!, "r");
    try {
      const buf = new Uint8Array(Math.min(size, this.size - start));
      await fh.read(buf, 0, buf.length, start);
      return buf;
    } finally { await fh.close(); }
  }
}

const sha256hex = async (b: Uint8Array) => hex(await globalThis.crypto.subtle.digest("SHA-256", b as BufferSource));

export class Files {
  constructor(private readonly c: Falcore) {}
  /** A signed link for a file. It needs no key; treat it as a secret until it expires. */
  async url(p: { session_id: string; file_id: string; expires_in?: number; expiry_date?: string; format?: string; disposition?: string }, o?: RequestOptions): Promise<DownloadLink> {
    return dataOf(await this.c.call({ method: "POST", path: "/download", body: compact(p), retry: true, ...(o ? { options: o } : {}) }, parseEnvelope)) as unknown as DownloadLink;
  }
  /** Download a file. With `dest` (a path, Node only) it is written atomically and the path returned; without, the bytes are returned. */
  async download(p: { session_id: string; file_id: string; expires_in?: number; expiry_date?: string; format?: string; disposition?: string }, dest?: string, o: RequestOptions & { onProgress?: Progress } = {}): Promise<string | Uint8Array> {
    const link = await this.url(p, o);
    return this.downloadURL(link.url, dest, o);
  }
  async downloadURL(url: string, dest?: string, o: RequestOptions & { onProgress?: Progress } = {}): Promise<string | Uint8Array> {
    // The link's token is the credential: no key is sent with it.
    const res = await this.c.send({ method: "GET", path: url, auth: false, long: true, headers: { Accept: "*/*" }, options: o }, true);
    const total = Number(res.headers.get("content-length") ?? 0);
    let done = 0;
    const chunks: Uint8Array[] = [];
    const fs = dest ? await nodeFs() : undefined;
    const tmp = dest ? `${dest}.part` : undefined;
    const handle = fs && tmp ? await fs.open(tmp, "w") : undefined;
    try {
      const reader = res.body?.getReader();
      for (;;) {
        const r = reader ? await reader.read() : { done: true as const, value: undefined };
        if (r.done) break;
        done += r.value.length;
        if (handle) await handle.write(r.value); else chunks.push(r.value);
        o.onProgress?.(done, total);
      }
      if (handle && fs && tmp && dest) { await handle.close(); await fs.rename(tmp, dest); return dest; }
      const out = new Uint8Array(done);
      let at = 0;
      for (const c of chunks) { out.set(c, at); at += c.length; }
      return out;
    } catch (cause) {
      if (handle && fs && tmp) { await handle.close().catch(() => undefined); await fs.rm(tmp, { force: true }); }
      throw cause instanceof Error && cause.constructor.name.startsWith("API") ? cause : new APIConnectionError(cause instanceof Error ? cause.message : "Connection error while downloading.", { cause });
    }
  }
}

export interface UploadParams {
  session_id: string;
  file: FileInput;
  filename?: string;
  content_type?: string;
  auto_delete_days?: number;
  /** Force parts (true) or one request (false); default: parts above ~90 MB. */
  multipart?: boolean;
  concurrency?: number;
  onProgress?: Progress;
}

export class Uploads {
  constructor(private readonly c: Falcore) {}

  /** Upload a video (MP4) and return the answer (`data.video_id`, `data.file_id`). Above ~90 MB it goes up in 16 MiB parts, each checked by SHA-256. */
  async create(p: UploadParams, o?: RequestOptions): Promise<Envelope> {
    const src = await Source.from(p.file, p.filename);
    const parts = p.multipart ?? src.size > SINGLE_UPLOAD_LIMIT;
    if (!parts) {
      const form = new FormData();
      form.append("session_id", p.session_id);
      if (p.auto_delete_days !== undefined) form.append("auto_delete_days", String(p.auto_delete_days));
      form.append("file", await src.blob(), src.filename);
      const env = await this.c.call({ method: "POST", path: "/upload", form, long: true, retry: true, ...(o ? { options: o } : {}) }, parseEnvelope);
      p.onProgress?.(src.size, src.size);
      return env;
    }
    const plan = await this.c.call({ method: "POST", path: "/uploads", retry: true, body: compact({ session_id: p.session_id, filename: src.filename, size_bytes: src.size, content_type: p.content_type ?? "video/mp4", auto_delete_days: p.auto_delete_days }), ...(o ? { options: o } : {}) }, parseEnvelope);
    return this.resume({ upload_id: (dataOf(plan) as unknown as UploadPlan).upload_id, file: p.file, ...(p.filename ? { filename: p.filename } : {}), ...(p.concurrency ? { concurrency: p.concurrency } : {}), ...(p.onProgress ? { onProgress: p.onProgress } : {}) }, o);
  }

  async get(upload_id: string, o?: RequestOptions): Promise<UploadPlan> {
    return dataOf(await this.c.call({ method: "GET", path: `/uploads/${upload_id}`, ...(o ? { options: o } : {}) }, parseEnvelope)) as unknown as UploadPlan;
  }

  /** Send the parts the server does not have yet, then complete. Safe to call again after any failure. */
  async resume(p: { upload_id: string; file: FileInput; filename?: string; concurrency?: number; onProgress?: Progress }, o?: RequestOptions): Promise<Envelope> {
    const src = await Source.from(p.file, p.filename);
    const plan = await this.get(p.upload_id, o);
    let sent = src.size - plan.parts_missing.reduce((a, n) => a + Math.min(plan.part_size_bytes, src.size - (n - 1) * plan.part_size_bytes), 0);
    const queue = [...plan.parts_missing];
    const worker = async () => {
      for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
        const chunk = await src.part(n, plan.part_size_bytes);
        await this.c.call({ method: "PUT", path: `/uploads/${p.upload_id}/parts/${n}`, raw: chunk, long: true, headers: { "Content-Type": "application/octet-stream", "X-Content-SHA256": await sha256hex(chunk) }, ...(o ? { options: o } : {}) }, parseEnvelope);
        sent += chunk.length;
        p.onProgress?.(sent, src.size);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(p.concurrency ?? 3, queue.length || 1)) }, worker));
    return this.complete(p.upload_id, o);
  }
  complete(upload_id: string, o?: RequestOptions): Promise<Envelope> {
    return this.c.call({ method: "POST", path: `/uploads/${upload_id}/complete`, long: true, retry: true, ...(o ? { options: o } : {}) }, parseEnvelope);
  }
  abort(upload_id: string, o?: RequestOptions): Promise<Envelope> {
    return this.c.call({ method: "DELETE", path: `/uploads/${upload_id}`, ...(o ? { options: o } : {}) }, parseEnvelope);
  }
}

export type { BaseClient, FalcoreFile, Frame };
