import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import { Falcore, type FalcoreOptions } from "../src/index.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "fixtures");
export const fixture = (n: string) => JSON.parse(readFileSync(join(FIX, n), "utf8"));
export const fixtureText = (n: string) => readFileSync(join(FIX, n), "utf8");
export const KEY = "fal_live_SECRETSECRETSECRET1234567890";
export const RID = "req_0123456789abcdef0123";

export const jr = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-request-id": RID, ...headers } });
export const sse = (text: string, status = 200) => new Response(text, { status, headers: { "content-type": "text/event-stream" } });

export interface Call { url: string; method: string; headers: Record<string, string>; body: string | undefined; init: RequestInit }
export function make(handler: (c: Call, n: number) => Response | Promise<Response>, opts: FalcoreOptions = {}) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    const c: Call = { url, method: String(init.method), headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])), body: typeof init.body === "string" ? init.body : undefined, init };
    calls.push(c);
    return handler(c, calls.length);
  };
  const client = new Falcore({ apiKey: KEY, baseURL: "https://api.test", timeout: 900_000, fetch, ...opts });
  return { client, calls, json: (i = -1) => JSON.parse(calls.at(i)!.body!) };
}

/** Retry waits are recorded and skipped; request timeouts (>= 900 s) are never fired. */
export function recordSleeps(): number[] {
  const delays: number[] = [];
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", ((fn: () => void, ms?: number) => {
    if ((ms ?? 0) >= 900_000) return real(() => undefined, 0);
    delays.push(ms ?? 0);
    fn();
    return real(() => undefined, 0);
  }) as typeof setTimeout);
  return delays;
}
