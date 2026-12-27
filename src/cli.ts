import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { APIStatusError, CatalystMCP, Falcore, FalcoreError, MCP_CLIENTS, VERSION, type McpClient } from "./index.js";
import { maskKey } from "./core.js";

const USAGE = `falcore - sound effects, music and sound design for video

Usage:
  falcore [--version] [--base-url URL] [--json] <command> [args]

Commands:
  login                                save your API key (~/.config/falcore/config.json)
  usage                                balance and limits
  sound <prompt> [-o FILE] [-d SECS] [--session ID]
                                       generate a sound effect
  compose <prompt> [-o FILE] [-d SECS] [--effort low|mid] [--session ID]
                                       compose music
  chat <message> [--session ID]        talk to the agent (streams the reply)
  score <video> [-p PROMPT] [-o DIR] [-y|--yes] [--session ID]
                                       sound-design a video
  mcp config <client>                  print MCP setup (${MCP_CLIENTS.join(", ")})
`;

export interface CliIO {
  out: (text: string) => void;
  err: (text: string) => void;
  ask: (prompt: string) => Promise<string>;
  makeClient?: (apiKey: string | undefined, baseURL: string | undefined) => Falcore;
  env?: Record<string, string | undefined>;
}

export function configPath(env: Record<string, string | undefined> = process.env): string {
  return env.FALCORE_CONFIG || join(homedir(), ".config", "falcore", "config.json");
}

export function savedKey(env: Record<string, string | undefined> = process.env): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(configPath(env), "utf8")) as { api_key?: unknown };
    return typeof parsed.api_key === "string" && parsed.api_key ? parsed.api_key : undefined;
  } catch {
    return undefined;
  }
}

function nextValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined) throw new FalcoreError(`Missing value for ${flag}.`);
  return value;
}

function newSession(given?: string): string {
  return given ?? `cli-${randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

async function promptLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

export async function run(argv: string[], io?: Partial<CliIO>): Promise<number> {
  const out = io?.out ?? ((t: string) => { process.stdout.write(t); });
  const err = io?.err ?? ((t: string) => { process.stderr.write(t); });
  const ask = io?.ask ?? promptLine;
  const env = io?.env ?? process.env;
  const say = (line = "") => out(`${line}\n`);
  const sayErr = (line: string) => err(`${line}\n`);

  if (argv.length === 0) {
    err(USAGE);
    return 2;
  }

  let baseURL: string | undefined;
  let asJson = false;
  let i = 0;
  let cmd: string | undefined;

  while (i < argv.length) {
    const tok = argv[i]!;
    if (tok === "-h" || tok === "--help") {
      out(USAGE);
      return 0;
    }
    if (tok === "--version" || tok === "-V") {
      say(`falcore ${VERSION}`);
      return 0;
    }
    if (tok === "--json") {
      asJson = true;
      i += 1;
      continue;
    }
    if (tok === "--base-url") {
      try {
        baseURL = nextValue(argv, i, "--base-url");
      } catch (e) {
        sayErr(`Error: ${e instanceof Error ? e.message : String(e)}`);
        return 2;
      }
      i += 2;
      continue;
    }
    cmd = tok;
    i += 1;
    break;
  }

  if (!cmd) {
    err(USAGE);
    return 2;
  }
  const args = argv.slice(i);

  if (cmd === "help") {
    out(USAGE);
    return 0;
  }

  if (cmd === "mcp") {
    if (args[0] === "config" && args[1]) {
      const target = args[1] as McpClient;
      if (!MCP_CLIENTS.includes(target)) {
        sayErr(`Error: unknown client "${args[1]}". Use one of: ${MCP_CLIENTS.join(", ")}.`);
        return 2;
      }
      say(CatalystMCP.config(target));
      return 0;
    }
    sayErr(`Usage: falcore mcp config <${MCP_CLIENTS.join("|")}>`);
    return 2;
  }

  if (cmd === "login") {
    const key = (await ask("Falcore API key: ")).trim();
    if (!key.startsWith("fal_")) {
      sayErr("That does not look like a Falcore key (it starts with fal_live_ or fal_test_).");
      return 2;
    }
    const path = configPath(env);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ api_key: key }), "utf8");
    try {
      chmodSync(path, 0o600);
    } catch {
      // Windows ACLs handle user-local files differently.
    }
    say(`Saved ${maskKey(key)} to ${path}`);
    return 0;
  }

  const foundKey = env.FALCORE_API_KEY || savedKey(env);
  let client: Falcore;
  try {
    client = io?.makeClient
      ? io.makeClient(foundKey, baseURL)
      : new Falcore({ ...(foundKey ? { apiKey: foundKey } : {}), ...(baseURL ? { baseURL } : {}), timeout: 600_000 });
  } catch (e) {
    sayErr(`Error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }

  try {
    return await dispatch(cmd, args, client, asJson, say, sayErr, out, ask);
  } catch (e) {
    sayErr(`Error: ${e instanceof Error ? e.message : String(e)}`);
    if (e instanceof APIStatusError && e.code === "QUOTA_EXCEEDED") {
      sayErr("You are out of plumes. Check `falcore usage`.");
    }
    return 1;
  }
}

