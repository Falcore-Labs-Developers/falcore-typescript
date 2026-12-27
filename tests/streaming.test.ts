import { describe, expect, it } from "vitest";
import { APIConnectionError, QuotaExceededError, RateLimitError, SSEDecoder, finalFromFrames, frameFromEvent } from "../src/index.js";
import { fixtureText, make, sse } from "./helpers.js";

const decode = (chunks: string[]) => {
  const d = new SSEDecoder();
  const out = chunks.flatMap((c) => d.feed(c));
  return [...out, ...d.finish()];
};
const frame = (event: string, data: unknown, rid = "req_x") => `event: ${event}\ndata: ${JSON.stringify({ event, request_id: rid, data })}\n\n`;

describe("SSE decoder", () => {
  it("handles events, comments and CRLF", () => {
    const evs = decode([": keepalive\n\nevent: a\ndata: 1\n\n", "event: b\r\ndata: 2\r\n\r\n"]);
    expect(evs.map((e) => [e.event, e.data])).toEqual([["a", "1"], ["b", "2"]]);
  });
  it("joins multi-line data, reads id and retry, strips one leading space", () => {
    const e = decode(["id: 7\nretry: 1500\ndata: x\ndata:  y\n\n"])[0]!;
    expect(e).toMatchObject({ data: "x\n y", id: "7", retry: 1500 });
  });
  it("survives a frame split at every character", () => {
    const raw = `event: progress\ndata: ${JSON.stringify({ event: "progress", data: { m: "héllo \u{1f3b5}" } })}\n\n`;
    const evs = decode([...raw]);
    expect(evs).toHaveLength(1);
    expect(JSON.parse(evs[0]!.data).data.m).toBe("héllo \u{1f3b5}");
  });
  it("drops an unfinished event but keeps a completed one", () => {
    expect(decode(["data: lost"])).toEqual([]);
    expect(decode(["data: kept\n\n"])).toHaveLength(1);
  });
  it("any chunking gives the same events (property)", () => {
    let raw = "";
    for (let i = 0; i < 5; i++) raw += `: keepalive\n\nid: ${i}\nevent: progress\ndata: ${JSON.stringify({ event: "progress", data: { i } })}\n\n`;
    const whole = decode([raw]);
    for (let trial = 0; trial < 200; trial++) {
      const chunks: string[] = [];
      for (let pos = 0; pos < raw.length; ) { const n = 1 + Math.floor(Math.random() * 17); chunks.push(raw.slice(pos, pos + n)); pos += n; }
      expect(decode(chunks)).toEqual(whole);
    }
    expect(whole).toHaveLength(5);
  });
  it("garbage never throws", () => {
    for (let i = 0; i < 200; i++) {
      const junk = Array.from({ length: 40 }, () => String.fromCharCode(Math.floor(Math.random() * 128))).join("");
      for (const e of decode([junk])) frameFromEvent(e);
    }
    expect(frameFromEvent({ event: undefined, data: "not json", id: undefined, retry: undefined })).toBeUndefined();
  });
});

describe("Stream", () => {
  it("rebuilds the recorded plan stream into the final envelope", async () => {
    const { client, json, calls } = make(() => sse(fixtureText("chat.score-video.plan.sse")));
    const stream = await client.chat.stream({ session_id: "s", message: "Add sound design", video_id: "vid_1" });
    const names: string[] = [];
    for await (const f of stream) names.push(f.event);
    const env = await stream.getFinal();
    expect(names[0]).toBe("started");
    expect(names.at(-1)).toBe("done");
    expect(names).toContain("plan");
    expect(env.status).toBe("needs_input");
    expect((env.data.plan as { markdown: string }).markdown).toMatch(/^# Sound design plan/);
    expect(json().options.stream).toBe(true);
    expect(calls[0]!.headers.authorization).toBeTruthy();
  });

  it("text() yields the reply text; proceed stream yields files", async () => {
    const a = make(() => sse(fixtureText("chat.proceed.execute.sse")));
    const s1 = await a.client.chat.stream({ session_id: "s", message: "PROCEED" });
    let text = "";
    for await (const t of s1.text()) text += t;
    expect(text.length).toBeGreaterThan(0);
    const b = make(() => sse(fixtureText("chat.proceed.execute.sse")));
    const s2 = await b.client.chat.stream({ session_id: "s", message: "PROCEED" });
    const files = (await s2.getFinal()).files;
    expect(files.length).toBeGreaterThan(0);
  });

  it("an error frame mid-stream throws the right error from getFinal", async () => {
    const body = frame("started", {}) + frame("error", { code: "QUOTA_EXCEEDED", message: "out", retryable: false, details: { remaining: 0 } });
    const { client } = make(() => sse(body));
    const err = await (await client.chat.stream({ session_id: "s", message: "hi" })).getFinal().catch((e) => e);
    expect(err).toBeInstanceOf(QuotaExceededError);
    expect(err.details).toEqual({ remaining: 0 });
    expect(err.status).toBe(402);
    const rl = make(() => sse(frame("error", { code: "RATE_LIMITED", message: "slow", retryable: true })));
    await expect((await rl.client.chat.stream({ session_id: "s", message: "x" })).getFinal()).rejects.toBeInstanceOf(RateLimitError);
  });

  it("a stream that ends without done is a connection error, not a silent success", async () => {
    const { client } = make(() => sse(frame("started", {}) + frame("progress", { message: "x" })));
    await expect((await client.chat.stream({ session_id: "s", message: "hi" })).getFinal()).rejects.toThrow(/before it finished/);
    expect(() => finalFromFrames([])).toThrow(APIConnectionError);
  });

  it("breaking out stops reading", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) { pulled++; ctl.enqueue(new TextEncoder().encode(frame("progress", { i: pulled }))); },
    });
    const { client } = make(() => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const stream = await client.chat.stream({ session_id: "s", message: "hi" });
    for await (const f of stream) if ((f.data.i as number) >= 3) break;
    expect(pulled).toBeLessThan(50);
  });

  it("stream and async cannot be combined; a first-response error is a normal error", async () => {
    const { client } = make(() => sse(""));
    await expect(client.chat.create({ session_id: "s", message: "x", stream: true, async: true } as never)).rejects.toThrow(/cannot be combined/);
    const e = make(() => new Response(JSON.stringify({ success: false, request_id: "r", error: { code: "QUOTA_EXCEEDED", message: "m", retryable: false } }), { status: 402 }));
    await expect(e.client.chat.stream({ session_id: "s", message: "hi" })).rejects.toBeInstanceOf(QuotaExceededError);
  });
});
