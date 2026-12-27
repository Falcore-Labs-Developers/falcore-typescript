/**
 * Describe the tools your editor or plugin can run, without writing JSON Schema by hand.
 *
 * ```ts
 * const placeClip = new Tool({
 *   name: "place_clip",
 *   description: "Place a clip on the timeline",
 *   params: [
 *     { name: "file_id", type: "string", description: "The file to place", required: true },
 *     { name: "start", type: "number", description: "Start time in seconds", required: true },
 *   ],
 * });
 * await catalyst.tools.register([placeClip]);
 * ```
 *
 * A `Tool` becomes the JSON the API expects (`{ name, description, input_schema }`) only when it is sent. Plain objects in that shape are
 * accepted wherever a `Tool` is, so nothing written before this module existed needs to change.
 */
import type { Catalyst } from "./catalyst.js";
import { APIStatusError, FalcoreError, InvalidRequestError } from "./errors.js";
import type { Envelope, ToolCapabilities } from "./models.js";
import type { ToolDef } from "./resources.js";
import { dataOf, parseEnvelope, type RequestOptions } from "./core.js";
import * as V from "./validate.js";

export const DEFAULT_CLIENT_ID = "sdk";
export const JSON_TYPES = ["string", "number", "integer", "boolean", "array", "object", "null"] as const;
export type JsonType = (typeof JSON_TYPES)[number];
const MAX_ID = 160;

/**
 * The `client_id` that goes on the wire for tools that belong to one session: `<client_id>:<session_id>`.
 *
 * The API keeps tools per account and `client_id`. Putting the session into that identifier is how one session's tools stay apart from
 * another's without the server having to know about sessions. The SDK does it for every call; it shows in `tools.list()` results and is
 * what you would send yourself when calling the HTTP API directly.
 */
export function scopeId(clientId: string, sessionId: string): string {
  V.identifier("client_id", clientId);
  V.identifier("session_id", sessionId);
  const wire = `${clientId}:${sessionId}`;
  if (wire.length > MAX_ID) throw V.bad("client_id", `plus the session id must fit in ${MAX_ID} characters, got ${wire.length}.`);
  return wire;
}

/** One argument of a tool. */
export interface ParamSpec {
  name: string;
  /** A JSON type name. Default `string`. */
  type?: JsonType;
  description?: string;
  /** The agent must always give it. */
  required?: boolean;
  /** Restrict the value to this list. */
  enum?: unknown[];
  /** The type of the elements of an `array`. */
  items?: JsonType;
  /** Documentation for the agent; the API does not fill it in. */
  default?: unknown;
}

export interface ToolOptions {
  name: string;
  /** Tells the agent when to use the tool. Write it for the agent. */
  description?: string;
  /** The arguments: a list of `ParamSpec`, or `{ start: "number" }` / `{ start: { type: "number", description: "..." } }`. */
  params?: ParamSpec[] | Record<string, JsonType | Omit<ParamSpec, "name">>;
  /** A ready-made JSON Schema instead of `params`. Not both. */
  inputSchema?: Record<string, unknown>;
}

function jsonType(field: string, value: unknown): JsonType {
  if (typeof value !== "string" || !(JSON_TYPES as readonly string[]).includes(value)) throw V.bad(field, `unknown type ${JSON.stringify(value)}. Use one of: ${JSON_TYPES.join(", ")}.`);
  return value as JsonType;
}

function paramSchema(p: ParamSpec): Record<string, unknown> {
  if (typeof p.name !== "string" || !p.name.trim()) throw V.bad("params", "every parameter needs a non-empty name.");
  const type = jsonType(`params.${p.name}.type`, p.type ?? "string");
  const out: Record<string, unknown> = { type };
  if (p.description) out.description = p.description;
  if (p.enum !== undefined) out.enum = [...p.enum];
  if (p.items !== undefined) {
    if (type !== "array") throw V.bad(`params.${p.name}.items`, "is only meaningful for type 'array'.");
    out.items = { type: jsonType(`params.${p.name}.items`, p.items) };
  }
  if (p.default !== undefined) out.default = p.default;
  return out;
}

