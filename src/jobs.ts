import { APIConnectionError, APIStatusError, JobCancelledError, JobFailedError, JobTimeoutError, errorFromBody } from "./errors.js";
import type { Falcore } from "./client.js";
import type { Envelope, Frame } from "./models.js";
import { LONG_POLL_SECONDS } from "./version.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Turn a settled request into its answer or its error; `{request, result}` is unwrapped to the synchronous shape. */
export function finished(env: Envelope, requestId: string): Envelope {
  if (env.status === "failed") {
    const e = env.error;
    const err = errorFromBody(e ? { code: e.code, message: e.message, retryable: e.retryable, details: e.details } : { code: "INTERNAL", message: "The request failed." }, { requestId });
    if (err.constructor === APIStatusError) throw new JobFailedError(err.message, { status: undefined, code: err.code, retryable: err.retryable, requestId, details: err.details });
    throw err;
  }
  if (env.status === "cancelled") throw new JobCancelledError(requestId);
  const d = env.data as Record<string, unknown> | null;
  if (d && "request" in d && "result" in d) return { ...env, data: (d.result ?? {}) as Envelope["data"] };
  return env;
}

/** A request running in the background (`async: true`). `wait()` returns the same envelope a synchronous call would have. */
export class Job {
  latest: Envelope;
  readonly requestId: string;
  readonly sessionId: string | null | undefined;
  constructor(private readonly client: Falcore, readonly accepted: Envelope) {
    this.latest = accepted;
    this.requestId = accepted.request_id;
    this.sessionId = accepted.session_id;
  }
  get status(): string { return this.latest.status; }

  async get(opts: { wait?: number; signal?: AbortSignal } = {}): Promise<Envelope> {
    this.latest = await this.client.requests.get(this.requestId, opts);
    return this.latest;
  }

  /** Long-polls until `completed` or `needs_input`. A failed request throws its own error; a cancelled one throws `JobCancelledError`. */
  async wait(opts: { timeoutMs?: number; onProgress?: (e: Envelope) => void; signal?: AbortSignal } = {}): Promise<Envelope> {
    const timeoutMs = opts.timeoutMs ?? 900_000;
    const deadline = Date.now() + timeoutMs;
    let env = this.latest;
    while (env.status === "queued" || env.status === "running") {
      const left = deadline - Date.now();
      if (left <= 0) throw new JobTimeoutError(this.requestId, Math.round(timeoutMs / 1000));
      const waitSec = Math.max(1, Math.min(LONG_POLL_SECONDS, Math.floor(left / 1000)));
      env = await this.get({ wait: waitSec, ...(opts.signal ? { signal: opts.signal } : {}) });
      opts.onProgress?.(env);
    }
    return finished(env, this.requestId);
  }
  result = this.wait;

  async cancel(): Promise<Envelope> {
    this.latest = await this.client.requests.cancel(this.requestId);
    return this.latest;
  }

  /** The request's events from the start (or after `after`); a dropped connection resumes from the last event seen. */
  async *events(opts: { after?: string | number } = {}): AsyncGenerator<Frame> {
    let cursor = opts.after;
    let tries = 0;
    for (;;) {
      const stream = await this.client.requests.events(this.requestId, cursor !== undefined ? { after: cursor } : {});
      try {
        for await (const f of stream) {
          if (f.id !== undefined) cursor = f.id;
          yield f;
        }
        return;
      } catch (e) {
        if (!(e instanceof APIConnectionError) || ++tries > 3) throw e;
        await sleep(Math.min(500 * tries, 2000));
      } finally {
        stream.abort();
      }
    }
  }
}
