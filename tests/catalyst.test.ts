import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi, afterEach } from "vitest";
import { Catalyst, CatalystMCP, Composer, Generation, InvalidRequestError, Wave } from "../src/index.js";
import { KEY, fixture, jr } from "./helpers.js";

const LINK = { success: true, request_id: "req_0123456789abcdef0123", status: "completed", files: [], usage: { plumes: 0 }, data: { url: "https://api.test/v1/files/tok123", expires_at: "2026-12-01T00:00:00Z", file_id: "fil_x" } };

type H = (url: URL, init: RequestInit) => Response;
const router: H = (url) => {
  const p = url.pathname;
  if (p === "/v1/wave") return jr(fixture("wave.generate.200.json"));
  if (p === "/v1/composer/compose") return jr(fixture("composer.compose.200.json"));
  if (p === "/v1/download") return jr(LINK);
  if (p.startsWith("/v1/files/")) return new Response("AUDIO-BYTES");
  if (p.startsWith("/v1/fetch/")) return jr(fixture("fetch.timeline.public.json"));
  return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "x" } }), { status: 404 });
};

function make(handler: H = router) {
  const calls: Array<{ path: string; body: Record<string, any> | undefined }> = [];
  const fetch = async (u: string, init: RequestInit = {}) => {
    const url = new URL(u);
    calls.push({ path: url.pathname, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    return handler(url, init);
  };
  const catalyst = new Catalyst(KEY, { baseURL: "https://api.test", fetch, timeout: 900_000 });
  const downloads = () => calls.filter((c) => c.path === "/v1/download").map((c) => c.body!);
  return { catalyst, calls, downloads, last: () => calls.at(-1)!.body! };
}

const tmp = () => mkdtempSync(join(tmpdir(), "falcore-"));
afterEach(() => vi.restoreAllMocks());

describe("construction", () => {
  it("takes the key positionally, strips a trailing /v1, and hides the key", () => {
    const c = new Catalyst(KEY, { baseURL: "https://api.test/v1/" });
    expect(c.baseURL).toBe("https://api.test");
    expect(new Catalyst(KEY).baseURL).toBe("https://api.falcorelabs.com");
    for (const x of [String(c), JSON.stringify(c), String(new Wave(KEY)), String(new Composer(KEY)), String(new CatalystMCP(KEY))]) expect(x).not.toContain(KEY);
  });
  it("needs a key", () => {
    vi.stubEnv("FALCORE_API_KEY", "");
    expect(() => new Catalyst()).toThrow(/No API key/);
  });
});

describe("wave", () => {
  it("creates a default session and reuses it; session_id wins", async () => {
    const { catalyst, last } = make();
    const out = await catalyst.wave.generate("rain", { duration: 3, steps: 20, guidance_scale: 4 });
    expect(out).toBeInstanceOf(Generation);
    expect(last()).toEqual({ session_id: catalyst.sessionId, model: "wave-apex-v1", input: { prompt: "rain" }, options: { stream: false, duration: 3, steps: 20, guidance_scale: 4 } });
    expect(catalyst.sessionId).toMatch(/^sdk-/);
    await catalyst.wave.generate({ prompt: "x", session_id: "mine" });
    expect(last().session_id).toBe("mine");
    const before = catalyst.sessionId;
    expect(catalyst.newSession()).not.toBe(before);
  });
  it("maps model aliases", async () => {
    const { catalyst, last } = make();
    await catalyst.wave.generate("rain", { model: " Wave-Apex-1 " });
    expect(last().model).toBe("wave-apex-v1");
  });
  it("accepts prompts and rejects prompt with prompts", async () => {
    const { catalyst, last } = make();
    await catalyst.wave.generate({ prompts: ["a", "b"] });
    expect(last().input).toEqual({ prompts: ["a", "b"] });
    await expect(catalyst.wave.generate({ prompt: "a", prompts: ["b"] })).rejects.toThrow(InvalidRequestError);
    await expect(catalyst.wave.generate({})).rejects.toThrow(InvalidRequestError);
  });
  it("returns a Job for async and a Stream for stream", async () => {
    const { catalyst } = make(() => jr(fixture("requests/async.202.queued.json"), 202));
    const job = await catalyst.wave.generate("x", { async: true });
    expect(job.constructor.name).toBe("Job");
    expect(job.status).toBe("queued");
  });
});

describe("validation happens before any request", () => {
  const cases: Array<[string, () => Promise<unknown>, string]> = [];
  const { catalyst, calls } = make();
  cases.push(["unknown model", () => catalyst.wave.generate("x", { model: "wave-apex-9" }), "model"]);
  cases.push(["composer model", () => catalyst.composer.compose("x", { model: "nope" }), "model"]);
  cases.push(["effort", () => catalyst.composer.compose("x", { effort: "ultra" }), "effort"]);
  cases.push(["format", () => catalyst.download("fil_1", undefined, { session_id: "s", format: "aiff" }), "format"]);
  for (const [name, o] of [["steps low", { steps: 9 }], ["steps high", { steps: 51 }], ["steps fraction", { steps: 20.5 }], ["guidance low", { guidance_scale: 0.5 }], ["guidance high", { guidance_scale: 11 }], ["duration 0", { duration: 0 }], ["duration 301", { duration: 301 }], ["session", { session_id: "bad id!" }]] as const) {
    cases.push([name, () => catalyst.wave.generate("x", o), Object.keys(o)[0]!]);
  }
  cases.push(["51 prompts", () => catalyst.wave.generate({ prompts: Array(51).fill("a") }), "prompts"]);
  cases.push(["blank compose", () => catalyst.composer.compose("   "), "prompt"]);
  it.each(cases)("%s", async (_n, call, field) => {
    const err = (await call().catch((e) => e)) as InvalidRequestError;
    expect(err).toBeInstanceOf(InvalidRequestError);
    expect(err.status).toBe(422);
    expect((err.details as Array<Record<string, unknown>>)[0]).toMatchObject({ field, client_side: true });
    expect(calls).toHaveLength(0);
  });
  it("limits are inclusive and mid means medium", async () => {
    const { catalyst, last } = make();
    await catalyst.composer.compose("x", { effort: "MID", duration: 300 });
    expect(last().options.effort).toBe("medium");
    await catalyst.wave.generate("x", { steps: 10, guidance_scale: 10, duration: 300 });
  });
});

describe("compose", () => {
  it("returns master and stems", async () => {
    const { catalyst, last } = make();
    const song = await catalyst.composer.compose("lofi", { effort: "low", duration: 30 });
    expect(last()).toMatchObject({ model: "composer-omni-2.5", input: { prompt: "lofi" }, options: { effort: "low", duration: 30 } });
    expect(song.master?.role).toBe("master");
    expect(song.master?.format).toBe("mp3");
    expect(song.file).toBe(song.master);
    expect(song.stems.map((s) => s.role).slice(0, 2)).toEqual(["drum kit", "Solo Contrabass"]);
    expect(song.stem("grand piano").file_id).toMatch(/^fil_/);
    expect(() => song.stem("Kazoo")).toThrow(/No stem named/);
    expect(song.files.every((f) => f.session_id === "sdk-e2e-005")).toBe(true);
    expect(song.data.bpm).toBe(80);
  });
});

describe("download", () => {
  it("defaults to mp3, saves in the current folder, and sends the right body", async () => {
    const dir = tmp();
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    const { catalyst, downloads } = make();
    const sound = await catalyst.wave.generate("rain");
    const path = await catalyst.download(sound);
    expect(path).toBe(join(dir, `${sound.file!.file_id}.mp3`));
    expect(readFileSync(path, "utf8")).toBe("AUDIO-BYTES");
    expect(downloads()[0]).toEqual({ session_id: "sdk-e2e-001", file_id: sound.file!.file_id, format: "mp3" });
    expect(readdirSync(dir).some((n) => n.endsWith(".part"))).toBe(false);
  });
  it("honours format, dest (file or folder) and bytes", async () => {
    const dir = tmp();
    const { catalyst, downloads } = make();
    const song = await catalyst.composer.compose("x");
    expect(await catalyst.download(song.master!, join(dir, "song.flac"), { format: "flac" })).toBe(join(dir, "song.flac"));
    expect(downloads().at(-1)!.format).toBe("flac");
    expect((await catalyst.download(song.stem("Grand Piano"), dir, { format: ".MID" })).endsWith(".mid")).toBe(true);
    const bytes = await catalyst.download(song.master!, undefined, { toBytes: true });
    expect(new TextDecoder().decode(bytes)).toBe("AUDIO-BYTES");
    expect(readFileSync(await song.download(join(dir, "again.mp3")), "utf8")).toBe("AUDIO-BYTES");
  });
  it("needs a session for a plain file id the SDK has not returned, and never guesses", async () => {
    const dir = tmp();
    const { catalyst, calls, downloads } = make();
    const sound = await catalyst.wave.generate("rain");
    await catalyst.download(sound.file!.file_id, dir); // remembered from this client's own result
    expect(downloads().at(-1)!.session_id).toBe("sdk-e2e-001");
    const n = calls.length;
    await expect(catalyst.download("fil_unknown", dir)).rejects.toMatchObject({ details: [{ field: "session_id" }] });
    await expect(catalyst.url("fil_unknown")).rejects.toBeInstanceOf(InvalidRequestError);
    expect(calls).toHaveLength(n);
    await catalyst.download("fil_other", dir, { session_id: "elsewhere" });
    expect(downloads().at(-1)!.session_id).toBe("elsewhere");
    await catalyst.download({ file_id: "fil_obj", session_id: "from-object" }, dir);
    expect(downloads().at(-1)!.session_id).toBe("from-object");
  });
  it("sends link options and validates them", async () => {
    const dir = tmp();
    const { catalyst, downloads } = make();
    await catalyst.download("fil_1", dir, { session_id: "s1", expires_in: 60, expiry_date: "2026-12-31T00:00:00Z", disposition: "inline" });
    expect(downloads()[0]).toMatchObject({ expires_in: 60, expiry_date: "2026-12-31T00:00:00Z", disposition: "inline" });
    for (const bad of [{ expires_in: 0 }, { expires_in: 1e9 }, { disposition: "weird" }]) await expect(catalyst.download("fil_1", dir, { session_id: "s1", ...bad })).rejects.toBeInstanceOf(InvalidRequestError);
  });
  it("overwrite: false protects an existing file", async () => {
    const dir = tmp();
    const target = join(dir, "a.mp3");
    writeFileSync(target, "keep");
    const { catalyst } = make();
    await expect(catalyst.download("fil_1", target, { session_id: "s1", overwrite: false })).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(target, "utf8")).toBe("keep");
    await catalyst.download("fil_1", target, { session_id: "s1" });
    expect(readFileSync(target, "utf8")).toBe("AUDIO-BYTES");
  });
  it("url returns a link and downloads nothing", async () => {
    const { catalyst, calls } = make();
    const link = await catalyst.url("fil_1", { session_id: "s1", format: "wav" });
    expect(link.url.endsWith("/v1/files/tok123")).toBe(true);
    expect(calls.map((c) => c.path)).toEqual(["/v1/download"]);
  });
  it("downloadAll saves master and stems", async () => {
    const dir = tmp();
    const { catalyst } = make();
    const song = await catalyst.composer.compose("x");
    const got = await catalyst.downloadAll(song, join(dir, "out"));
    expect(Object.keys(got)[0]).toBe("master");
    expect(Object.keys(got)).toHaveLength(5);
    expect(got["Grand Piano"]!.endsWith(".mid") && got.master!.endsWith(".mp3")).toBe(true);
    const only = await catalyst.downloadAll(song, join(dir, "m"), { stems: false, format: "wav" });
    expect(Object.keys(only)).toEqual(["master"]);
    expect(existsSync(only.master!)).toBe(true);
  });
  it("trackId resolves through the timeline", async () => {
    const dir = tmp();
    const { catalyst, calls } = make();
    const song = await catalyst.composer.compose("x");
    const f = await song.trackId("trk_c4e597ff01dd75fbbe77");
    expect(f).toMatchObject({ file_id: "fil_005033c8d6174369a80df306", session_id: "sdk-e2e-005" });
    expect(calls.at(-1)!.path).toBe("/v1/fetch/sdk-e2e-005");
    expect((await catalyst.download(f, dir)).endsWith("fil_005033c8d6174369a80df306.mp3")).toBe(true);
    await expect(song.trackId("trk_nope")).rejects.toThrow(/No track/);
  });
  it("a finished background job's files know their session", async () => {
    const dir = tmp();
    const done = { ...fixture("requests/get.completed.json"), files: fixture("wave.generate.200.json").files, session_id: "sess-job" };
    const { catalyst, downloads } = make((u) => (u.pathname === "/v1/wave" ? jr(fixture("requests/async.202.queued.json"), 202) : u.pathname.startsWith("/v1/requests/") ? jr(done) : router(u, {})));
    const job = await catalyst.wave.generate("rain", { async: true });
    const env = await job.wait({ timeoutMs: 5000 });
    expect(env.files[0]!.session_id).toBe("sess-job");
    await catalyst.download(env.files[0]!, dir);
    expect(downloads().at(-1)!.session_id).toBe("sess-job");
  });
});

describe("chat and upload", () => {
  it("chat.create passes message and video_id", async () => {
    const { catalyst, last } = make(() => jr(fixture("chat.plan-edit.needs_input.json")));
    const out = await catalyst.chat.create("score this", { video_id: "vid_1" });
    expect(last()).toMatchObject({ session_id: catalyst.sessionId, input: { prompt: "score this", video_id: "vid_1" } });
    expect(out).toBeInstanceOf(Generation);
  });
  it("upload goes to the default session", async () => {
    const dir = tmp();
    const f = join(dir, "v.mp4");
    writeFileSync(f, Buffer.alloc(100));
    let form: FormData | undefined;
    const { catalyst, calls } = make((_u, init) => { form = init.body as FormData; return jr(fixture("upload.200.json")); });
    await catalyst.upload(f);
    expect(calls[0]!.path).toBe("/v1/upload");
    expect(form?.get("session_id")).toBe(catalyst.sessionId);
  });
});

describe("Wave and Composer on their own", () => {
  it("work with their own session", async () => {
    const dir = tmp();
    const fetch = async (u: string) => router(new URL(u), {});
    const w = new Wave(KEY, { baseURL: "https://api.test", fetch });
    const s = await w.generate("rain");
    expect(readFileSync(await w.download(s, dir), "utf8")).toBe("AUDIO-BYTES");
    const k = new Composer(KEY, { baseURL: "https://api.test", fetch });
    expect((await k.compose("x")).master?.role).toBe("master");
    expect(k.sessionId).not.toBe(w.sessionId);
  });
});

describe("CatalystMCP", () => {
  it.each(["claude-code", "claude-desktop", "cursor", "vscode", "windsurf", "stdio"] as const)("config %s has no secret", (c) => {
    const t = CatalystMCP.config(c);
    expect(t).not.toContain("fal_live_");
    expect(t).toContain("falcore");
  });
  it("rejects an unknown client", () => {
    expect(() => CatalystMCP.config("emacs" as never)).toThrow(InvalidRequestError);
  });
  it("lists and calls tools (JSON and SSE answers, session header kept)", async () => {
    const seen: Array<{ headers: Record<string, string>; body: any }> = [];
    const fetch = async (_u: string, init: RequestInit = {}) => {
      const body = JSON.parse(init.body as string);
      seen.push({ headers: init.headers as Record<string, string>, body });
      if (body.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "get_usage" }] } }), { headers: { "mcp-session-id": "s1" } });
      return new Response('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"ok"}]}}\n\n', { headers: { "content-type": "text/event-stream" } });
    };
    const m = new CatalystMCP({ apiKey: KEY, fetch });
    expect((await m.tools()).map((t) => t.name)).toEqual(["get_usage"]);
    expect(((await m.call("get_usage")) as any).content[0].text).toBe("ok");
    expect(seen[0]!.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(seen[1]!.headers["Mcp-Session-Id"]).toBe("s1");
  });
});
