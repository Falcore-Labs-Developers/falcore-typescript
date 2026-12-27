/**
 * A scripted fake Catalyst on a local HTTP port: tools, chat (server-sent events), downloads, timeline and regenerate. Offline, no keys.
 * Each `/v1/chat` call is answered by the next function in `chat`, which sees the request body and returns the frames to send.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Seen { method: string; path: string; body: any; headers: IncomingMessage["headers"] }  
export interface SseFrame { event: string; data: Record<string, unknown> }
export interface ChatReply { frames: SseFrame[]; /** Cut the connection after this many frames (a dropped stream). */ dropAfter?: number }

export const SESSION = "sess-sound";
export const hex = (c: string) => `trk_${c.repeat(20)}`;
export const TRK = { amb: hex("a"), hit: hex("b"), step: hex("c") };
export const CHK = `chk_${"1".repeat(20)}`;
const REQ = "req_0123456789abcdef0123";

export const file = (id: string, kind = "audio", extra: Record<string, unknown> = {}) => ({ file_id: id, kind, role: id, format: "wav", duration: 6, ...extra });

export function timelineTrack(id: string, fileId: string, start: number, end: number, trimStart: number, kind: string) {
  return { id, kind, layer: 1, chunk_id: CHK, file_id: fileId, start_seconds: start, end_seconds: end, trim_start_seconds: trimStart, trim_end_seconds: 0, prompt: `prompt for ${fileId}` };
}

export function done(summary: Record<string, unknown> = {}, files: unknown[] = []): SseFrame {
  return { event: "done", data: { summary: { reply: "ok", status: "completed", ...summary }, files, usage: { plumes: 0 } } };
}
export function toolCall(seq: number, total: number, name: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}, files: unknown[] = []): SseFrame {
  return { event: "tool_call", data: { tool_call_id: `tc_${seq}`, tool_name: name, arguments: args, files, batch_id: "bat_1", sequence: seq, total, depends_on: null, ...extra } };
}

export class FakeCatalyst {
  seen: Seen[] = [];
  chat: Array<(body: any) => ChatReply> = [];  
  files = new Map<string, Buffer>();
  expired = new Set<string>();
  timeline: { chunks: unknown[]; tracks: Array<Record<string, unknown>> } = { chunks: [], tracks: [] };
  regenerate: (body: any) => { file: Record<string, unknown>; tracks?: Array<Record<string, unknown>> } = () => { throw new Error("no regenerate script"); };  
  /** Frames stored for `GET /v1/requests/:id/events`, filtered by `Last-Event-ID`. */
  replay: SseFrame[] = [];
  private server: Server | undefined;
  baseURL = "";

  of(path: string): Seen[] { return this.seen.filter((s) => s.path === path); }

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.baseURL = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async stop(): Promise<void> { await new Promise<void>((r) => { this.server?.closeAllConnections(); this.server?.close(() => r()); }); }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : undefined;
    this.seen.push({ method: req.method ?? "GET", path: url.pathname, body, headers: req.headers });
    const json = (b: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json", "x-request-id": REQ }); res.end(JSON.stringify(b)); };
    const env = (data: unknown, files: unknown[] = []) => ({ success: true, request_id: REQ, service: "catalyst", session_id: SESSION, status: "completed", data, files, usage: { plumes: 0 }, error: null });
    const p = url.pathname;
    if (p === "/v1/tools") return json({ success: true, request_id: REQ, accepted: (body.tools ?? []).map((t: { name: string }) => t.name), rejected: [] });
    if (p === "/v1/download") {
      if (this.expired.has(body.file_id)) return json({ error: { code: "NOT_FOUND", message: "download expired", retryable: false } }, 404);
      return json(env({ url: `${this.baseURL}/v1/files/tok_${body.file_id}`, file_id: body.file_id }));
    }
    if (p.startsWith("/v1/files/tok_")) {
      const bytes = this.files.get(p.slice("/v1/files/tok_".length));
      if (!bytes) { res.writeHead(404); return void res.end(); }
      res.writeHead(200, { "content-type": "audio/wav", "content-length": String(bytes.length) });
      return void res.end(bytes);
    }
    if (p.startsWith("/v1/fetch/")) return json(env({ timeline: this.timeline }));
    if (p === "/v1/assets/regenerate") {
      const out = this.regenerate(body);
      if (out.tracks) this.timeline.tracks = out.tracks;
      return json(env({ track_id: body.track_id, chunk_id: body.chunk_id ?? CHK, mode: body.mode ?? "improve_prompt", reply: "Redone." }, [out.file]));
    }
    if (p.startsWith("/v1/requests/") && p.endsWith("/events")) {
      const after = Number(req.headers["last-event-id"] ?? 0);
      res.writeHead(200, { "content-type": "text/event-stream", "x-request-id": REQ });
      this.replay.forEach((f, i) => { if (i + 1 > after) res.write(this.format(f, i + 1)); });
      return void res.end();
    }
    if (p === "/v1/chat") {
      const next = this.chat.shift();
      if (!next) return json({ error: { code: "INTERNAL", message: "no chat script left" } }, 500);
      const reply = next(body);
      this.replay = reply.frames;
      res.writeHead(200, { "content-type": "text/event-stream", "x-request-id": REQ });
      for (const [i, f] of reply.frames.entries()) {
        if (reply.dropAfter !== undefined && i >= reply.dropAfter) return void setTimeout(() => res.destroy(), 30);
        res.write(this.format(f, i + 1));
      }
      return void res.end();
    }
    return json({ error: { code: "NOT_FOUND", message: p } }, 404);
  }

  private format(f: SseFrame, id: number): string {
    return `id: ${id}\nevent: ${f.event}\ndata: ${JSON.stringify({ event: f.event, request_id: REQ, session_id: SESSION, data: f.data })}\n\n`;
  }
}