function objectSchema(params: ToolOptions["params"]): Record<string, unknown> {
  const specs: ParamSpec[] = Array.isArray(params)
    ? params
    : Object.entries(params ?? {}).map(([name, spec]) => (typeof spec === "string" ? { name, type: spec } : { ...spec, name }));
  const names = specs.map((p) => p.name);
  if (new Set(names).size !== names.length) throw V.bad("params", `parameter names must be unique, got ${JSON.stringify(names)}.`);
  const schema: Record<string, unknown> = { type: "object", properties: Object.fromEntries(specs.map((p) => [p.name, paramSchema(p)])) };
  const required = specs.filter((p) => p.required).map((p) => p.name);
  if (required.length) schema.required = required;
  return schema;
}

/** A tool the agent can ask your editor or plugin to run. */
export class Tool {
  readonly name: string;
  readonly description: string;
  private readonly options: ToolOptions;
  constructor(options: ToolOptions) {
    this.options = options;
    this.name = options.name;
    this.description = options.description ?? "";
  }
  /** The JSON the API takes: `{ name, description, input_schema }`. */
  toDefinition(): ToolDef {
    const o = this.options;
    if (typeof o.name !== "string" || !o.name.trim()) throw V.bad("name", "a tool needs a non-empty name.");
    if (o.params !== undefined && o.inputSchema !== undefined) throw V.bad("params", "give either params or inputSchema, not both.");
    return { name: o.name, description: this.description, input_schema: o.inputSchema ? { ...o.inputSchema } : objectSchema(o.params) };
  }
}

export type ToolLike = Tool | ToolDef;

/** One tool or a list (`Tool` objects and/or ready-made objects) as the list of definitions the API takes. */
export function asDefinitions(tools: ToolLike | ToolLike[]): ToolDef[] {
  const list = Array.isArray(tools) ? tools : [tools];
  const out = list.map((t) => {
    if (t instanceof Tool) return t.toDefinition();
    if (t && typeof t === "object" && typeof t.name === "string" && t.name.trim()) return { ...t };
    throw V.bad("tools", "every tool needs a non-empty 'name'.");
  });
  const names = out.map((d) => d.name);
  const dupes = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
  if (dupes.length) throw V.bad("tools", `tool names must be unique in one call, repeated: ${JSON.stringify(dupes)}.`);
  return out;
}

/** One registered tool, as `catalyst.tools.list()` returns it. `client_id` is its tool set (`<client>:<session>` for the SDK's). */
export interface RegisteredTool { client_id: string; name: string; description: string; input_schema: Record<string, unknown>; updated_at: number }

/** The answer to a registration. */
export interface ToolRegistration {
  accepted: string[];
  rejected: Array<{ name: string; reason: string } & Record<string, unknown>>;
  /** The tool set the SDK registered into. */
  client_id: string;
  ok: boolean;
}

export interface ToolScope {
  /** Defaults to the client's `clientId` (`sdk`). */
  client_id?: string;
  /** Defaults to the client's current session. */
  session_id?: string;
}
export interface RegisterToolsOptions extends ToolScope {
  /** `upsert` adds or updates the tools you pass, `replace` makes them the whole set, `delete` removes the named ones. Default `upsert`. */
  mode?: "upsert" | "replace" | "delete";
  /** A tool the API refuses throws `InvalidRequestError` (default). With `false`, read `result.rejected`. */
  strict?: boolean;
  /**
   * `{ multi_call: true, max_calls: 16 }` asks to be given several tool calls in one turn (needs `CLIENT_TOOL_MULTI_CALL` on the server; where it
   * is off the agent keeps sending one call per turn). Stored with the tool set.
   */
  capabilities?: ToolCapabilities;
}

