/**
 * `Catalyst`: the front door of the SDK.
 *
 * ```ts
 * import { Catalyst } from "falcore";
 *
 * const catalyst = new Catalyst("fal_live_...");            // or set FALCORE_API_KEY and call new Catalyst()
 * const sound = await catalyst.wave.generate("rain on a tin roof", { duration: 4 });
 * await catalyst.download(sound);                            // ./<file_id>.mp3
 *
 * const song = await catalyst.composer.compose("calm piano", { effort: "low" });
 * await catalyst.download(song.master!, "song.mp3");
 * ```
 *
 * It wraps `Falcore` (which keeps working unchanged) and removes the two things that get in the way of a first call: the session id
 * (a private one is created for you; pass `session_id` to share or continue one) and the file-to-session bookkeeping (a file the SDK
 * returned knows its session, so `catalyst.download(file)` needs nothing else).
 *
 * Naming: fields the API defines keep the API's names (`session_id`, `guidance_scale`, `expires_in`); options that exist only in the
 * SDK are camelCase (`toBytes`, `onProgress`, `stemFormat`).
 */
import type { RequestOptions } from "./core.js";
import { FalcoreError } from "./errors.js";
import { Falcore, type FalcoreOptions } from "./client.js";
import type { Job } from "./jobs.js";
import type { DownloadLink, Envelope, FalcoreFile, Timeline, Usage, ErrorInfo, Status } from "./models.js";
import type { ChatParams, ComposeParams, UploadParams, WaveParams, Progress, FileInput } from "./resources.js";
import type { Stream } from "./streaming.js";
import { ClientToolRunner, type ToolRunnerOptions } from "./lib.js";
import { CatalystTools, DEFAULT_CLIENT_ID, scopeId } from "./tools.js";
import * as V from "./validate.js";

export const DEFAULT_FORMAT = "mp3";

type Meta = Record<string, unknown>;

/** Options every generating call takes. */
export interface JobOptions {
  /** Return a `Stream` of events instead of waiting. Cannot be combined with `async`. */
  stream?: boolean;
  /** Return a `Job` at once; the work continues on the server. */
  async?: boolean;
  /** The server calls this URL when a background job ends. Needs `async: true`. */
  webhook_url?: string;
  /** 16 to 256 characters. Signs the webhook so you can verify it with `verifyWebhook`. */
  webhook_secret?: string;
  /** Your own data, kept with the request. */
  metadata?: Meta;
  /** Which session the files belong to. Default: the client's own session. */
  session_id?: string;
}

export interface WaveOptions extends JobOptions {
  /** What the sound is (1 to 8000 characters). Give `prompt` or `prompts`, not both. Used when you call `generate(options)`. */
  prompt?: string;
  /** 1 to 50 prompts, one file each. */
  prompts?: string[];
  /** `wave-apex-v1` (`wave-apex-1` and `wave-apex` are accepted and sent as `wave-apex-v1`). */
  model?: string;
  /** Integer, 10 to 50. */
  steps?: number;
  /** 1 to 10. */
  guidance_scale?: number;
  /** Seconds, above 0 and at most 300. */
  duration?: number;
}

export interface ComposeOptions extends JobOptions {
  prompt?: string;
  /** `composer-omni-2.5` (default), `composer-omni-2.0`, `wave-composer-omni-v1`, `wave-composer-pulse-v1`. */
  model?: string;
  /** `low` or `medium` (`mid` also accepted). */
  effort?: string;
  /** Seconds, above 0 and at most 300. */
  duration?: number;
}

export interface ChatOptions extends JobOptions {
  /** A video from `catalyst.upload`. */
  video_id?: string;
  /** Your edited version of the plan the agent proposed. */
  plan_markdown?: string;
  /** A named tool set (see `catalyst.tools`). With this or `tools: true` the agent may use the tools you registered for this session. */
  client_id?: string;
  /** Let the agent use this session's tools, registered under the client's default tool-set name (`catalyst.clientId`). */
  tools?: boolean;
  /** The result of a tool call the agent asked your app to run. */
  client_tool_result?: ChatParams["client_tool_result"];
  /** The results of a multi-call turn: one `{ tool_call_id, result }` per `tool_call`, in one request or across several (at most 64). */
  client_tool_results?: ChatParams["client_tool_results"];
  /** Editor state the agent may use: playhead, marked area, clips, and geometry (`timebase`, `sample_rate`, `video_clip`). */
  editor_context?: ChatParams["editor_context"];
}

