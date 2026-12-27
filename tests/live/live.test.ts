/** Live smoke against a real deployment. Skipped unless FALCORE_LIVE=1.
 *    FALCORE_LIVE=1 FALCORE_API_KEY=fal_test_... npx vitest run tests/live
 *    FALCORE_BASE_URL=...   FALCORE_LIVE_TEST_HEADER=1 (talking to Catalyst directly: send Falcore-Mode: test yourself) */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Falcore, NotFoundError } from "../../src/index.js";

const live = process.env.FALCORE_LIVE === "1";
const gateway = process.env.FALCORE_LIVE_TEST_HEADER !== "1";
const direct = process.env.FALCORE_LIVE_DIRECT === "1";   // a Catalyst on this machine, real results, no gateway
const sid = (n: string) => `sdk-ts-${n}-${Math.random().toString(16).slice(2, 10)}`;
const mp4 = (size: number) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypmp42\0\0\0\0mp42isom"), Buffer.alloc(size - 24, 1)]);
const client = () => new Falcore({ timeout: 120_000, ...(gateway ? {} : { defaultHeaders: { "Falcore-Mode": "test" } }) });

describe.skipIf(!live)("live", () => {
  it("wave sync + download is a real WAV", async () => {
    const c = client();
    const s = sid("wave");
    const env = await c.wave.generate({ session_id: s, prompt: "rain on a tin roof", duration: 2 });
    expect(env.status).toBe("completed");
    const dir = mkdtempSync(join(tmpdir(), "falcore-"));
    const out = (await c.files.download({ session_id: s, file_id: env.files[0]!.file_id }, join(dir, "rain.wav"))) as string;
    expect(readFileSync(out).subarray(0, 4).toString()).toBe("RIFF");
  }, 120_000);

  it("async job: wait, events, idempotent replay", async () => {
    const c = client();
    const s = sid("job");
    const key = `sdk-ts-${Math.random().toString(16).slice(2)}`;
    const job = await c.wave.generate({ session_id: s, prompt: "door creak", async: true }, { idempotencyKey: key });
    const again = await c.wave.generate({ session_id: s, prompt: "door creak", async: true }, { idempotencyKey: key });
    expect(again.requestId).toBe(job.requestId);
    const env = await job.wait({ timeoutMs: 120_000 });
    expect(env.files.length).toBeGreaterThan(0);
    const names: string[] = [];
    for await (const f of job.events()) names.push(f.event);
    expect(names[0]).toBe("started");
    expect(names.at(-1)).toBe("done");
  }, 120_000);

  it("composer and chat stream", async () => {
    const c = client();
    expect((await c.composer.compose({ session_id: sid("music"), prompt: "calm piano", duration: 3 })).files.length).toBeGreaterThan(0);
    const stream = await c.chat.stream({ session_id: sid("chat"), message: "Hello, what can you do?" });
    const env = await stream.getFinal();
    expect(env.status).toBe("completed");
    expect(String(env.data.reply).length).toBeGreaterThan(0);
  }, 120_000);

  it("video flow with the helper, plan-only, and a big upload in parts", async () => {
    const c = client();
    const dir = mkdtempSync(join(tmpdir(), "falcore-"));
    const f = join(dir, "clip.mp4");
    writeFileSync(f, mp4(4096));
    const r = await c.soundDesign.scoreVideo({ file: f, outDir: join(dir, "out") });
    expect(r.approved && r.files.length > 0 && r.downloaded.length === r.files.length).toBe(true);
    const plan = await c.soundDesign.scoreVideo({ file: f, approve: "never" });
    expect(plan.approved).toBe(false);
    const size = Number(process.env.FALCORE_LIVE_UPLOAD_BYTES ?? 36 * 1024 * 1024);
    const seen: number[] = [];
    const up = await c.uploads.create({ session_id: sid("up"), file: mp4(size), filename: "big.mp4", multipart: true, onProgress: (d) => seen.push(d) });
    expect(up.data.size_bytes).toBe(size);
    expect(Math.max(...seen)).toBe(size);
  }, 300_000);

  it("a missing request is a typed NotFoundError", async () => {
    const err = await client().requests.get(`req_${"0".repeat(20)}`).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.code).toBe("NOT_FOUND");
  });

  it.skipIf(!gateway || direct)("usage reports the key", async () => {
    const u = await client().usage.get();
    expect(["live", "test"]).toContain(u.key.mode);
  });
});
