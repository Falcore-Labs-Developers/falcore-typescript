import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { JobCancelledError, JobTimeoutError, QuotaExceededError, WebhookVerificationError, verifyWebhook } from "../src/index.js";
import { RID, fixture, fixtureText, jr, make, sse } from "./helpers.js";

const ACCEPTED = fixture("requests/async.202.queued.json");
const state = (n: string) => fixture(`requests/get.${n}.json`);

describe("request bodies", () => {
  it("wave, composer, regenerate, chat", async () => {
    const { client, json, calls } = make(() => jr(fixture("wave.generate.200.json")));
    const env = await client.wave.generate({ session_id: "sess", prompt: "rain", duration: 3, steps: 20, guidance_scale: 4 });
    expect(calls[0]!.url).toBe("https://api.test/v1/wave");
    expect(json()).toEqual({ session_id: "sess", model: "wave-apex-v1", input: { prompt: "rain" }, options: { stream: false, duration: 3, steps: 20, guidance_scale: 4 } });
    expect(env.files[0]!.file_id).toMatch(/^fil_/);
    await client.composer.compose({ session_id: "s", prompt: "calm piano", effort: "low", duration: 20 });
    expect(json()).toEqual({ session_id: "s", model: "composer-omni-2.5", input: { prompt: "calm piano" }, options: { stream: false, effort: "low", duration: 20 } });
    await client.assets.regenerate({ session_id: "s", track_id: `trk_${"a".repeat(20)}`, chunk_id: `chk_${"b".repeat(20)}`, mode: "custom_prompt", prompt: "softer" });
    expect(json()).toEqual({ session_id: "s", track_id: `trk_${"a".repeat(20)}`, chunk_id: `chk_${"b".repeat(20)}`, mode: "custom_prompt", prompt: "softer" });
    await client.chat.create({ session_id: "s", message: "hello", client_id: "c1", editor_context: { fps: 24 } });
    expect(json()).toEqual({ session_id: "s", input: { prompt: "hello" }, client_id: "c1", editor_context: { fps: 24 }, options: { stream: false } });
  });
  it("webhook needs async; async returns a Job and sends the options", async () => {
    const { client, json } = make(() => jr(ACCEPTED, 202));
    await expect(client.wave.generate({ session_id: "s", prompt: "x", webhook_url: "https://example.com/h" })).rejects.toThrow(/needs async/);
    const job = await client.wave.generate({ session_id: "s", prompt: "x", async: true, webhook_url: "https://example.com/h", webhook_secret: "s".repeat(20) });
    expect(job.requestId).toBe(RID);
    expect(job.status).toBe("queued");
    expect(json().options).toEqual({ stream: false, async: true, webhook_url: "https://example.com/h", webhook_secret: "s".repeat(20) });
  });
  it("withResponse exposes headers", async () => {
    const { client } = make(() => jr(fixture("wave.generate.200.json"), 200, { "idempotent-replayed": "true", "ratelimit-remaining": "41" }));
    const { data, response, requestId } = await client.usage.get().then(() => client.requests.get(RID)).then(async () => ({ data: 1, response: new Response(), requestId: null })).catch((e) => { throw e; });
    expect(data).toBe(1);
    expect(response).toBeTruthy();
    expect(requestId).toBeNull();
    const w = make(() => jr(fixture("wave.generate.200.json"), 200, { "ratelimit-remaining": "41" }));
    const got = await w.client.call({ method: "GET", path: "/usage" }, (r) => r.json()).withResponse();
    expect(got.response.headers.get("ratelimit-remaining")).toBe("41");
    expect(got.requestId).toBe(RID);
  });
});

function jobClient(states: unknown[]) {
  const seq = [...states];
  return make((c) => {
    if (c.method === "POST" && c.url.endsWith("/cancel")) return jr(state("cancelled"));
    if (c.method === "POST") return jr(ACCEPTED, 202);
    return jr(seq.length > 1 ? seq.shift() : seq[0]);
  });
}