function registration(env: Envelope, scope: string, strict: boolean): ToolRegistration {
  const d = dataOf(env) as Record<string, unknown>;
  const top = env as unknown as Record<string, unknown>;
  const acc = d.accepted ?? top.accepted;
  const rej = d.rejected ?? top.rejected;
  const out: ToolRegistration = {
    accepted: Array.isArray(acc) ? acc.map(String) : [],
    rejected: Array.isArray(rej) ? (rej.filter((r) => r && typeof r === "object") as ToolRegistration["rejected"]) : [],
    client_id: scope,
    ok: true,
  };
  out.ok = out.rejected.length === 0;
  if (strict && !out.ok) {
    throw new InvalidRequestError(`The API refused ${out.rejected.length} tool(s): ${out.rejected.map((r) => `${r.name}: ${r.reason}`).join("; ")}`, { status: 422, code: "TOOL_REJECTED", details: out.rejected });
  }
  return out;
}

/**
 * Client tools on the `Catalyst` client. Tools belong to a session (and a tool-set name, `client_id`).
 *
 * ```ts
 * await catalyst.tools.register([placeClip]);     // for catalyst.sessionId
 * await catalyst.tools.list();                      // this session's tools
 * await catalyst.chat.create("add a whoosh", { tools: true });
 * ```
 *
 * The old call `catalyst.tools.register("client-id", [{ ... }], mode)` still works and is not tied to a session.
 */
export class CatalystTools {
  /** @internal */
  constructor(private readonly c: Catalyst) {}

  /** The `client_id` sent to the API for this tool set. */
  scopeId(scope: ToolScope = {}): string { return this.c.toolScope(scope.client_id, scope.session_id); }

  register(tools: ToolLike | ToolLike[], options?: RegisterToolsOptions, request?: RequestOptions): Promise<ToolRegistration>;
  /** The old form: not tied to a session. */
  register(clientId: string, tools: ToolDef[], mode?: "upsert" | "replace" | "delete", request?: RequestOptions & { capabilities?: ToolCapabilities }): Promise<Envelope>;
  async register(first: string | ToolLike | ToolLike[], second?: unknown, third?: unknown, fourth?: RequestOptions): Promise<Envelope | ToolRegistration> {
    if (typeof first === "string") return this.c.falcore.tools.register(first, (second ?? []) as ToolDef[], (third as "upsert" | "replace" | "delete" | undefined) ?? "upsert", fourth as RequestOptions & { capabilities?: ToolCapabilities });
    const o = (second ?? {}) as RegisterToolsOptions;
    const scope = this.c.toolScope(o.client_id, o.session_id);
    const env = await this.c.falcore.tools.register(scope, asDefinitions(first), o.mode ?? "upsert", { ...(third as RequestOptions | undefined), ...(o.capabilities ? { capabilities: o.capabilities } : {}) });
    return registration(env, scope, o.strict ?? true);
  }

  /**
   * The tools registered for this session (or for `client_id` / `session_id`). `{ all: true }` lists every tool the account has
   * registered, across all sessions and clients.
   */
  async list(options: ToolScope & { all?: boolean } = {}, request?: RequestOptions): Promise<RegisteredTool[]> {
    const query = options.all ? {} : { client_id: this.c.toolScope(options.client_id, options.session_id) };
    try {
      const env = await this.c.falcore.call({ method: "GET", path: "/tools", query, ...(request ? { options: request } : {}) }, parseEnvelope);
      const tools = dataOf(env).tools;
      return Array.isArray(tools) ? (tools as RegisteredTool[]) : [];
    } catch (e) {
      if (e instanceof APIStatusError && (e.status === 404 || e.status === 405)) {
        throw new FalcoreError(`This server cannot list registered tools (GET /v1/tools answered ${e.status}). Listing needs a gateway that keeps a copy of registrations; register again through a current gateway first.`);
      }
      throw e;
    }
  }

  /** Remove tools by name from a session's set. */
  delete(names: string | string[], options: ToolScope = {}, request?: RequestOptions): Promise<ToolRegistration> {
    const list = (Array.isArray(names) ? names : [names]).map((name) => ({ name }));
    return this.register(list as unknown as ToolDef[], { ...options, mode: "delete" }, request);
  }
}
