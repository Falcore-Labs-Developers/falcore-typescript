import {
  APIConnectionError, APIStatusError, APITimeoutError, APIUserAbortError, FalcoreError, errorFromBody, parseRetryAfter,
} from "./errors.js";
import type { Envelope } from "./models.js";
import {
  API_VERSION, CONNECT_TIMEOUT_MS, DEFAULT_BASE_URL, DEFAULT_MAX_RETRIES, GENERATION_TIMEOUT_MS, INITIAL_RETRY_DELAY_MS, MAX_RETRY_AFTER_MS,
  MAX_RETRY_DELAY_MS, READ_TIMEOUT_MS, VERSION,
} from "./version.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ClientOptions {
  /** Defaults to `process.env.FALCORE_API_KEY`. */
  apiKey?: string;
  /** Defaults to `process.env.FALCORE_BASE_URL`, then `https://api.falcorelabs.com`. */
  baseURL?: string;
  /** Milliseconds. Defaults: 30 s for reads, 10 minutes for generation and streams. */
  timeout?: number;
  maxRetries?: number;
  defaultHeaders?: Record<string, string>;
  /** A custom fetch (a proxy agent, a mock). Defaults to the global one. */
  fetch?: FetchLike;
}

/** Per-call options, the last argument of every method. */
export interface RequestOptions {
  timeout?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  idempotencyKey?: string;
  maxRetries?: number;
}

export interface Req {
  method: string;
  path: string;
  body?: unknown;
  form?: FormData;
  raw?: Uint8Array | ArrayBuffer | Blob;
  query?: Record<string, string | number | undefined>;
  headers?: Record<string, string>;
  long?: boolean;
  idempotent?: boolean; // attach an Idempotency-Key
  retry?: boolean; // retry even without a key
  auth?: boolean;
  options?: RequestOptions;
}

export function maskKey(key: string | undefined): string {
  if (!key) return "undefined";
  const parts = key.split("_");
  return parts.length >= 3 ? `${parts[0]}_${parts[1]}_****` : `${key.slice(0, 4)}****`;
}

export function newIdempotencyKey(): string {
  return `falcore-${globalThis.crypto.randomUUID().replace(/-/g, "")}`;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new APIUserAbortError());
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(new APIUserAbortError()); }, { once: true });
  });

export function retryDelayMs(attempt: number, retryAfterSec: number | undefined): number {
  if (retryAfterSec !== undefined && retryAfterSec * 1000 <= MAX_RETRY_AFTER_MS) return retryAfterSec * 1000;
  const base = Math.min(INITIAL_RETRY_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS);
  return base * (1 - 0.25 * Math.random());
}

/** Never retries QUOTA_EXCEEDED or other 4xx; honours `error.retryable`. */
export async function shouldRetry(res: Response): Promise<{ retry: boolean; waitSec?: number | undefined }> {
  const status = res.status;
  const waitSec = parseRetryAfter(res.headers);
  let code: string | undefined;
  let retryable: boolean | undefined;
  try {
    const body = (await res.clone().json()) as { error?: { code?: string; retryable?: boolean } };
    code = body?.error?.code;
    retryable = body?.error?.retryable;
  } catch { /* not JSON */ }
  if (code === "QUOTA_EXCEEDED" || status === 402) return { retry: false };
  if (status === 409) return { retry: retryable === true, waitSec };
  if (status === 408 || status === 429 || status >= 500) return { retry: retryable !== false || status === 429, waitSec };
  return { retry: false };
}

export type Parse<T> = (res: Response) => Promise<T> | T;

/** A promise for the parsed result that can also give you the HTTP response. */
export class APIPromise<T> extends Promise<T> {
  #response: Promise<{ data: T; response: Response }>;
  constructor(executor: Promise<{ data: T; response: Response }>) {
    super((resolve, reject) => { executor.then((r) => resolve(r.data), reject); });
    this.#response = executor;
  }
  static override get [Symbol.species](): PromiseConstructor { return Promise; }
  /** The parsed data and the raw `Response` (headers, status, `x-request-id`). */
  withResponse(): Promise<{ data: T; response: Response; requestId: string | null }> {
    return this.#response.then((r) => ({ ...r, requestId: r.response.headers.get("x-request-id") }));
  }
  asResponse(): Promise<Response> { return this.#response.then((r) => r.response); }
}

export class BaseClient {
  readonly baseURL: string;
  readonly timeout: number | undefined;
  readonly maxRetries: number;
  protected readonly apiKey: string;
  protected readonly defaultHeaders: Record<string, string>;
  protected readonly fetchImpl: FetchLike;

  constructor(opts: ClientOptions = {}) {
    const env = (typeof process !== "undefined" ? process.env : {}) as Record<string, string | undefined>;
    const key = opts.apiKey ?? env.FALCORE_API_KEY;
    if (!key) throw new FalcoreError("No API key. Pass { apiKey } or set the FALCORE_API_KEY environment variable.");
    this.apiKey = key;
    this.baseURL = (opts.baseURL ?? env.FALCORE_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, "").replace(/\/v1$/, "").replace(/\/+$/, ""); // "https://host/v1/" and "https://host" are the same
    this.timeout = opts.timeout;
    this.maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.defaultHeaders = opts.defaultHeaders ?? {};
    const f = opts.fetch ?? (globalThis.fetch?.bind(globalThis) as FetchLike | undefined);
    if (!f) throw new FalcoreError("No fetch available. Use Node 18+, or pass { fetch }.");
    this.fetchImpl = f;
    if (key.startsWith("fal_live_") && typeof (globalThis as { window?: unknown }).window !== "undefined") {
      console.warn("A live API key is running in a browser. Mint a short-lived token on your server instead (client.tokens.create).");
    }
  }

