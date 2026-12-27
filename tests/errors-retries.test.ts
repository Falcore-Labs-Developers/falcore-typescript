import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APIConnectionError, APIStatusError, AuthenticationError, ConflictError, Falcore, FalcoreError, InvalidRequestError, NotFoundError, PayloadTooLargeError,
  PermissionDeniedError, QuotaExceededError, RateLimitError, UpstreamError,
} from "../src/index.js";
import { KEY, fixture, fixtureText, jr, make, recordSleeps } from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

const CASES: [string, number, new (...a: never[]) => unknown, string | undefined][] = [
  ["gateway.401.invalid-key.json", 401, AuthenticationError, "UNAUTHORIZED"],
  ["gateway.401.key-expired.json", 401, AuthenticationError, "KEY_EXPIRED"],
  ["gateway.402.quota-exceeded.json", 402, QuotaExceededError, "QUOTA_EXCEEDED"],
  ["gateway.403.account-pending.json", 403, PermissionDeniedError, "ACCOUNT_PENDING"],
  ["gateway.404.route.json", 404, NotFoundError, "NOT_FOUND"],
  ["gateway.429.concurrency.json", 429, RateLimitError, "CONCURRENCY_LIMIT"],
  ["gateway.429.rate-limit.json", 429, RateLimitError, "RATE_LIMITED"],
  ["gateway.502.upstream.json", 502, UpstreamError, undefined],
  ["catalyst.404.file.json", 404, NotFoundError, "NOT_FOUND"],
  ["catalyst.415.media-type.json", 415, APIStatusError, "UNSUPPORTED_MEDIA_TYPE"],
  ["catalyst.422.invalid-request.json", 422, InvalidRequestError, "INVALID_REQUEST"],
];

describe("errors", () => {
  it.each(CASES)("%s becomes the right class", async (name, status, Cls, code) => {
    const body = fixture(`errors/${name}`);
    const { client } = make(() => jr(body, status), { maxRetries: 0 });
    const err = await client.usage.get().catch((e) => e);
    expect(err).toBeInstanceOf(Cls);
    expect(err.status).toBe(status);
    expect(err.requestId).toBe(body.request_id);
    if (code) expect(err.code).toBe(code);
    expect(err.retryable).toBe(body.error.retryable);
  });

  it("treats the edge's HTML 413 as PayloadTooLarge", async () => {
    const { client } = make(() => new Response(fixtureText("errors/edge.413.payload-too-large.html"), { status: 413, headers: { "content-type": "text/html" } }), { maxRetries: 0 });
    const err = await client.usage.get().catch((e) => e);
    expect(err).toBeInstanceOf(PayloadTooLargeError);
    expect(err.message).toContain("uploads.create");
  });

  it("parses the older {error, message} shape and keeps details", async () => {
    const a = make(() => jr({ error: "unauthorized", message: "Bad key." }, 401), { maxRetries: 0 });
    expect((await a.client.usage.get().catch((e) => e)).message).toBe("Bad key.");
    const b = make(() => jr(fixture("errors/gateway.402.quota-exceeded.json"), 402), { maxRetries: 0 });
    expect((await b.client.usage.get().catch((e) => e)).details).toEqual({ balance: 0, required: 1, unit: "PLUMES" });
  });
});