describe("jobs", () => {
  it("wait long-polls until completed and returns the sync shape", async () => {
    const { client, calls } = jobClient([state("running"), state("running"), state("completed")]);
    const job = await client.wave.generate({ session_id: "s", prompt: "x", async: true });
    const seen: string[] = [];
    const env = await job.wait({ onProgress: (e) => seen.push(e.status) });
    const gets = calls.filter((c) => c.method === "GET");
    expect(gets).toHaveLength(3);
    expect(gets.every((g) => g.headers.prefer === "wait=25")).toBe(true);
    expect(seen).toEqual(["running", "running", "completed"]);
    expect(env.data).toEqual({ count: 1, requested: 1, failed: 0 });
    expect(env.files[0]!.file_id).toBeTruthy();
  });
  it("needs_input returns; failed and cancelled throw", async () => {
    expect((await (await jobClient([state("needs_input")]).client.wave.generate({ session_id: "s", prompt: "x", async: true })).wait()).status).toBe("needs_input");
    const failed = state("failed");
    failed.error = { code: "QUOTA_EXCEEDED", message: "out", retryable: false, details: { remaining: 0 } };
    await expect((await jobClient([failed]).client.wave.generate({ session_id: "s", prompt: "x", async: true })).wait()).rejects.toBeInstanceOf(QuotaExceededError);
    await expect((await jobClient([state("cancelled")]).client.wave.generate({ session_id: "s", prompt: "x", async: true })).wait()).rejects.toBeInstanceOf(JobCancelledError);
  });
  it("a timeout does not cancel; cancel posts", async () => {
    const { client, calls } = jobClient([state("running")]);
    const job = await client.wave.generate({ session_id: "s", prompt: "x", async: true });
    await expect(job.wait({ timeoutMs: 0 })).rejects.toBeInstanceOf(JobTimeoutError);
    expect(calls.some((c) => c.url.endsWith("/cancel"))).toBe(false);
    expect((await job.cancel()).status).toBe("cancelled");
    expect(job.status).toBe("cancelled");
  });
  it("events resume after a dropped connection", async () => {
    const full = fixtureText("requests/events.sse");
    const cut = full.indexOf("id: 3");
    const seen: (string | undefined)[] = [];
    const { client } = make((c) => {
      if (c.method === "POST") return jr(ACCEPTED, 202);
      seen.push(c.headers["last-event-id"]);
      if (seen.length === 1) {
        let pulls = 0;
        const body = new ReadableStream<Uint8Array>({ pull(ctl) { if (pulls++ === 0) ctl.enqueue(new TextEncoder().encode(full.slice(0, cut))); else ctl.error(new TypeError("dropped")); } });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      return sse(full.slice(cut));
    });
    const job = await client.wave.generate({ session_id: "s", prompt: "x", async: true });
    const names: string[] = [];
    for await (const f of job.events()) names.push(f.event);
    expect(names).toEqual(["started", "progress", "file", "usage", "done"]);
    expect(seen).toEqual([undefined, "2"]);
  });
  it("requests.iter follows the cursor", async () => {
    const pages = [{ ...fixture("requests/list.200.json"), data: { requests: [{ id: "a" }], next_cursor: "c2" } }, { ...fixture("requests/list.200.json"), data: { requests: [{ id: "b" }], next_cursor: null } }];
    const cursors: (string | null)[] = [];
    const { client } = make((c) => { cursors.push(new URL(c.url).searchParams.get("cursor")); return jr(pages.shift()); });
    const ids: unknown[] = [];
    for await (const r of client.requests.iter({ session_id: "s" })) ids.push(r.id);
    expect(ids).toEqual(["a", "b"]);
    expect(cursors).toEqual([null, "c2"]);
  });
});

describe("account resources", () => {
  it("usage, tokens, sessions, tools, webhooks", async () => {
    const { client, calls, json } = make((c) => {
      const p = new URL(c.url).pathname;
      if (p === "/v1/usage") return jr({ success: true, request_id: "r", data: { key: { mode: "live" }, plumes: { remaining: 5, used: 2, exhausted: false, exhausted_at: null }, requests: 3, limits: { requests_per_minute: 60 } } });
      if (p === "/v1/tokens") return jr({ success: true, request_id: "r", data: { token: `fal_tok_${"x".repeat(40)}`, expires_at: 1, expires_in: 60, scopes: ["chat"], mode: "live" } });
      if (p.startsWith("/v1/fetch/")) return jr(fixture("fetch.timeline.public.json"));
      return jr({ success: true, request_id: "r", data: { registered: 1, webhook_configured: true } });
    });
    const u = await client.usage.get();
    expect(u.plumes.remaining).toBe(5);
    expect(u.limits.requests_per_minute).toBe(60);
    const t = await client.tokens.create({ ttl_seconds: 60, scopes: ["chat"], origin: "https://app.example.com" });
    expect(t.token).toMatch(/^fal_tok_/);
    expect(calls.find((c) => c.url.endsWith("/tokens"))!.body).toBe('{"ttl_seconds":60,"scopes":["chat"],"origin":"https://app.example.com"}');
    const tl = await client.sessions.timeline("s");
    expect(tl.tracks[0]!.id).toMatch(/^trk_/);
    expect(tl.chunks[1]!.index).toBe(1);
    await client.tools.register("c1", [{ name: "t", description: "d" }], "replace");
    expect(json()).toEqual({ client_id: "c1", tools: [{ name: "t", description: "d" }], mode: "replace" });
    await client.webhooks.set("https://example.com/h");
    await client.webhooks.get();
    await client.webhooks.delete();
    expect(calls.filter((c) => c.url.endsWith("/webhook")).map((c) => c.method)).toEqual(["PUT", "GET", "DELETE"]);
  });
});

describe("files and uploads", () => {
  it("url and download with progress", async () => {
    const blob = new Uint8Array(100_000).map((_, i) => i % 256);
    const { client, json } = make((c) => c.url.endsWith("/v1/download")
      ? jr({ success: true, request_id: "r", data: { url: "https://api.test/v1/files/tok123" } })
      : new Response(blob, { headers: { "content-length": String(blob.length) } }));
    expect((await client.files.url({ session_id: "s", file_id: "fil_1", expires_in: 60 })).url).toMatch(/tok123$/);
    expect(json()).toEqual({ session_id: "s", file_id: "fil_1", expires_in: 60 });
    const seen: number[] = [];
    const out = (await client.files.download({ session_id: "s", file_id: "fil_1" }, undefined, { onProgress: (d) => seen.push(d) })) as Uint8Array;
    expect(out.length).toBe(blob.length);
    expect(seen.at(-1)).toBe(blob.length);
  });

  it("small upload is one multipart POST with session_id before the file", async () => {
    let names: string[] = [];
    let type = "";
    const { client } = make((c) => { const f = c.init.body as FormData; names = [...f.keys()]; type = (f.get("file") as File).type; return jr(fixture("upload.200.json")); });
    const env = await client.uploads.create({ session_id: "sess", file: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]), filename: "clip.mp4" });
    expect(names).toEqual(["session_id", "file"]);
    expect(type).toBe("video/mp4");
    expect(env.data.video_id).toMatch(/^vid_/);
  });

  function partsServer(size: number, partSize = 1024, have: number[] = []) {
    const parts = new Map<number, Uint8Array>(have.map((n) => [n, new Uint8Array()]));
    const puts: number[] = [];
    let completed = 0;
    const count = Math.ceil(size / partSize);
    const view = () => ({ upload_id: "upl_1", part_size_bytes: partSize, part_count: count, parts_received: [...parts.keys()], parts_missing: Array.from({ length: count }, (_, i) => i + 1).filter((n) => !parts.has(n)) });
    const handler = async (c: { url: string; method: string; headers: Record<string, string>; init: RequestInit }) => {
      const p = new URL(c.url).pathname;
      if (p === "/v1/uploads" || (p === "/v1/uploads/upl_1" && c.method === "GET")) return jr({ success: true, request_id: "r", data: view() });
      if (p.includes("/parts/")) {
        const n = Number(p.split("/").pop());
        const body = new Uint8Array(await new Response(c.init.body as BodyInit).arrayBuffer());
        const digest = createHmac("sha256", "").update("").digest("hex") && (await import("node:crypto")).createHash("sha256").update(body).digest("hex");
        expect(c.headers["x-content-sha256"]).toBe(digest);
        parts.set(n, body); puts.push(n);
        return jr({ success: true, request_id: "r", data: { part: n } });
      }
      if (p.endsWith("/complete")) { completed++; return jr(fixture("upload.200.json")); }
      throw new Error(p);
    };
    return { handler, parts, puts, completed: () => completed };
  }

  it("multipart sends every part checksummed and completes; resume sends only the missing", async () => {
    const data = new Uint8Array(5120).map((_, i) => i % 256);
    const s = partsServer(data.length);
    const { client } = make(s.handler);
    const seen: number[] = [];
    const env = await client.uploads.create({ session_id: "sess", file: data, filename: "a.mp4", multipart: true, onProgress: (d) => seen.push(d) });
    expect(s.puts.sort()).toEqual([1, 2, 3, 4, 5]);
    expect(Buffer.concat([...s.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b)).equals(Buffer.from(data))).toBe(true);
    expect(s.completed()).toBe(1);
    expect(env.data.video_id).toBeTruthy();
    expect(Math.max(...seen)).toBe(data.length);

    const r = partsServer(data.length, 1024, [1, 2, 3]);
    const { client: c2 } = make(r.handler);
    await c2.uploads.resume({ upload_id: "upl_1", file: data });
    expect(r.puts.sort()).toEqual([4, 5]);
    expect(r.completed()).toBe(1);
  });
});