async function dispatch(
  cmd: string,
  args: string[],
  client: Falcore,
  asJson: boolean,
  say: (line?: string) => void,
  sayErr: (line: string) => void,
  out: (text: string) => void,
  ask: (prompt: string) => Promise<string>,
): Promise<number> {
  if (cmd === "usage") {
    const u = await client.usage.get();
    if (asJson) {
      say(JSON.stringify(u, null, 2));
    } else {
      say(`${u.plumes.remaining} plumes left (${u.plumes.used} used this month, ${u.requests} requests); key ${u.key.prefix ?? ""} (${u.key.mode ?? ""})`);
      if (u.plumes.exhausted) {
        say("The balance has run out: new generation requests are refused until you add plumes.");
      }
    }
    return 0;
  }

  if (cmd === "sound") {
    let prompt: string | undefined;
    let dest = "sound.wav";
    let duration: number | undefined;
    let session: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === "-o" || a === "--out") { dest = nextValue(args, i, a); i += 1; }
      else if (a === "-d" || a === "--duration") {
        const raw = nextValue(args, i, a);
        duration = Number(raw);
        if (!Number.isFinite(duration)) throw new FalcoreError(`Invalid duration: ${raw}`);
        i += 1;
      } else if (a === "--session") { session = nextValue(args, i, a); i += 1; }
      else if (a.startsWith("-")) throw new FalcoreError(`Unknown option: ${a}`);
      else prompt = a;
    }
    if (!prompt) throw new FalcoreError("Missing prompt.");
    const sid = newSession(session);
    const env = await client.wave.generate({ session_id: sid, prompt, ...(duration !== undefined ? { duration } : {}) });
    const file = env.files[0];
    if (!file) throw new FalcoreError("Response contained no files.");
    const saved = await client.files.download({ session_id: sid, file_id: file.file_id }, dest);
    say(asJson ? JSON.stringify({ file: String(saved), request_id: env.request_id }) : `Saved ${String(saved)}`);
    return 0;
  }

  if (cmd === "compose") {
    let prompt: string | undefined;
    let dest = "music.mp3";
    let duration: number | undefined;
    let effort: string | undefined;
    let session: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === "-o" || a === "--out") { dest = nextValue(args, i, a); i += 1; }
      else if (a === "-d" || a === "--duration") {
        const raw = nextValue(args, i, a);
        duration = Number(raw);
        if (!Number.isFinite(duration)) throw new FalcoreError(`Invalid duration: ${raw}`);
        i += 1;
      } else if (a === "--effort") {
        effort = nextValue(args, i, a);
        if (effort !== "low" && effort !== "mid" && effort !== "medium") {
          throw new FalcoreError(`Invalid effort "${effort}". Use low or mid.`);
        }
        i += 1;
      } else if (a === "--session") { session = nextValue(args, i, a); i += 1; }
      else if (a.startsWith("-")) throw new FalcoreError(`Unknown option: ${a}`);
      else prompt = a;
    }
    if (!prompt) throw new FalcoreError("Missing prompt.");
    const sid = newSession(session);
    const job = await client.composer.compose({
      session_id: sid,
      prompt,
      async: true,
      ...(duration !== undefined ? { duration } : {}),
      ...(effort ? { effort } : {}),
    });
    const env = await job.wait({ onProgress: (e) => sayErr(`  ${e.status}`) });
    const file = env.files[0];
    if (!file) throw new FalcoreError("Response contained no files.");
    const fmt = extname(dest).replace(/^\./, "") || undefined;
    const saved = await client.files.download({ session_id: sid, file_id: file.file_id, ...(fmt ? { format: fmt } : {}) }, dest);
    say(asJson ? JSON.stringify({ file: String(saved), request_id: env.request_id }) : `Saved ${String(saved)}`);
    return 0;
  }

  if (cmd === "chat") {
    let message: string | undefined;
    let session = "cli";
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === "--session") { session = nextValue(args, i, a); i += 1; }
      else if (a.startsWith("-")) throw new FalcoreError(`Unknown option: ${a}`);
      else message = a;
    }
    if (!message) throw new FalcoreError("Missing message.");
    const stream = await client.chat.stream({ session_id: session, message });
    for await (const frame of stream) {
      if (frame.event === "message" && typeof frame.data.text === "string") {
        out(frame.data.text);
      }
    }
    say();
    await stream.getFinal();
    return 0;
  }

  if (cmd === "score") {
    let video: string | undefined;
    let prompt = "Add sound design: ambience, foley and effects.";
    let outDir = "sounds";
    let yes = false;
    let session: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === "-p" || a === "--prompt") { prompt = nextValue(args, i, a); i += 1; }
      else if (a === "-o" || a === "--out") { outDir = nextValue(args, i, a); i += 1; }
      else if (a === "-y" || a === "--yes") { yes = true; }
      else if (a === "--session") { session = nextValue(args, i, a); i += 1; }
      else if (a.startsWith("-")) throw new FalcoreError(`Unknown option: ${a}`);
      else video = a;
    }
    if (!video) throw new FalcoreError("Missing video path.");
    const approve = yes
      ? "auto"
      : async (plan: string) => {
          say(plan.slice(0, 2000) + (plan.length > 2000 ? "\n..." : ""));
          const ans = (await ask("\nProceed with this plan? [y/N] ")).trim().toLowerCase();
          return ans === "y" || ans === "yes";
        };
    const result = await client.soundDesign.scoreVideo({
      file: video,
      prompt,
      outDir,
      approve,
      onProgress: (m) => sayErr(`  ${m}`),
      ...(session ? { session_id: session } : {}),
    });
    if (asJson) {
      say(JSON.stringify({ session_id: result.session_id, approved: result.approved, files: result.downloaded }, null, 2));
    } else if (result.approved) {
      say(`${result.downloaded.length} layers saved to ${outDir}/`);
    } else {
      say("Plan not approved; nothing was generated.");
    }
    return 0;
  }

  sayErr(`Unknown command: ${cmd}\n`);
  sayErr(USAGE);
  return 2;
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  return import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/")) || process.argv[1].endsWith("cli.js") || process.argv[1].endsWith("cli.ts");
})();

if (isEntrypoint) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