type Result<O, T> = O extends { stream: true } ? Stream : O extends { async: true } ? Job : T;

// ---------------------------------------------------------------------------------------------------------------- Generation
/** What `wave.generate`, `composer.compose` and `chat.create` return: the usual envelope plus shortcuts to the files. */
export class Generation implements Envelope {
  success: boolean;
  request_id: string;
  service?: string;
  session_id: string | null | undefined;
  status: Status;
  data: Meta;
  files: FalcoreFile[];
  usage: Usage;
  error: ErrorInfo | null;
  /** Fields the SDK does not know yet. */
  [extra: string]: unknown;

  /** @internal */
  constructor(env: Envelope, private readonly catalyst: Catalyst) {
    Object.assign(this, env);
    this.success = env.success;
    this.request_id = env.request_id;
    this.session_id = env.session_id;
    this.status = env.status;
    this.data = env.data;
    this.error = env.error;
    this.usage = env.usage;
    this.files = env.files.map((f) => ({ ...f, session_id: f.session_id ?? env.session_id ?? null }));
    for (const f of this.files) catalyst.remember(f);
  }

  /** The finished track of a composition (role `master`); for a single sound, that sound. */
  get master(): FalcoreFile | undefined {
    return this.files.find((f) => f.role === "master") ?? (this.files.length === 1 ? this.files[0] : undefined);
  }
  /** The main file: a composition's master, otherwise the first file. */
  get file(): FalcoreFile | undefined { return this.master ?? this.files[0]; }
  /** The instrument parts of a composition (kind `stem`). */
  get stems(): FalcoreFile[] { return this.files.filter((f) => f.kind === "stem"); }
  get needsInput(): boolean { return this.status === "needs_input"; }
  /** The agent's text for a chat turn, when there is one. */
  get reply(): string | undefined {
    for (const k of ["reply", "message", "text"]) if (typeof this.data?.[k] === "string") return this.data[k] as string;
    return undefined;
  }
  get planMarkdown(): string | undefined {
    const plan = this.data?.plan as { markdown?: unknown } | undefined;
    if (typeof plan?.markdown === "string") return plan.markdown;
    return typeof this.data?.plan_markdown === "string" ? this.data.plan_markdown : undefined;
  }

  /** One stem by instrument name, for example `song.stem("Grand Piano")` (case does not matter). Throws if there is none. */
  stem(role: string): FalcoreFile {
    const f = this.stems.find((s) => (s.role ?? "").toLowerCase() === role.toLowerCase());
    if (!f) throw new RangeError(`No stem named ${JSON.stringify(role)}. Stems: ${JSON.stringify(this.stems.map((s) => s.role))}`);
    return f;
  }

  /** The file behind a timeline track id (`trk_...`). Reads the session timeline (a free call). Throws if the track is not there. */
  async trackId(trackId: string): Promise<FalcoreFile> {
    const tl: Timeline = await this.catalyst.sessions.timeline(this.session_id as string);
    const t = tl.tracks.find((x) => x.id === trackId && x.file_id);
    if (!t) throw new RangeError(`No track ${JSON.stringify(trackId)} in session ${JSON.stringify(this.session_id)}.`);
    const f: FalcoreFile = { file_id: t.file_id as string, kind: "audio", session_id: this.session_id ?? null };
    this.catalyst.remember(f);
    return f;
  }