describe("webhooks", () => {
  const SECRET = "whsec_0123456789abcdef0123";
  const sign = (body: string, t: number, secret = SECRET) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
  const now = () => Math.floor(Date.now() / 1000);

  it("accepts good signatures for request and account events", async () => {
    const body = fixtureText("requests/webhook.request.completed.json");
    expect(await verifyWebhook(body, sign(body, now()), SECRET)).toBeTypeOf("object");
    const b2 = JSON.stringify({ id: "evt_1", type: "quota.exhausted", data: { remaining: 0 } });
    expect((await verifyWebhook(new TextEncoder().encode(b2), sign(b2, now()), SECRET)).type).toBe("quota.exhausted");
  });
  it("rejects malformed, wrong, tampered and old", async () => {
    for (const bad of ["", "garbage", "t=abc,v1=ff", "t=1", "v1=ff"]) await expect(verifyWebhook("{}", bad, SECRET)).rejects.toBeInstanceOf(WebhookVerificationError);
    const body = '{"a":1}';
    const t = now();
    await expect(verifyWebhook(body, sign(body, t), "other-secret-xxxxxxxxxxxx")).rejects.toThrow(/match/);
    await expect(verifyWebhook('{"a":2}', sign(body, t), SECRET)).rejects.toThrow(/match/);
    await expect(verifyWebhook(body, sign(body, t - 301), SECRET)).rejects.toThrow(/tolerance/);
    expect(await verifyWebhook(body, sign(body, t - 301), SECRET, { toleranceSeconds: 600 })).toEqual({ a: 1 });
    await expect(verifyWebhook(body, sign(body, t + 400), SECRET)).rejects.toThrow(/tolerance/);
    expect(await verifyWebhook(body, `${sign(body, t)},v1=${"0".repeat(64)}`, SECRET)).toEqual({ a: 1 });
  });
});