describe("retries", () => {
  it("429 waits exactly Retry-After then succeeds", async () => {
    const delays = recordSleeps();
    const { client, calls } = make((_c, n) => (n < 3 ? jr(fixture("errors/gateway.429.rate-limit.json"), 429, { "retry-after": "5" }) : jr(fixture("requests/list.200.json"))));
    await client.requests.list();
    expect(calls).toHaveLength(3);
    expect(delays).toEqual([5000, 5000]);
  });

  it("backs off exponentially with jitter and stops at maxRetries", async () => {
    const delays = recordSleeps();
    const { client, calls } = make(() => jr(fixture("errors/gateway.502.upstream.json"), 502), { maxRetries: 3 });
    await expect(client.usage.get()).rejects.toBeInstanceOf(UpstreamError);
    expect(calls).toHaveLength(4);
    delays.forEach((d, i) => { expect(d).toBeGreaterThanOrEqual(0.75 * 500 * 2 ** i); expect(d).toBeLessThanOrEqual(500 * 2 ** i); });
  });

  it("does not wait for a Retry-After over two minutes", async () => {
    const delays = recordSleeps();
    const { client } = make(() => jr(fixture("errors/gateway.429.rate-limit.json"), 429, { "retry-after": "500" }), { maxRetries: 1 });
    await expect(client.usage.get()).rejects.toBeInstanceOf(RateLimitError);
    expect(delays[0]).toBeLessThanOrEqual(8000);
  });

  it("never retries QUOTA_EXCEEDED, a reused key, or other 4xx", async () => {
    const q = make(() => jr(fixture("errors/gateway.402.quota-exceeded.json"), 402), { maxRetries: 5 });
    await expect(q.client.wave.generate({ session_id: "s", prompt: "x" })).rejects.toBeInstanceOf(QuotaExceededError);
    expect(q.calls).toHaveLength(1);
    const c = make(() => jr(fixture("requests/errors.409.key-reused.json"), 409), { maxRetries: 5 });
    await expect(c.client.wave.generate({ session_id: "s", prompt: "x" })).rejects.toBeInstanceOf(ConflictError);
    expect(c.calls).toHaveLength(1);
    for (const status of [400, 401, 403, 404, 422]) {
      const m = make(() => jr({ success: false, request_id: "r", error: { code: "X", message: "m", retryable: false } }, status), { maxRetries: 5 });
      await expect(m.client.usage.get()).rejects.toBeInstanceOf(APIStatusError);
      expect(m.calls).toHaveLength(1);
    }
  });

  it("reuses one Idempotency-Key across retries; each call gets a new one; a given one is used", async () => {
    recordSleeps();
    const { client, calls } = make((_c, n) => (n < 3 ? jr(fixture("errors/gateway.502.upstream.json"), 502) : jr(fixture("wave.generate.200.json"))));
    await client.wave.generate({ session_id: "s", prompt: "rain" });
    const keys = new Set(calls.map((c) => c.headers["idempotency-key"]));
    expect(calls).toHaveLength(3);
    expect(keys.size).toBe(1);
    const k = [...keys][0]!;
    expect(k.length).toBeGreaterThanOrEqual(8);
    expect(k.length).toBeLessThanOrEqual(128);
    const m = make(() => jr(fixture("wave.generate.200.json")));
    await m.client.wave.generate({ session_id: "s", prompt: "a" });
    await m.client.wave.generate({ session_id: "s", prompt: "a" });
    await m.client.wave.generate({ session_id: "s", prompt: "a" }, { idempotencyKey: "my-own-key-123" });
    const ks = m.calls.map((c) => c.headers["idempotency-key"]);
    expect(ks[0]).not.toBe(ks[1]);
    expect(ks[2]).toBe("my-own-key-123");
  });

  it("retries connection errors then raises APIConnectionError", async () => {
    recordSleeps();
    const { client, calls } = make(() => { throw new TypeError("fetch failed"); }, { maxRetries: 2 });
    await expect(client.usage.get()).rejects.toBeInstanceOf(APIConnectionError);
    expect(calls).toHaveLength(3);
  });

  it("an AbortSignal stops the call without retrying", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const { client, calls } = make(() => jr({}));
    await expect(client.usage.get({ signal: ctl.signal })).rejects.toThrow(/aborted/);
    expect(calls).toHaveLength(0);
  });
});

describe("the key", () => {
  it("is required, read from the environment, and never printed", async () => {
    const prev = process.env.FALCORE_API_KEY;
    delete process.env.FALCORE_API_KEY;
    expect(() => new Falcore()).toThrow(FalcoreError);
    process.env.FALCORE_API_KEY = KEY;
    expect(String(new Falcore())).not.toContain(KEY);
    if (prev === undefined) delete process.env.FALCORE_API_KEY; else process.env.FALCORE_API_KEY = prev;
    const { client, calls } = make(() => jr(fixture("errors/gateway.401.invalid-key.json"), 401), { maxRetries: 0 });
    expect(String(client)).toContain("fal_live_****");
    expect(JSON.stringify(client)).not.toContain(KEY);
    const err = await client.usage.get().catch((e) => e);
    expect(`${err} ${err.message} ${JSON.stringify(err.body)}`).not.toContain(KEY);
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("sends the right headers and path", async () => {
    const { client, calls } = make(() => jr(fixture("requests/list.200.json")), { defaultHeaders: { "x-team": "a" } });
    await client.requests.list();
    expect(calls[0]!.headers["user-agent"]).toMatch(/^falcore-node\//);
    expect(calls[0]!.headers["falcore-version"]).toBeTruthy();
    expect(calls[0]!.headers["x-team"]).toBe("a");
    expect(calls[0]!.url).toBe("https://api.test/v1/requests");
  });

  it("fetches a download link without the key", async () => {
    const { client, calls } = make(() => new Response(new Uint8Array([97, 98, 99])));
    const out = await client.files.downloadURL("https://api.test/v1/files/tok");
    expect(Array.from(out as Uint8Array)).toEqual([97, 98, 99]);
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });
});