  /** `catalyst.download(this.file, dest, options)`. */
  download(dest: string | undefined, options: DownloadOptions & { toBytes: true }): Promise<Uint8Array>;
  download(dest?: string, options?: DownloadOptions): Promise<string>;
  download(dest?: string, options: DownloadOptions = {}): Promise<string | Uint8Array> {
    return this.catalyst.download(this.file as FalcoreFile, dest, options as DownloadOptions & { toBytes: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------- download types
/** A file the SDK returned, a `Generation` (its main file), a file id, or `{ file_id, session_id }`. */
export type Target = FalcoreFile | Generation | string | { file_id: string; session_id?: string | null; kind?: string; format?: string | null };

export interface LinkOptions {
  /** `mp3` (default for audio), `wav`, `flac`, `ogg`, `mid` or `midi` (stems), `mp4` (video). */
  format?: string;
  /** Which session holds the file. Required for a plain file id the SDK has not returned. */
  session_id?: string;
  /** How long the signed link lives, in seconds: above 0, at most one year. */
  expires_in?: number;
  /** The link expires at this moment instead: ISO 8601 or epoch seconds. */
  expiry_date?: string;
  /** `attachment` (default) or `inline`. */
  disposition?: string;
}

export interface DownloadOptions extends LinkOptions {
  /** Return the bytes instead of writing a file. */
  toBytes?: boolean;
  /** `false` throws (code `EEXIST`) instead of replacing an existing file. Default `true`. */
  overwrite?: boolean;
  /** Called as data arrives; `total` is 0 when the server does not say. */
  onProgress?: Progress;
  timeout?: number;
  signal?: AbortSignal;
}

export interface DownloadAllOptions extends Omit<DownloadOptions, "toBytes" | "format"> {
  /** Download the stems too. Default `true`. */
  stems?: boolean;
  /** Format of the main file. Default `mp3`. */
  format?: string;
  /** Format of each stem. Default `mid`; use `mp3` or `wav` for rendered audio. */
  stemFormat?: string;
}

const isNode = (): boolean => typeof process !== "undefined" && !!process.versions?.node;

// ---------------------------------------------------------------------------------------------------------------- resources
class CatalystWave {
  /** @internal */
  constructor(private readonly c: Catalyst) {}
  /**
   * Sound effects and ambience from text.
   * `generate("rain", { duration: 4 })` or `generate({ prompts: ["rain", "thunder"], duration: 6 })`.
   * Returns a `Generation`; with `{ async: true }` a `Job`; with `{ stream: true }` a `Stream`.
   */
  generate<O extends WaveOptions>(prompt: string, options?: O, request?: RequestOptions): Promise<Result<O, Generation>>;
  generate<O extends WaveOptions>(options: O, request?: RequestOptions): Promise<Result<O, Generation>>;
  async generate(a: string | WaveOptions, b?: WaveOptions | RequestOptions, c?: RequestOptions): Promise<Generation | Job | Stream> {
    const o: WaveOptions = typeof a === "string" ? { ...(b as WaveOptions), prompt: a } : a;
    const request = typeof a === "string" ? c : (b as RequestOptions | undefined);
    const model = V.checkWave(o);
    const params = { ...o, model, session_id: this.c.sid(o.session_id) } as WaveParams;
    return this.c.wrap(await this.c.falcore.wave.generate(params as WaveParams & { async: true }, request));
  }
}

class CatalystComposer {
  /** @internal */
  constructor(private readonly c: Catalyst) {}
  /**
   * Music from text. The result's `master` is the finished track and `stems` are the instrument parts.
   * There is no `format` here: a composition is an mp3 master plus MIDI stems; choose a format when you download.
   */
  compose<O extends ComposeOptions>(prompt: string, options?: O, request?: RequestOptions): Promise<Result<O, Generation>>;
  compose<O extends ComposeOptions & { prompt: string }>(options: O, request?: RequestOptions): Promise<Result<O, Generation>>;
  async compose(a: string | ComposeOptions, b?: ComposeOptions | RequestOptions, c?: RequestOptions): Promise<Generation | Job | Stream> {
    const o: ComposeOptions = typeof a === "string" ? { ...(b as ComposeOptions), prompt: a } : a;
    const request = typeof a === "string" ? c : (b as RequestOptions | undefined);
    const { model, effort } = V.checkCompose({ ...o, prompt: o.prompt as string });
    const params = { ...o, model, ...(effort ? { effort } : {}), session_id: this.c.sid(o.session_id) } as ComposeParams;
    return this.c.wrap(await this.c.falcore.composer.compose(params as ComposeParams & { async: true }, request));
  }
}

class CatalystChat {
  /** @internal */
  constructor(private readonly c: Catalyst) {}
  /** Talk to the agent. With `video_id` it designs sound for that video. `status` is `needs_input` while it waits for you. */
  create<O extends ChatOptions>(message?: string, options?: O, request?: RequestOptions): Promise<Result<O, Generation>>;
  async create(message?: string, options: ChatOptions = {}, request?: RequestOptions): Promise<Generation | Job | Stream> {
    V.prompt(message, { field: "message" });
    V.identifier("session_id", options.session_id);
    V.identifier("video_id", options.video_id);
    V.identifier("client_id", options.client_id);
    const { tools, client_id, ...rest } = options;
    const wire = client_id !== undefined || tools ? this.c.toolScope(client_id, options.session_id) : undefined;
    const params = { ...rest, ...(wire ? { client_id: wire } : {}), ...(message !== undefined ? { message } : {}), session_id: this.c.sid(options.session_id) } as ChatParams;
    return this.c.wrap(await this.c.falcore.chat.create(params as ChatParams & { async: true }, request));
  }
  /** `create(message, { ...options, stream: true })`: iterate the frames, or `getFinal()` for the answer. */
  stream(message?: string, options: Omit<ChatOptions, "stream" | "async"> = {}, request?: RequestOptions): Promise<Stream> {
    return this.create(message, { ...options, stream: true }, request);
  }
}

export interface RegenerateOptions extends Pick<JobOptions, "async" | "webhook_url" | "webhook_secret"> {
  /** Which chunk, when the same `trk_` id appears in several (it repeats across chunks). Read it from the timeline (`tracks[].chunk_id`). */
  chunk_id?: string;
  /** `improve_prompt` (default), `vary_params`, or `custom_prompt` (the default when you pass `prompt`). */
  mode?: "improve_prompt" | "vary_params" | "custom_prompt";
  /** A new description for the sound; makes the mode `custom_prompt`. */
  prompt?: string;
  session_id?: string;
  /** Let the agent finish the job in your editor with this session's tools (the tool set `catalyst.clientId`). */
  tools?: boolean;
  client_id?: string;
}

const TRACK_ID = /^trk_[0-9a-f]{20}$/;
const CHUNK_ID = /^chk_[0-9a-f]{20}$/;
const REGEN_MODES = ["improve_prompt", "vary_params", "custom_prompt"];

// ---------------------------------------------------------------------------------------------------------------- Catalyst
export interface CatalystOptions extends FalcoreOptions {
  /** The tool-set name `catalyst.tools` uses when you do not pass one (default `sdk`). */
  clientId?: string;
}

export class Catalyst {
  /** The lower-level client. Its calls take `session_id` first and return plain envelopes. */
  readonly falcore: Falcore;
  readonly wave: CatalystWave;
  readonly composer: CatalystComposer;
  readonly chat: CatalystChat;
  readonly assets: Falcore["assets"];
  readonly uploads: Falcore["uploads"];
  readonly files: Falcore["files"];
  readonly requests: Falcore["requests"];
  readonly sessions: Falcore["sessions"];
  readonly tools: CatalystTools;
  readonly usage: Falcore["usage"];
  readonly tokens: Falcore["tokens"];
  readonly webhooks: Falcore["webhooks"];
  readonly realtime: Falcore["realtime"];
  readonly soundDesign: Falcore["soundDesign"];

  private session: string;
  private client = DEFAULT_CLIENT_ID;
  private readonly fileSessions = new Map<string, string>();

  /**
   * Only the API key is needed; the address is built in. `apiKey` defaults to `process.env.FALCORE_API_KEY`.
   * `baseURL` exists for staging and self-hosting (default `https://api.falcorelabs.com`; a trailing `/v1` is accepted).
   */
  constructor(keyOrOptions?: string | CatalystOptions, options: CatalystOptions = {}) {
    const o: CatalystOptions = typeof keyOrOptions === "string" ? { ...options, apiKey: keyOrOptions } : { ...keyOrOptions };
    const { clientId, ...falcoreOptions } = o;
    this.falcore = new Falcore(falcoreOptions);
    this.session = newSessionId();
    this.tools = new CatalystTools(this);
    if (clientId !== undefined) this.clientId = clientId;
    this.wave = new CatalystWave(this);
    this.composer = new CatalystComposer(this);
    this.chat = new CatalystChat(this);
    ({
      assets: this.assets, uploads: this.uploads, files: this.files, requests: this.requests, sessions: this.sessions,
      usage: this.usage, tokens: this.tokens, webhooks: this.webhooks, realtime: this.realtime, soundDesign: this.soundDesign,
    } = this.falcore);
  }

  get baseURL(): string { return this.falcore.baseURL; }
  toString(): string { return this.falcore.toString().replace(/^Falcore/, "Catalyst"); }
  toJSON(): Record<string, unknown> { return this.falcore.toJSON(); }
  [Symbol.for("nodejs.util.inspect.custom")](): string { return this.toString(); }

  /** The session used when a call does not pass `session_id`. Assign it to continue earlier work. */
  get sessionId(): string { return this.session; }
  set sessionId(value: string) { V.identifier("session_id", value); this.session = value; }
  /** Start a fresh default session and return its id. */
  newSession(): string { return (this.session = newSessionId()); }
  /**
   * Make `sessionId` the session every later call uses, and return it. Use it to continue earlier work or to give each of your users or
   * clients their own session. Tools belong to the session they were registered in, so register them again after switching if the new
   * session should have them.
   */
  updateSessionId(sessionId: string): string {
    if (typeof sessionId !== "string" || !sessionId) throw V.bad("session_id", "cannot be empty.");
    this.sessionId = sessionId;
    return sessionId;
  }
  /** The tool-set name `catalyst.tools` uses when you do not pass `client_id` (default `sdk`). */
  get clientId(): string { return this.client; }
  set clientId(value: string) {
    if (typeof value !== "string" || !value) throw V.bad("client_id", "cannot be empty.");
    V.identifier("client_id", value);
    this.client = value;
  }
  /** @internal */
  toolScope(client_id?: string, session_id?: string): string { return scopeId(client_id ?? this.client, this.sid(session_id)); }

  /**
   * Run the agent's calls to tools in your editor: `catalyst.toolRunner("premiere").tool(...).run({ message })`. The tools are registered for
   * the session the run belongs to (the client's own unless `session_id` is given), once per session.
   */
  toolRunner(clientId: string, opts?: ToolRunnerOptions): ClientToolRunner {
    return new ClientToolRunner(this.falcore, clientId, { ...opts, scope: {
      session: () => this.session,
      clientIdFor: (session) => scopeId(clientId, session),
      register: (defs, session, mode, capabilities) => this.tools.register(defs, { client_id: clientId, session_id: session, mode, strict: false, ...(capabilities ? { capabilities } : {}) }),
    } });
  }

  /**
   * Redo ONE sound of the session, leaving every other sound as it is. `track` is the `trk_...` id from the timeline (`sessions.timeline`
   * or `sessions.clips`). The answer's `files` hold only the new sound; the track id stays the same, so a host swaps just that clip
   * (see `replacementItems`). For a follow-up in words ("redo the rain, it sounds metallic") use `chat.create` with `tools: true` instead.
   */
  regenerate<O extends RegenerateOptions>(track: string, options?: O, request?: RequestOptions): Promise<O extends { async: true } ? Job : Generation>;
  async regenerate(track: string, options: RegenerateOptions = {}, request?: RequestOptions): Promise<Generation | Job> {
    if (!TRACK_ID.test(track)) throw V.bad("track_id", `must look like trk_ followed by 20 hex characters, got ${JSON.stringify(track)}. Read it from the session timeline.`);
    if (options.chunk_id !== undefined && !CHUNK_ID.test(options.chunk_id)) throw V.bad("chunk_id", "must look like chk_ followed by 20 hex characters.");
    if (options.mode !== undefined && !REGEN_MODES.includes(options.mode)) throw V.bad("mode", `must be one of ${REGEN_MODES.join(", ")}.`);
    V.identifier("session_id", options.session_id);
    V.identifier("client_id", options.client_id);
    const { tools, client_id, session_id, ...rest } = options;
    const sid = this.sid(session_id);
    const wire = client_id !== undefined || tools ? this.toolScope(client_id, sid) : undefined;
    return this.wrap(await this.falcore.assets.regenerate({ ...rest, session_id: sid, track_id: track, ...(wire ? { client_id: wire } : {}) } as Parameters<Falcore["assets"]["regenerate"]>[0] & { async: true }, request)) as Generation | Job;
  }

  /** @internal */
  sid(session_id?: string): string { return session_id ?? this.session; }
  /** @internal */
  remember(f: FalcoreFile): void { if (f.session_id) this.fileSessions.set(f.file_id, f.session_id); }
  /** @internal */
  wrap<T>(result: T): T | Generation {
    const r = result as unknown as Envelope;
    return r && typeof r === "object" && "request_id" in r && "files" in r && !("requestId" in r) ? new Generation(r, this) : result;
  }

  private resolve(target: Target, o: LinkOptions): { session: string; fileId: string; format: string } {
    const t = target instanceof Generation ? target.file : target;
    if (!t) throw V.bad("target", "this generation has no file to download.");
    const ref = typeof t === "string" ? { file_id: t } : (t as { file_id: string; session_id?: string | null; kind?: string; format?: string | null });
    if (!ref.file_id) throw V.bad("target", "needs a file or a file id.");
    V.identifier("file_id", ref.file_id);
    V.identifier("session_id", o.session_id);
    const session = o.session_id ?? ref.session_id ?? this.fileSessions.get(ref.file_id);
    if (!session) {
      throw V.bad("session_id", `is required to download ${JSON.stringify(ref.file_id)}: the API finds a file by its session. Pass { session_id }, or download the file object a call returned (it already knows its session).`);
    }
    const format = V.format(o.format) ?? (ref.kind === "video" ? V.format(ref.format ?? undefined) : undefined) ?? DEFAULT_FORMAT;
    return { session, fileId: ref.file_id, format };
  }

  /**
   * A signed link to a file, without downloading it. Anyone holding the link can fetch the file until it expires, and it needs no
   * key, so treat it like a password.
   */
  async url(target: Target, options: LinkOptions = {}, request?: RequestOptions): Promise<DownloadLink> {
    const { session, fileId, format } = this.resolve(target, options);
    V.linkOptions(options);
    return this.files.url({
      session_id: session, file_id: fileId, format,
      ...(options.expires_in !== undefined ? { expires_in: options.expires_in } : {}),
      ...(options.expiry_date !== undefined ? { expiry_date: options.expiry_date } : {}),
      ...(options.disposition !== undefined ? { disposition: options.disposition } : {}),
    }, request);
  }

  /**
   * Download a file. Returns the path it was saved to, or the bytes with `toBytes: true` (the default outside Node).
   * `dest` is a file path (used exactly), a folder (the name `<file_id>.<format>` is kept) or nothing (current folder).
   * Data is written to `<name>.part` and renamed when complete. Audio defaults to `mp3`. A plain file id needs `session_id`.
   */
  download(target: Target, dest: string | undefined, options: DownloadOptions & { toBytes: true }): Promise<Uint8Array>;
  download(target: Target, dest?: string, options?: DownloadOptions): Promise<string>;
  async download(target: Target, dest?: string, options: DownloadOptions = {}): Promise<string | Uint8Array> {
    const { session, fileId, format } = this.resolve(target, options);
    V.linkOptions(options);
    const request: RequestOptions & { onProgress?: Progress } = {
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    };
    const link = await this.files.url({
      session_id: session, file_id: fileId, format,
      ...(options.expires_in !== undefined ? { expires_in: options.expires_in } : {}),
      ...(options.expiry_date !== undefined ? { expiry_date: options.expiry_date } : {}),
      ...(options.disposition !== undefined ? { disposition: options.disposition } : {}),
    }, request);
    if (options.toBytes || !isNode()) return (await this.files.downloadURL(link.url, undefined, request)) as Uint8Array;
    const path = await targetPath(dest, fileId, format, options.overwrite ?? true);
    return (await this.files.downloadURL(link.url, path, request)) as string;
  }

  /**
   * Download everything a generation produced into the folder `dest` (created if missing). Returns `{ name: path }`: `master`, then
   * each stem by instrument name.
   */
  async downloadAll(generation: Generation, dest = ".", options: DownloadAllOptions = {}): Promise<Record<string, string>> {
    const { stems = true, format, stemFormat, ...rest } = options;
    const fs = await import("node:fs/promises");
    const { join } = await import("node:path");
    await fs.mkdir(dest, { recursive: true });
    const out: Record<string, string> = {};
    const main = generation.file;
    if (main) {
      const fmt = V.format(format) ?? DEFAULT_FORMAT;
      out[main.role === "master" ? "master" : (main.role ?? main.file_id)] = await this.download(main, join(dest, `${main.file_id}.${fmt}`), { ...rest, format: fmt });
    }
    if (stems) {
      const sf = V.format(stemFormat) ?? "mid";
      for (const s of generation.stems) out[s.role ?? s.file_id] = await this.download(s, join(dest, `${s.file_id}.${sf}`), { ...rest, format: sf });
    }
    return out;
  }

  /**
   * Upload a video (MP4) to a session. Big files go up in resumable parts on their own. `data.video_id` is what
   * `catalyst.chat.create(message, { video_id })` takes.
   */
  upload(file: FileInput, options: Omit<UploadParams, "file" | "session_id"> & { session_id?: string } = {}, request?: RequestOptions): Promise<Envelope> {
    V.identifier("session_id", options.session_id);
    return this.uploads.create({ ...options, file, session_id: this.sid(options.session_id) }, request);
  }
}

function newSessionId(): string {
  return `sdk-${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

async function targetPath(dest: string | undefined, fileId: string, format: string, overwrite: boolean): Promise<string> {
  const fs = await import("node:fs/promises");
  const { join } = await import("node:path");
  const name = `${fileId}.${format}`;
  let path = dest === undefined ? join(process.cwd(), name) : dest;
  if (dest !== undefined) {
    const st = await fs.stat(dest).catch(() => undefined);
    if (st?.isDirectory()) path = join(dest, name);
  }
  if (!overwrite && (await fs.stat(path).then(() => true, () => false))) {
    throw Object.assign(new Error(`${path} already exists. Pass { overwrite: true } to replace it.`), { code: "EEXIST" });
  }
  return path;
}

// ---------------------------------------------------------------------------------------------------------------- Wave and Composer on their own
/** Only sound generation: `import { Wave } from "falcore"`. Same options as `Catalyst`, and each keeps its own session. */
export class Wave {
  readonly catalyst: Catalyst;
  constructor(keyOrOptions?: string | CatalystOptions, options?: CatalystOptions) { this.catalyst = new Catalyst(keyOrOptions, options); }
  /** Same as `catalyst.wave.generate`. */
  generate<O extends WaveOptions>(prompt: string, options?: O, request?: RequestOptions): Promise<Result<O, Generation>>;
  generate<O extends WaveOptions>(options: O, request?: RequestOptions): Promise<Result<O, Generation>>;
  generate(a: string | WaveOptions, b?: WaveOptions | RequestOptions, c?: RequestOptions): Promise<unknown> {
    return (this.catalyst.wave.generate as (...x: unknown[]) => Promise<unknown>)(a, b, c);
  }
  /** Same as `catalyst.download`. */
  download(target: Target, dest: string | undefined, options: DownloadOptions & { toBytes: true }): Promise<Uint8Array>;
  download(target: Target, dest?: string, options?: DownloadOptions): Promise<string>;
  download(target: Target, dest?: string, options?: DownloadOptions): Promise<string | Uint8Array> {
    return this.catalyst.download(target, dest, options as DownloadOptions & { toBytes: true });
  }
  /** Same as `catalyst.upload`. */
  upload(...a: Parameters<Catalyst["upload"]>): Promise<Envelope> { return this.catalyst.upload(...a); }
  get sessionId(): string { return this.catalyst.sessionId; }
  toString(): string { return `Wave(${this.catalyst.toString()})`; }
}

/** Only music composition: `import { Composer } from "falcore"`. */
export class Composer {
  readonly catalyst: Catalyst;
  constructor(keyOrOptions?: string | CatalystOptions, options?: CatalystOptions) { this.catalyst = new Catalyst(keyOrOptions, options); }
  /** Same as `catalyst.composer.compose`. */
  compose<O extends ComposeOptions>(prompt: string, options?: O, request?: RequestOptions): Promise<Result<O, Generation>>;
  compose<O extends ComposeOptions & { prompt: string }>(options: O, request?: RequestOptions): Promise<Result<O, Generation>>;
  compose(a: string | ComposeOptions, b?: ComposeOptions | RequestOptions, c?: RequestOptions): Promise<unknown> {
    return (this.catalyst.composer.compose as (...x: unknown[]) => Promise<unknown>)(a, b, c);
  }
  /** Same as `catalyst.download`. */
  download(target: Target, dest: string | undefined, options: DownloadOptions & { toBytes: true }): Promise<Uint8Array>;
  download(target: Target, dest?: string, options?: DownloadOptions): Promise<string>;
  download(target: Target, dest?: string, options?: DownloadOptions): Promise<string | Uint8Array> {
    return this.catalyst.download(target, dest, options as DownloadOptions & { toBytes: true });
  }
  get sessionId(): string { return this.catalyst.sessionId; }
  toString(): string { return `Composer(${this.catalyst.toString()})`; }
}

export { FalcoreError };