  toString(): string { return `Falcore(baseURL=${this.baseURL}, apiKey=${maskKey(this.apiKey)})`; }
  toJSON(): Record<string, unknown> { return { baseURL: this.baseURL, apiKey: maskKey(this.apiKey) }; }
  [Symbol.for("nodejs.util.inspect.custom")](): string { return this.toString(); }

  /** @internal */
  url(path: string, query?: Req["query"]): string {
    const u = path.startsWith("http") ? path : `${this.baseURL}/v1${path}`;
    const q = Object.entries(query ?? {}).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    return q.length ? `${u}${u.includes("?") ? "&" : "?"}${q.join("&")}` : u;
  }

  private headersFor(r: Req): Record<string, string> {
    const h: Record<string, string> = {
      "User-Agent": `falcore-node/${VERSION} (${typeof process !== "undefined" ? `node ${process.versions?.node}` : "js"})`,
      "Falcore-Version": API_VERSION,
      Accept: "application/json",
      ...this.defaultHeaders,
      ...r.headers,
      ...r.options?.headers,
    };
    if (r.auth !== false) h.Authorization = `Bearer ${this.apiKey}`;
    if (r.body !== undefined) h["Content-Type"] = "application/json";
    return h;
  }

  /** @internal Send with retries; returns the successful Response (body unread) or throws. */
  async send(r: Req, stream = false): Promise<Response> {
    const retries = r.options?.maxRetries ?? this.maxRetries;
    const key = r.idempotent ? (r.options?.idempotencyKey ?? newIdempotencyKey()) : undefined;
    const mayRetry = r.retry ?? (["GET", "HEAD", "PUT", "DELETE"].includes(r.method) || key !== undefined);
    const userSignal = r.options?.signal;
    let attempt = 0;
    for (;;) {
      if (userSignal?.aborted) throw new APIUserAbortError();
      const timeoutMs = r.options?.timeout ?? this.timeout ?? (r.long ? GENERATION_TIMEOUT_MS : READ_TIMEOUT_MS);
      const ctl = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs + (stream ? 0 : CONNECT_TIMEOUT_MS));
      const onAbort = () => ctl.abort();
      userSignal?.addEventListener("abort", onAbort, { once: true });
      const headers = this.headersFor(r);
      if (key) headers["Idempotency-Key"] = key;
      const init: RequestInit = { method: r.method, headers, signal: ctl.signal };
      if (r.body !== undefined) init.body = JSON.stringify(r.body);
      else if (r.form) { delete headers["Content-Type"]; init.body = r.form; }
      else if (r.raw) init.body = r.raw as BodyInit;
      let res: Response;
      try {
        res = await this.fetchImpl(this.url(r.path, r.query), init);
      } catch (cause) {
        clearTimeout(timer);
        userSignal?.removeEventListener("abort", onAbort);
        if (userSignal?.aborted) throw new APIUserAbortError();
        if (attempt < retries && mayRetry) { await sleep(retryDelayMs(attempt++, undefined), userSignal); continue; }
        throw timedOut ? new APITimeoutError({ cause }) : new APIConnectionError(cause instanceof Error ? cause.message : "Connection error.", { cause });
      }
      if (res.ok) {
        if (!stream) { clearTimeout(timer); userSignal?.removeEventListener("abort", onAbort); } else { clearTimeout(timer); }
        return res;
      }
      clearTimeout(timer);
      userSignal?.removeEventListener("abort", onAbort);
      const { retry, waitSec } = await shouldRetry(res);
      if (retry && attempt < retries && mayRetry) {
        await res.arrayBuffer().catch(() => undefined);
        await sleep(retryDelayMs(attempt++, waitSec), userSignal);
        continue;
      }
      throw await statusError(res);
    }
  }

  /** @internal */
  call<T>(r: Req, parse: Parse<T>): APIPromise<T> {
    return new APIPromise(this.send(r).then(async (response) => ({ data: await parse(response), response })));
  }
}

export async function statusError(res: Response): Promise<APIStatusError> {
  let body: unknown;
  const text = await res.text().catch(() => "");
  try { body = JSON.parse(text); } catch { body = undefined; }
  const err = errorFromBody(body, { status: res.status, headers: res.headers, requestId: res.headers.get("x-request-id") ?? undefined });
  if (body === undefined && res.status === 413) {
    Object.defineProperty(err, "message", { value: "The request body is too large for one request. Upload big files with client.uploads.create().", configurable: true });
  }
  return err;
}

export async function parseEnvelope(res: Response): Promise<Envelope> {
  let body: unknown;
  try { body = await res.json(); } catch {
    throw new APIConnectionError(`The server answered ${res.status} with a body that is not JSON.`);
  }
  if (!body || typeof body !== "object") throw new APIConnectionError("The server answered with an unexpected body.");
  const b = body as Partial<Envelope>;
  const files = (b.files ?? []).map((f) => ({ ...f, session_id: f.session_id ?? b.session_id ?? null })); // a file always knows its session
  return {
    success: b.success ?? true,
    request_id: b.request_id ?? res.headers.get("x-request-id") ?? "",
    ...b,
    status: b.status ?? "completed",
    data: (b.data ?? {}) as Envelope["data"],
    files,
    usage: b.usage ?? { plumes: 0 },
    error: b.error ?? null,
  } as Envelope;
}

export const dataOf = (env: Envelope): Record<string, unknown> => (env.data && typeof env.data === "object" ? env.data : {});

export function compact<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as Partial<T>;
}
