import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FalcoreError } from "../src/index.js";
import { fixture, jr, make, sse } from "./helpers.js";

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify({ event, request_id: "req_x", session_id: "s", data })}\n\n`;
const DONE = frame("done", { summary: { reply: "All placed.", status: "completed" }, files: [], usage: { plumes: 0 } });

function toolServer(log: Record<string, any>[]) {
  const turns = [
    frame("started", {}) + frame("tool_call", { tool_call_id: "tc1", tool_name: "place_clip", arguments: { file_id: "fil_1", start: 2.5 } }),
    frame("started", {}) + frame("tool_call", { tool_call_id: "tc2", tool_name: "missing_tool", arguments: {} }),
    frame("started", {}) + DONE,
  ];
  return (c: { url: string; body: string | undefined }) => {
    if (c.url.endsWith("/chat")) { log.push(JSON.parse(c.body!)); return sse(turns.shift()!); }
    return jr({ success: true, request_id: "r", data: { registered: 1 } });
  };
}

describe("ClientToolRunner", () => {
  it("registers, runs tools and answers until done", async () => {
    const log: Record<string, any>[] = [];
    const { client, json } = make(toolServer(log));
    const runner = client.toolRunner("premiere", { editorContext: () => ({ playhead: 12 }) });
    runner.tool("place_clip", { description: "Place a clip", input_schema: { type: "object" } }, (call) => ({ track: 2, offset: call.arguments.start }));
    await runner.register();
    expect(json()).toEqual({ client_id: "premiere", tools: [{ name: "place_clip", description: "Place a clip", input_schema: { type: "object" } }], mode: "replace" });
    const env = await runner.run({ session_id: "s", message: "Put the whoosh at 2.5 s" });
    expect(env.data.reply).toBe("All placed.");
    expect(log).toHaveLength(3);
    expect(log[0]).toMatchObject({ input: { prompt: "Put the whoosh at 2.5 s" }, editor_context: { playhead: 12 }, client_id: "premiere" });
    expect(log[1]!.client_tool_result).toEqual({ tool_call_id: "tc1", result: { success: true, data: { track: 2, offset: 2.5 } } });
    expect(log[2]!.client_tool_result.tool_call_id).toBe("tc2");
    expect(log[2]!.client_tool_result.result.success).toBe(false);
  });
  it("reports a throwing handler as a failed result, stops at maxTurns, and needs uploadVideo for needs_video", async () => {
    const log: Record<string, any>[] = [];
    const { client } = make(toolServer(log));
    const r = client.toolRunner("c");
    r.tool("place_clip", { description: "d" }, () => { throw new Error("timeline locked"); });
    await r.run({ session_id: "s", message: "go" });
    expect(log[1]!.client_tool_result.result).toEqual({ success: false, error: "timeline locked" });
    const loop = make(() => sse(frame("tool_call", { tool_call_id: "t", tool_name: "x", arguments: {} })));
    const r2 = loop.client.toolRunner("c", { maxTurns: 3 });
    r2.tool("x", { description: "d" }, () => ({}));
    await expect(r2.run({ session_id: "s", message: "go" })).rejects.toThrow(/3 turns/);
    const nv = make(() => sse(frame("needs_video", {})));
    await expect(nv.client.toolRunner("c").run({ session_id: "s", message: "x" })).rejects.toBeInstanceOf(FalcoreError);
  });
});

const PLAN = { success: true, request_id: "req_p", service: "catalyst", session_id: "s", status: "needs_input", data: { request: { id: "req_p", status: "needs_input" }, result: { reply: "plan ready", plan: { version: 1, markdown: "# Plan v1" } } }, files: [], usage: { plumes: 0 }, error: null };
const FILES = { success: true, request_id: "req_f", service: "catalyst", session_id: "s", status: "completed", data: { request: { id: "req_f", status: "completed" }, result: { reply: "done" } }, files: [{ file_id: "fil_a", kind: "audio", role: "ambience", format: "wav" }, { file_id: "fil_b", kind: "audio", role: "foley", format: "wav" }], usage: { plumes: 0 }, error: null };

function scoreServer(log: Record<string, any>[]) {
  return (c: { url: string; method: string; body: string | undefined }) => {
    const p = new URL(c.url).pathname;
    if (p === "/v1/upload") return jr(fixture("upload.200.json"));
    if (p === "/v1/chat") {
      const body = JSON.parse(c.body!);
      log.push(body);
      if (body.options.async) {
        const rid = body.input.prompt === "PROCEED" ? "req_f" : "req_p";
        return jr({ success: true, request_id: rid, status: "queued", data: { request: { id: rid, status: "queued" } } }, 202);
      }
      return jr({ success: true, request_id: "req_e", status: "needs_input", data: { reply: "saved", plan: { version: 2, markdown: body.plan_markdown } }, files: [], usage: { plumes: 0 }, error: null });
    }
    if (p.startsWith("/v1/requests/")) return jr(p.endsWith("req_f") ? FILES : PLAN);
    if (p === "/v1/download") return jr({ success: true, request_id: "r", data: { url: "https://api.test/v1/files/t" } });
    if (p === "/v1/files/t") return new Response(new Uint8Array([82, 73, 70, 70]));
    throw new Error(p);
  };
}

describe("soundDesign.scoreVideo", () => {
  const video = () => { const d = mkdtempSync(join(tmpdir(), "falcore-")); const f = join(d, "v.mp4"); writeFileSync(f, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypmp42"), Buffer.alloc(100, 120)])); return { d, f }; };

  it("full flow with an edit, downloads every layer", async () => {
    const { d, f } = video();
    const log: Record<string, any>[] = [];
    const stages: string[] = [];
    const { client } = make(scoreServer(log));
    const r = await client.soundDesign.scoreVideo({ file: f, prompt: "ambience", session_id: "s", edit: (p) => `${p}\n- more`, outDir: join(d, "out"), onProgress: (s) => stages.push(s) });
    expect(r.approved).toBe(true);
    expect(r.plan_markdown).toBe("# Plan v1\n- more");
    expect(log.filter((b) => "plan_markdown" in b).map((b) => b.plan_markdown)).toEqual(["# Plan v1\n- more"]);
    expect(r.downloaded.map((x) => x.split("/").pop())).toEqual(["01-ambience-fil_a.wav", "02-foley-fil_b.wav"]);
    expect(readFileSync(r.downloaded[0]!).toString()).toBe("RIFF");
    expect(stages).toEqual(["uploading", "planning", "generating", "downloading"]);
    expect(log[0]!.input).toEqual({ prompt: "ambience", video_id: "vid_e1608b5080dd4be6b8fcbf24" });
    expect(log.at(-1)!.input).toEqual({ prompt: "PROCEED" });
  });

  it("never stops at the plan; a callback can decline or replace the plan", async () => {
    const { f } = video();
    const log: Record<string, any>[] = [];
    const { client } = make(scoreServer(log));
    const never = await client.soundDesign.scoreVideo({ file: f, approve: "never" });
    expect(never.approved).toBe(false);
    expect(never.files).toEqual([]);
    expect(log.every((b) => b.input?.prompt !== "PROCEED")).toBe(true);
    expect((await client.soundDesign.scoreVideo({ file: f, approve: () => false })).approved).toBe(false);
    const edited = await client.soundDesign.scoreVideo({ file: f, approve: async () => "# My plan" });
    expect(edited.approved).toBe(true);
    expect(edited.plan_markdown).toBe("# My plan");
    expect(edited.files).toHaveLength(2);
  });
});
