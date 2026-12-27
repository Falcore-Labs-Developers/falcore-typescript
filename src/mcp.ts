import { FalcoreError } from "./errors.js";
import { bad } from "./validate.js";
import type { FetchLike } from "./core.js";
import { VERSION } from "./version.js";

export const MCP_URL = "https://api.falcorelabs.com/mcp";
export const MCP_CLIENTS = ["claude-code", "claude-desktop", "cursor", "vscode", "windsurf", "stdio"] as const;
export type McpClient = (typeof MCP_CLIENTS)[number];

export interface CatalystMCPOptions {
  /** Defaults to `process.env.FALCORE_API_KEY`. */
  apiKey?: string;
  /** Defaults to `https://api.falcorelabs.com/mcp`. */
  url?: string;
  /** Milliseconds per call. Default 60 000. */
  timeoutMs?: number;
  fetch?: FetchLike;
}

const json = (v: unknown) => JSON.stringify(v, null, 2);

/**
 * The Falcore MCP server, from code. It is deliberately not called `mcp`, so it never collides with an MCP library you already import.
 *
 * ```ts
 * const mcp = new CatalystMCP({ apiKey: "fal_live_..." });
 * console.log(CatalystMCP.config("claude-code"));
 * const tools = await mcp.tools();
 * await mcp.call("get_usage", {});
 * ```
 */
export class CatalystMCP {
  readonly url: string;
  private readonly key: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private id = 0;
  private session: string | undefined;

  constructor(keyOrOptions?: string | CatalystMCPOptions, options: CatalystMCPOptions = {}) {
    const o: CatalystMCPOptions = typeof keyOrOptions === "string" ? { ...options, apiKey: keyOrOptions } : { ...keyOrOptions };
    const env = (typeof process !== "undefined" ? process.env : {}) as Record<string, string | undefined>;
    const key = o.apiKey ?? env.FALCORE_API_KEY;
    if (!key) throw new FalcoreError("No API key. Pass { apiKey } or set the FALCORE_API_KEY environment variable.");
    this.key = key;
    this.url = o.url ?? MCP_URL;
    this.timeoutMs = o.timeoutMs ?? 60_000;
    this.fetchImpl = o.fetch ?? (globalThis.fetch.bind(globalThis) as FetchLike);
  }

  toString(): string { return `CatalystMCP(url=${this.url}, apiKey=${this.key.slice(0, 9)}****)`; }
  toJSON(): Record<string, unknown> { return { url: this.url, apiKey: `${this.key.slice(0, 9)}****` }; }

  /** Setup text for an AI tool. It refers to `$FALCORE_API_KEY` and never contains your key. */
  static config(client: McpClient = "claude-code"): string {
    switch (client) {
      case "claude-code": return `claude mcp add --transport http falcore ${MCP_URL} --header "Authorization: Bearer $FALCORE_API_KEY"`;
      case "claude-desktop": return json({ mcpServers: { falcore: { command: "npx", args: ["-y", "@falcore/mcp"], env: { FALCORE_API_KEY: "<your key>" } } } });
      case "cursor": return json({ mcpServers: { falcore: { url: MCP_URL, headers: { Authorization: "Bearer ${env:FALCORE_API_KEY}" } } } });
      case "vscode": return json({ servers: { falcore: { type: "http", url: MCP_URL, headers: { Authorization: "Bearer ${input:falcore-key}" } } }, inputs: [{ id: "falcore-key", type: "promptString", description: "Falcore API key", password: true }] });
      case "windsurf": return json({ mcpServers: { falcore: { serverUrl: MCP_URL, headers: { Authorization: "Bearer ${env:FALCORE_API_KEY}" } } } });
      case "stdio": return "FALCORE_API_KEY=<your key> npx -y @falcore/mcp";
      default: throw bad("client", `unknown client ${JSON.stringify(client)}. Use one of: ${MCP_CLIENTS.join(", ")}.`);
    }
  }

  private async rpc(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.key}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "User-Agent": `falcore-node/${VERSION}`,
    };
    if (this.session) headers["Mcp-Session-Id"] = this.session;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }), signal: ctl.signal });
    } catch (cause) {
      throw new FalcoreError(`Could not reach the Falcore MCP server: ${cause instanceof Error ? cause.message : "network error"}`, { cause });
    } finally { clearTimeout(timer); }
    this.session = res.headers.get("mcp-session-id") ?? this.session;
    if (!res.ok) throw new FalcoreError(`The MCP server answered HTTP ${res.status}.`);
    let text = await res.text();
    if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      const data = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart());
      text = data.at(-1) ?? "{}";
    }
    let msg: { result?: unknown; error?: { message?: string } };
    try { msg = JSON.parse(text) as typeof msg; } catch { throw new FalcoreError("The MCP server answered with a body that is not JSON."); }
    if (msg.error) throw new FalcoreError(String(msg.error.message ?? "MCP error"));
    return msg.result;
  }

  /** The tools the server offers (`name`, `description`, `inputSchema`). */
  async tools(): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
    const r = (await this.rpc("tools/list")) as { tools?: Array<{ name: string }> } | undefined;
    return r?.tools ?? [];
  }

  /** Run one tool and return its MCP result (`content`, `isError`). */
  call(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    return this.rpc("tools/call", { name, arguments: args });
  }
}
