import { describe, expect, it } from "vitest";
import { Catalyst, FalcoreError, InvalidRequestError, Tool, scopeId } from "../src/index.js";
import { KEY, jr, sse } from "./helpers.js";

type Handler = (c: { url: URL; method: string; body: Record<string, any> | undefined }) => Response;

function make(handler: Handler) {
  const calls: Array<{ url: URL; method: string; body: Record<string, any> | undefined }> = [];
  const fetch = async (u: string, init: RequestInit = {}) => {
    const call = { url: new URL(u), method: String(init.method), body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    return handler(call);
  };
  const catalyst = new Catalyst(KEY, { baseURL: "https://api.test", fetch, timeout: 900_000 });
  return { catalyst, calls, last: () => calls.at(-1)! };
}

const accepted = (names: string[], rejected: unknown[] = []) => jr({ success: true, accepted: names, rejected });
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify({ event, request_id: "req_x", session_id: "s", data })}\n\n`;
const DONE = frame("done", { summary: { reply: "All placed.", status: "completed" }, files: [], usage: { plumes: 0 } });

const PLACE = new Tool({
  name: "place_clip",
  description: "Place a clip",
  params: [
    { name: "file_id", type: "string", description: "The file", required: true },
    { name: "start", type: "number", description: "Seconds", required: true },
    { name: "track", type: "integer" },
  ],
});

describe("describing a tool", () => {
  it("becomes the JSON the API expects", () => {
    expect(PLACE.toDefinition()).toEqual({
      name: "place_clip",
      description: "Place a clip",
      input_schema: {
        type: "object",
        properties: { file_id: { type: "string", description: "The file" }, start: { type: "number", description: "Seconds" }, track: { type: "integer" } },
        required: ["file_id", "start"],
      },
    });
  });
  it("takes a record of params, arrays, enums, defaults and a ready-made schema; no params means no arguments", () => {
    const t = new Tool({ name: "mark", description: "d", params: { at: "number", label: { type: "string", required: true }, ids: { type: "array", items: "string" }, mode: { enum: ["a", "b"], default: "a" } } });
    const schema = t.toDefinition().input_schema as any;
    expect(schema.properties.at).toEqual({ type: "number" });
    expect(schema.properties.ids).toEqual({ type: "array", items: { type: "string" } });
    expect(schema.properties.mode).toEqual({ type: "string", enum: ["a", "b"], default: "a" });
    expect(schema.required).toEqual(["label"]);
    expect(new Tool({ name: "ping" }).toDefinition().input_schema).toEqual({ type: "object", properties: {} });
    const raw = { type: "object", properties: { q: { type: "string" } } };
    expect(new Tool({ name: "y", inputSchema: raw }).toDefinition().input_schema).toEqual(raw);
  });
  it("catches mistakes before anything is sent", () => {
    for (const bad of [
      () => new Tool({ name: "" }).toDefinition(),
      () => new Tool({ name: "x", params: [{ name: "a", type: "colour" as never }] }).toDefinition(),
      () => new Tool({ name: "x", params: [{ name: "a" }, { name: "a" }] }).toDefinition(),
      () => new Tool({ name: "x", params: [{ name: "a", items: "string" }] }).toDefinition(),
      () => new Tool({ name: "x", params: [{ name: "a" }], inputSchema: { type: "object" } }).toDefinition(),
    ]) expect(bad).toThrow(InvalidRequestError);
  });
});

describe("sessions and scope", () => {
  it("joins client and session, and checks the length", () => {
    expect(scopeId("premiere", "s1")).toBe("premiere:s1");
    expect(() => scopeId("c".repeat(100), "s".repeat(100))).toThrow(InvalidRequestError);
    expect(() => scopeId("bad id", "s1")).toThrow(InvalidRequestError);
  });
  it("updateSessionId switches the session and rejects bad ids", () => {
    const { catalyst } = make(() => jr({}));
    const first = catalyst.sessionId;
    expect(catalyst.updateSessionId("user-42")).toBe("user-42");
    expect(catalyst.sessionId).toBe("user-42");
    expect(first).not.toBe("user-42");
    for (const bad of ["", "has space"]) expect(() => catalyst.updateSessionId(bad)).toThrow(InvalidRequestError);
    expect(catalyst.sessionId).toBe("user-42");
  });
});

describe("register, list and delete", () => {
  it("registers into the current session's tool set", async () => {
    const { catalyst, last } = make(() => accepted(["place_clip"]));
    catalyst.updateSessionId("user-1");
    const result = await catalyst.tools.register([PLACE, { name: "raw", description: "dict form", input_schema: { type: "object" } }]);
    expect(last().method).toBe("POST");
    expect(last().url.pathname).toBe("/v1/tools");
    expect(last().body).toMatchObject({ client_id: "sdk:user-1", mode: "upsert" });
    expect(last().body!.tools.map((t: any) => t.name)).toEqual(["place_clip", "raw"]);
    expect(result).toMatchObject({ accepted: ["place_clip"], client_id: "sdk:user-1", ok: true });
  });
  it("takes one tool, a named client and an explicit session; clientId can be set", async () => {
    const { catalyst, last } = make(() => accepted(["place_clip"]));
    await catalyst.tools.register(PLACE, { client_id: "premiere", session_id: "other", mode: "replace" });
    expect(last().body).toMatchObject({ client_id: "premiere:other", mode: "replace" });
    catalyst.clientId = "resolve";
    await catalyst.tools.register(PLACE);
    expect(last().body!.client_id).toBe(`resolve:${catalyst.sessionId}`);
    expect(new Catalyst(KEY, { clientId: "fl" }).clientId).toBe("fl");
  });
  it("throws for a refused tool unless strict is false", async () => {
    const rejected = [{ name: "wave", reason: "collides with a server tool" }];
    const { catalyst } = make(() => accepted(["ok"], rejected));
    await expect(catalyst.tools.register([{ name: "ok", description: "" }, { name: "wave", description: "" }])).rejects.toThrow(/wave: collides/);
    const result = await catalyst.tools.register([{ name: "ok", description: "" }, { name: "wave", description: "" }], { strict: false });
    expect(result).toMatchObject({ accepted: ["ok"], rejected, ok: false });
  });
  it("keeps the old two-argument form, not tied to a session", async () => {
    const { catalyst, last } = make(() => jr({ success: true, request_id: "r" }));
    await catalyst.tools.register("c1", [{ name: "t", description: "d" }], "replace");
    expect(last().body).toEqual({ client_id: "c1", tools: [{ name: "t", description: "d" }], mode: "replace" });
  });
  it("lists this session's tools, or everything", async () => {
    const listing = { count: 1, tools: [{ client_id: "sdk:s9", name: "place_clip", description: "Place", input_schema: {}, updated_at: 5 }], clients: {} };
    const { catalyst, last } = make(() => jr({ success: true, request_id: "r", status: "completed", data: listing }));
    catalyst.updateSessionId("s9");
    const tools = await catalyst.tools.list();
    expect(last().method).toBe("GET");
    expect(last().url.searchParams.get("client_id")).toBe("sdk:s9");
    expect(tools.map((t) => [t.name, t.client_id, t.updated_at])).toEqual([["place_clip", "sdk:s9", 5]]);
    await catalyst.tools.list({ all: true });
    expect(last().url.searchParams.has("client_id")).toBe(false);
    await catalyst.tools.list({ client_id: "premiere", session_id: "x" });
    expect(last().url.searchParams.get("client_id")).toBe("premiere:x");
  });
  it("explains itself when the server has no list route", async () => {
    const { catalyst } = make(() => jr({ error: { code: "METHOD_NOT_ALLOWED", message: "no" } }, 405));
    await expect(catalyst.tools.list()).rejects.toThrow(FalcoreError);
    await expect(catalyst.tools.list()).rejects.toThrow(/cannot list registered tools/);
  });
  it("deletes by name", async () => {
    const { catalyst, last } = make(() => accepted(["a", "b"]));
    await catalyst.tools.delete(["a", "b"], { session_id: "s" });
    expect(last().body).toEqual({ client_id: "sdk:s", tools: [{ name: "a" }, { name: "b" }], mode: "delete" });
    await catalyst.tools.delete("a", { session_id: "s" });
    expect(last().body!.tools).toEqual([{ name: "a" }]);
  });
});

describe("chat and the runner", () => {
  it("sends the session tool set only when asked", async () => {
    const { catalyst, last } = make(() => jr({ success: true, request_id: "r", status: "completed", files: [], usage: { plumes: 0 }, data: {} }));
    catalyst.updateSessionId("u1");
    await catalyst.chat.create("hello");
    expect(last().body!.client_id).toBeUndefined();
    await catalyst.chat.create("hello", { tools: true });
    expect(last().body!.client_id).toBe("sdk:u1");
    expect(last().body!.tools).toBeUndefined();
    await catalyst.chat.create("hello", { client_id: "premiere", session_id: "u2" });
    expect(last().body).toMatchObject({ client_id: "premiere:u2", session_id: "u2" });
  });
  it("catalyst.toolRunner registers for its session and answers tool calls", async () => {
    const log: Record<string, any>[] = [];
    const turns = [
      frame("tool_call", { tool_call_id: "tc1", tool_name: "place_clip", arguments: { file_id: "f", start: 2.5 } }),
      frame("started", {}) + DONE,
    ];
    const { catalyst } = make((c) => {
      log.push(c.body ?? {});
      return c.url.pathname.endsWith("/chat") ? sse(turns.shift()!) : accepted(["place_clip"]);
    });
    catalyst.updateSessionId("user-7");
    const runner = catalyst.toolRunner("premiere");
    runner.tool("place_clip", { description: "Place" }, (call) => ({ track: 2, offset: call.arguments.start }));
    const env = await runner.run({ message: "put a whoosh at 2.5" });
    expect(env.data.reply).toBe("All placed.");
    expect(log[0]).toMatchObject({ client_id: "premiere:user-7", mode: "replace" });
    expect(log[1]).toMatchObject({ client_id: "premiere:user-7", session_id: "user-7" });
    expect(log[2]!.client_tool_result.result).toEqual({ success: true, data: { track: 2, offset: 2.5 } });
  });
});
