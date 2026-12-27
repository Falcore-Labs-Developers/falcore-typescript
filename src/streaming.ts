import { APIConnectionError, APIUserAbortError, errorFromBody } from "./errors.js";
import type { Envelope, FalcoreFile, Frame } from "./models.js";

export interface SSEEvent { event: string | undefined; data: string; id: string | undefined; retry: number | undefined }

/** Incremental text/event-stream parser (WHATWG). Feed text, get complete events; a frame split across chunks, CRLF and `: comments` all work. */
export class SSEDecoder {
  private buf = "";
  private event: string | undefined;
  private data: string[] = [];
  private id: string | undefined;
  private retry: number | undefined;
  lastEventId: string | undefined;

  feed(chunk: string): SSEEvent[] {
    this.buf += chunk;
    const out: SSEEvent[] = [];
    for (;;) {
      const m = /\r\n|\n|\r(?!$)/.exec(this.buf);
      if (!m) break;
      const line = this.buf.slice(0, m.index);
      this.buf = this.buf.slice(m.index + m[0].length);
      const ev = this.line(line);
      if (ev) out.push(ev);
    }
    return out;
  }

  /** The connection ended: a final line without a newline still counts; a half-built event does not. */
  finish(): SSEEvent[] {
    const out: SSEEvent[] = [];
    if (this.buf) {
      const ev = this.line(this.buf.replace(/\r$/, ""));
      this.buf = "";
      if (ev) out.push(ev);
    }
    return out;
  }

  private line(line: string): SSEEvent | undefined {
    if (line === "") {
      if (this.data.length === 0 && this.event === undefined) { this.id = undefined; return undefined; }
      const ev: SSEEvent = { event: this.event, data: this.data.join("\n"), id: this.id, retry: this.retry };
      if (this.id !== undefined) this.lastEventId = this.id;
      this.event = undefined; this.data = []; this.id = undefined; this.retry = undefined;
      return ev;
    }
    if (line.startsWith(":")) return undefined;
    const i = line.indexOf(":");
    const name = i === -1 ? line : line.slice(0, i);
    let value = i === -1 ? "" : line.slice(i + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (name === "event") this.event = value;
    else if (name === "data") this.data.push(value);
    else if (name === "id") { if (!value.includes("\0")) this.id = value; }
    else if (name === "retry" && /^\d+$/.test(value)) this.retry = Number(value);
    return undefined;
  }
}

export function frameFromEvent(ev: SSEEvent): Frame | undefined {
  if (!ev.data) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(ev.data); } catch { return undefined; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const f = raw as Frame;
  f.event ??= ev.event ?? "message";
  f.data ??= {};
  if (ev.id !== undefined && f.id === undefined) f.id = ev.id;
  return f;
}

const TERMINAL = new Set(["done", "error", "cancelled"]);

/** Rebuild the envelope a non-streaming call would have returned. Throws the stream's `error` frame as an exception. */
export function finalFromFrames(frames: Frame[]): Envelope {
  if (frames.length === 0) throw new APIConnectionError("The stream ended without any event.");
  for (const f of frames) if (f.event === "error") throw errorFromBody(f.data, { requestId: f.request_id });
  const last = frames[frames.length - 1]!;
  const first = frames[0]!;
  let plan: Record<string, unknown> | undefined;
  const texts: string[] = [];
  for (const f of frames) {
    if (f.event === "plan") plan = f.data;
    else if (f.event === "message" && typeof f.data.text === "string") texts.push(f.data.text);
  }
  if (last.event === "cancelled") {
    return { success: false, request_id: last.request_id ?? "", session_id: last.session_id ?? null, status: "cancelled", data: last.data, files: [], usage: { plumes: 0 }, error: null };
  }
  if (last.event !== "done") throw new APIConnectionError("The stream ended before it finished (no `done` event).");
  const data = last.data as { summary?: Record<string, unknown>; files?: FalcoreFile[]; usage?: { plumes: number } };
  const summary = { ...(data.summary ?? {}) };
  const status = summary.status === "needs_input" ? "needs_input" : "completed";
  if (plan) summary.plan = plan;
  if (summary.reply === undefined && texts.length) summary.reply = texts.join("");
  return {
    success: true, request_id: last.request_id ?? first.request_id ?? "", service: last.service ?? "catalyst", session_id: last.session_id ?? null,
    status, data: summary, files: data.files ?? [], usage: data.usage ?? { plumes: 0 }, error: null,
  };
}

/** Async-iterate `Frame`s. `abort()` (or `break`) stops reading; nothing reconnects by itself: resume with `client.requests.events(id, { after })`. */
export class Stream implements AsyncIterable<Frame> {
  readonly requestId: string | null;
  readonly frames: Frame[] = [];
  private decoder = new SSEDecoder();
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  private started = false;

  constructor(private readonly response: Response, private readonly onAbort?: () => void) {
    this.requestId = response.headers.get("x-request-id");
  }

  get lastEventId(): string | undefined { return this.decoder.lastEventId; }

  abort(): void {
    this.onAbort?.();
    void this.reader?.cancel().catch(() => undefined);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Frame> {
    if (this.started) throw new Error("A Stream can only be consumed once.");
    this.started = true;
    if (!this.response.body) return;
    const dec = new TextDecoder();
    this.reader = this.response.body.getReader();
    try {
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await this.reader.read();
        } catch (cause) {
          if ((cause as { name?: string })?.name === "AbortError") throw new APIUserAbortError();
          throw new APIConnectionError(cause instanceof Error ? cause.message : "Connection error.", { cause });
        }
        if (chunk.done) break;
        for (const ev of this.decoder.feed(dec.decode(chunk.value, { stream: true }))) {
          const f = frameFromEvent(ev);
          if (!f) continue;
          this.frames.push(f);
          yield f;
          if (TERMINAL.has(f.event)) return;
        }
      }
      for (const ev of this.decoder.feed(dec.decode())) { const f = frameFromEvent(ev); if (f) { this.frames.push(f); yield f; } }
      for (const ev of this.decoder.finish()) { const f = frameFromEvent(ev); if (f) { this.frames.push(f); yield f; } }
    } finally {
      void this.reader.cancel().catch(() => undefined);
    }
  }

  /** Only the assistant's reply text, piece by piece. */
  async *text(): AsyncGenerator<string> {
    for await (const f of this) if (f.event === "message" && typeof f.data.text === "string") yield f.data.text;
  }

  /** Read to the end (if not already) and return the final answer. Throws the stream's error, if it had one. */
  async getFinal(): Promise<Envelope> {
    if (!this.started) for await (const _ of this) void _;
    return finalFromFrames(this.frames);
  }
}
