import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run, savedKey } from "../src/cli.js";
import { VERSION } from "../src/version.js";
import { jr, make, sse } from "./helpers.js";

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    out: (t: string) => { stdout += t; },
    err: (t: string) => { stderr += t; },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("cli", () => {
  it("prints version", async () => {
    const io = capture();
    const code = await run(["--version"], io);
    expect(code).toBe(0);
    expect(io.stdout().trim()).toBe(`falcore ${VERSION}`);
  });

  it("prints help and handles missing args", async () => {
    const h = capture();
    expect(await run(["--help"], h)).toBe(0);
    expect(h.stdout()).toContain("Commands:");
    const empty = capture();
    expect(await run([], empty)).toBe(2);
    expect(empty.stderr()).toContain("Usage:");
  });

  it("prints mcp config snippets and rejects unknown client", async () => {
    const ok = capture();
    expect(await run(["mcp", "config", "cursor"], ok)).toBe(0);
    expect(ok.stdout()).toContain("https://api.falcorelabs.com/mcp");
    const bad = capture();
    expect(await run(["mcp", "config", "unknown"], bad)).toBe(2);
  });

  it("saves and reads api key on login", async () => {
    const dir = mkdtempSync(join(tmpdir(), "falcore-cli-"));
    try {
      const cfg = join(dir, "config.json");
      const env = { FALCORE_CONFIG: cfg };
      const bad = capture();
      expect(await run(["login"], { ...bad, env, ask: async () => "not-a-key" })).toBe(2);

      const ok = capture();
      const code = await run(["login"], { ...ok, env, ask: async () => "fal_test_secretvalue123" });
      expect(code).toBe(0);
      expect(ok.stdout()).toContain("fal_test_****");
      expect(ok.stdout()).not.toContain("secretvalue123");
      expect(JSON.parse(readFileSync(cfg, "utf8"))).toEqual({ api_key: "fal_test_secretvalue123" });
      expect(savedKey(env)).toBe("fal_test_secretvalue123");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints usage in text and json modes", async () => {
    const { client } = make(() => jr({
      success: true,
      request_id: "req_1",
      status: "completed",
      files: [],
      usage: { plumes: 0 },
      data: {
        key: { prefix: "fal_test_", mode: "test" },
        plumes: { remaining: 500, used: 12, exhausted: false, exhausted_at: null },
        requests: 4,
        limits: {},
      },
    }));
    const text = capture();
    expect(await run(["usage"], { ...text, env: {}, makeClient: () => client })).toBe(0);
    expect(text.stdout()).toContain("500 plumes left");

    const j = capture();
    expect(await run(["--json", "usage"], { ...j, env: {}, makeClient: () => client })).toBe(0);
    expect(JSON.parse(j.stdout()).plumes.remaining).toBe(500);
  });

  it("streams chat replies", async () => {
    const { client } = make(() => sse(
      `event: message\ndata: {"event":"message","data":{"text":"hi "}}\n\n`
      + `event: message\ndata: {"event":"message","data":{"text":"there"}}\n\n`
      + `event: done\ndata: {"event":"done","status":"completed","data":{}}\n\n`,
    ));
    const io = capture();
    const code = await run(["chat", "hello"], { ...io, env: {}, makeClient: () => client });
    expect(code).toBe(0);
    expect(io.stdout()).toBe("hi there\n");
  });

  it("returns error on unknown command", async () => {
    const { client } = make(() => jr({ success: true, request_id: "req_1", status: "completed", files: [], usage: { plumes: 0 }, data: {} }));
    const io = capture();
    expect(await run(["nope"], { ...io, env: {}, makeClient: () => client })).toBe(2);
    expect(io.stderr()).toContain("Unknown command: nope");
  });
});
