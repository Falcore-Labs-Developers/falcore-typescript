# falcore for TypeScript and JavaScript

The official client for the Falcore API at `https://api.falcorelabs.com`: sound effects and ambience (**Wave**), music (**Composer**), and the agent that designs sound for video (**Chat**). No runtime dependencies. ESM and CommonJS, full types. Node 18 or newer, Deno, Bun, and edge runtimes (anything with `fetch`).

**Documentation:** the [`docs/`](docs/README.md) folder has the step-by-step [tutorial: build your first product](docs/first-product/README.md) (TypeScript, runnable, with an offline mock server), the [API contract](docs/api/contract-baseline.md), and [MCP setup](docs/mcp-setup.md). This README is the full reference.

```bash
npm install falcore               # add library to your project
npm install -g falcore            # install the falcore CLI globally
```

```ts
import { Catalyst } from "falcore";

const catalyst = new Catalyst("fal_live_...");        // or: export FALCORE_API_KEY=... and call new Catalyst()

const sound = await catalyst.wave.generate("rain on a tin roof", { duration: 4 });
await catalyst.download(sound);                        // saves ./<file_id>.mp3

const song = await catalyst.composer.compose("calm piano", { effort: "low" });
await catalyst.download(song.master!, "song.mp3");
```

That is the whole first run. The API address is built in. You never create or pass a session id unless you want to.

**What you get:** nothing is printed. Two files appear in the folder you ran it from: one named after the sound's file id (for example `fil_005033c8d6174369a80df306.mp3`; the id differs on every call) and `song.mp3`. Both were produced by running this exact code with each SDK against a replay of a recorded production answer, and the result was the same in all three languages.

> **Use a `fal_test_` key while you build.** Every call is free and answers with a small canned sound, so your tests are fast and cost nothing. Switch to `fal_live_` when you ship.

**Naming.** Fields the API defines keep the API's names (`session_id`, `guidance_scale`, `expires_in`, `video_id`), exactly as in the REST docs. Options that exist only in the SDK are camelCase (`toBytes`, `onProgress`, `stemFormat`, `timeoutMs`).

## Contents

1. [Concepts you need once](#1-concepts-you-need-once)
2. [Create a client](#2-create-a-client)
3. [`wave.generate`](#3-wavegenerate): sound effects
4. [`composer.compose`](#4-composercompose): music
5. [`chat.create` and `chat.stream`](#5-chatcreate-and-chatstream): the agent
   - [5b. Client tools](#5b-client-tools-and-sessions): let the agent act in your editor, per session
   - [5c. Sound design in an editor](#5c-sound-design-in-an-editor-several-calls-per-turn): several calls per turn, partial resume, redo one sound
6. [What you get back](#6-what-you-get-back)
7. [`download`, `url`, `downloadAll`](#7-download-url-and-downloadall)
8. [`upload`](#8-upload)
9. [Background jobs](#9-background-jobs)
10. [Streaming](#10-streaming)
11. [Errors](#11-errors)
12. [Validation before the request](#12-validation-before-the-request)
13. [Per-call options, retries, timeouts, idempotency](#13-per-call-options-retries-timeouts-idempotency)
14. [`Wave` and `Composer` on their own](#14-wave-and-composer-on-their-own)
15. [`CatalystMCP`](#15-catalystmcp)
16. [Everything else on the client](#16-everything-else-on-the-client)
17. [Runtimes: Node, browsers, edge](#17-runtimes-node-browsers-edge)
18. [Security](#18-security)
19. [Development](#19-development)

---

## 1. Concepts you need once

| Term | What it is | Why you care |
|---|---|---|
| **Session** | A private workspace on the server that holds everything you generate for one piece of work. | Files belong to a session, and continuing a conversation with the agent needs the same session. |
| **Default session** | `Catalyst` creates one (`sdk-<20 hex>`) when you build the client and uses it for every call that does not pass `session_id`. | You can ignore sessions entirely. Read it with `catalyst.sessionId`; switch with `catalyst.updateSessionId("customer-42")` or start a fresh one with `catalyst.newSession()`. |
| **Client tool** | A tool your editor or plugin can run for the agent, for example `place_clip`. | You describe it once with `new Tool({...})`; the agent decides when to call it. Tools belong to a session. See [5b](#5b-client-tools-and-sessions). |
| **File** | One output (`fil_...`): a sound, a master, a stem, a video. | Returned in `result.files`. Each one remembers its session, so `catalyst.download(file)` needs nothing else. |
| **Generation** | The object a generating call returns. | Wraps the server's answer and adds `.file`, `.master`, `.stems`, `.stem()`, `.trackId()`, `.download()`. |
| **PLUMES** | The unit your balance is counted in. | `result.usage.plumes` is what the call cost. A failed call costs nothing. |
| **Request** | One call, identified by `request_id` (`req_...`). | Quote it when you contact support. Background jobs are followed by it. |

A `fal_live_` key charges your balance. A `fal_test_` key never does.

## 2. Create a client

```ts
new Catalyst(apiKey?: string, options?: CatalystOptions)
new Catalyst(options?: CatalystOptions)

interface CatalystOptions {
  apiKey?: string;
  clientId?: string;
  baseURL?: string;
  timeout?: number;
  maxRetries?: number;
  defaultHeaders?: Record<string, string>;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  WebSocket?: typeof WebSocket;
}
```

| Option | Default | What it does |
|---|---|---|
| `apiKey` | `process.env.FALCORE_API_KEY` | Your key (`fal_live_...` or `fal_test_...`). Pass it as the first argument or in the options. If neither is set, `FalcoreError` is thrown at construction, before any request. |
| `clientId` | `"sdk"` | The default name of your tool set (see [5b](#5b-client-tools-and-sessions)). |
| `baseURL` | `https://api.falcorelabs.com` (or `process.env.FALCORE_BASE_URL`) | For staging or self-hosting only. A trailing `/` or `/v1` is accepted and removed, so `https://api.falcorelabs.com/v1/` works. |
| `timeout` | 30 s for reads, 10 min for generation and streams | Milliseconds, for every call. Can be overridden per call. |
| `maxRetries` | `2` | How many times a retryable failure is retried. `0` turns retries off. See [section 13](#13-per-call-options-retries-timeouts-idempotency). |
| `defaultHeaders` | none | Extra headers sent on every request. |
| `fetch` | the global `fetch` | Supply your own for a proxy agent, or a mock in tests. |
| `WebSocket` | the global `WebSocket` | A constructor for `catalyst.realtime` on runtimes without one (Node below 22). |

| Member | What it does |
|---|---|
| `catalyst.sessionId` | The default session id. Assignable: `catalyst.sessionId = "my-project"` continues earlier work. |
| `catalyst.updateSessionId(id)` | Makes `id` the default session (checked), and returns it. Use it to give each of your users or clients their own session. |
| `catalyst.clientId` | The default tool-set name (`sdk`). Assignable. |
| `catalyst.newSession()` | Starts a fresh default session and returns its id. |
| `catalyst.baseURL` | The address in use. |
| `catalyst.falcore` | The lower-level `Falcore` client (calls take `session_id` first). |
| `String(catalyst)` / `JSON.stringify(catalyst)` | Never contain the key (it shows as `fal_live_****`). |

## 3. `wave.generate`

Sound effects and ambience from a text description.

```ts
catalyst.wave.generate(prompt: string, options?: WaveOptions, request?: RequestOptions)
catalyst.wave.generate(options: WaveOptions, request?: RequestOptions)

interface WaveOptions {
  prompt?: string;            // only in the second form
  prompts?: string[];
  model?: string;             // default "wave-apex-v1"
  steps?: number;
  guidance_scale?: number;
  duration?: number;
  session_id?: string;
  // job options, all optional:
  stream?: boolean;
  async?: boolean;
  webhook_url?: string;
  webhook_secret?: string;
  metadata?: Record<string, unknown>;
}
```

Returns `Promise<Generation>`; with `{ async: true }` a `Promise<Job>`; with `{ stream: true }` a `Promise<Stream>`. TypeScript picks the right return type from the options you pass.

| Option | Type | Default | Limits | What it does |
|---|---|---|---|---|
| `prompt` | `string` | none | 1 to 8000 characters | What the sound is. Give `prompt` **or** `prompts`, not both and not neither. |
| `prompts` | `string[]` | none | 1 to 50 items, each 1 to 8000 characters | Several sounds in one call. One file is returned per prompt. |
| `model` | `string` | `"wave-apex-v1"` | `wave-apex-v1` | The Wave model. `wave-apex-1` and `wave-apex` are accepted and sent as `wave-apex-v1`. Anything else is rejected locally with the list of valid names. |
| `steps` | `number` | server default | integer, 10 to 50 | Generation steps. More steps are slower and usually cleaner. |
| `guidance_scale` | `number` | server default | 1 to 10 | How closely the sound follows the prompt. Higher is stricter. |
| `duration` | `number` | server default | above 0, at most 300 seconds | Length of each sound. |
| `session_id` | `string` | the client's default session | letters, digits, `. _ : -`; starts with a letter or digit; up to 160 characters | Which session the files belong to. |
| `stream` | `boolean` | `false` | cannot combine with `async` | Return a [`Stream`](#10-streaming) of events instead of waiting. |
| `async` | `boolean` | `false` | | Return a [`Job`](#9-background-jobs) at once; the work continues on the server. |
| `webhook_url` | `string` | none | needs `async: true`; up to 2048 characters | The server calls this URL when the job ends. |
| `webhook_secret` | `string` | none | 16 to 256 characters | Signs the webhook so you can [verify it](#9-background-jobs). |
| `metadata` | `object` | none | JSON object | Your own data, kept with the request. |
| `request` (2nd or 3rd argument) | `RequestOptions` | none | | Per-call `timeout`, `signal`, `headers`, `idempotencyKey`, `maxRetries`. See [section 13](#13-per-call-options-retries-timeouts-idempotency). |

```ts
const sound = await catalyst.wave.generate("a door slam in a stairwell", { steps: 30, guidance_scale: 5, duration: 2.5 });
sound.file;                 // the file
sound.file?.file_id;        // "fil_..."
sound.usage.plumes;         // what it cost

const many = await catalyst.wave.generate({ prompts: ["rain", "thunder", "distant traffic"], duration: 6 });
many.files.length;          // 3
```

## 4. `composer.compose`

Music from a text description. Returns a finished track (the **master**) and one **stem** per instrument.

```ts
catalyst.composer.compose(prompt: string, options?: ComposeOptions, request?: RequestOptions)
catalyst.composer.compose(options: ComposeOptions & { prompt: string }, request?: RequestOptions)

interface ComposeOptions {
  prompt?: string;            // only in the second form
  model?: string;             // default "composer-omni-2.5"
  effort?: string;
  duration?: number;
  session_id?: string;
  stream?: boolean; async?: boolean; webhook_url?: string; webhook_secret?: string; metadata?: Record<string, unknown>;
}
```

| Option | Type | Default | Limits | What it does |
|---|---|---|---|---|
| `prompt` | `string` | **required** | 1 to 8000 characters | The music you want: mood, genre, instruments, tempo. |
| `model` | `string` | `"composer-omni-2.5"` | `composer-omni-2.5`, `composer-omni-2.0`, `wave-composer-omni-v1`, `wave-composer-pulse-v1` | The Composer model. `composer-omni-2.0` is served by 2.5. The legacy and pulse models are offered for compatibility. |
| `effort` | `string` | server default (`low`) | `low`, `medium` (`mid` also accepted) | `medium` adds the symbolic note model and takes longer. Applies to `composer-omni-2.0` and `2.5`. |
| `duration` | `number` | server default | above 0, at most 300 seconds | Target length. |
| `session_id` | `string` | the client's default session | as in `wave.generate` | Which session the files belong to. |
| `stream`, `async`, `webhook_url`, `webhook_secret`, `metadata`, `request` | | | | Identical to [`wave.generate`](#3-wavegenerate). |

```ts
const song = await catalyst.composer.compose("warm lo-fi, vinyl crackle, 80 bpm", { effort: "medium", duration: 60 });

song.master;                    // the finished mp3 track
song.stems;                     // one MIDI part per instrument
song.stem("Grand Piano");       // one stem by instrument name (case does not matter)
song.data.bpm; song.data.key; song.data.genre;
```

**About output formats.** `compose` has no `format` or `file_type` option because the server decides what a composition is: an mp3 master plus MIDI stems. You choose the format when you *download*: `catalyst.download(song.master, undefined, { format: "wav" })` (or `flac`, `ogg`). Stems download as `mid` by default, or can be rendered as audio.

## 5. `chat.create` and `chat.stream`

The agent. Describe what you want in words. With a `video_id` it designs sound for that video: it writes a plan, you approve or edit it, then it generates.

```ts
catalyst.chat.create(message?: string, options?: ChatOptions, request?: RequestOptions)
catalyst.chat.stream(message?: string, options?: Omit<ChatOptions, "stream" | "async">, request?: RequestOptions): Promise<Stream>

interface ChatOptions {
  video_id?: string;
  session_id?: string;
  plan_markdown?: string;
  client_id?: string;
  client_tool_result?: { tool_call_id: string | null | undefined; result: { success: boolean; data?: object | null; error?: string | null } };
  client_tool_results?: Array<{ tool_call_id: string; result: { success: boolean; data?: object | null; error?: string | null } }>;
  editor_context?: EditorContext;
  stream?: boolean; async?: boolean; webhook_url?: string; webhook_secret?: string; metadata?: Record<string, unknown>;
}
```

| Option | What it does |
|---|---|
| `message` | What you say to the agent (up to 8000 characters). |
| `video_id` | A video from [`upload`](#8-upload). Without one the agent works from text alone. |
| `session_id` | The conversation. Reuse it to continue; the default session is used otherwise. |
| `plan_markdown` | Your edited version of the plan the agent proposed. Send it with the approving message to change the plan. |
| `client_id` | Identifies your editor or app when you registered [client tools](#16-everything-else-on-the-client). |
| `client_tool_result` | The result of the ONE tool call the agent asked your app to run. |
| `client_tool_results` | The results of a turn with several calls ([5c](#5c-sound-design-in-an-editor-several-calls-per-turn)): one `{ tool_call_id, result }` each, in one request or across several (1 to 64). Not together with `client_tool_result`. |
| `editor_context` | The editor state the agent may use: `playhead`, `marked_area`, `clips`, and geometry (`timebase`, `sample_rate`, `video_clip`). A malformed geometry field is dropped before sending, as the server would. |
| `stream`, `async`, `webhook_url`, `webhook_secret`, `metadata`, `request` | As in [`wave.generate`](#3-wavegenerate). `chat.stream(...)` is `create(..., { stream: true })`. |

`result.status` is `"needs_input"` when the agent is waiting for you (a plan to approve, a video to upload). `result.reply` is its text and `result.planMarkdown` is the plan.

```ts
const stream = await catalyst.chat.stream("Make this scene feel tense", { video_id });
for await (const text of stream.text()) process.stdout.write(text);
const final = await stream.getFinal();
```

## 5b. Client tools and sessions

Let the agent act inside **your** editor or plugin (Premiere, Resolve, a DAW, your own app): you describe the tools your app can run, the agent decides when to use one, you run it and answer. Tools belong to a **session**, so each of your users or clients can have their own.

### Describe a tool

```ts
import { Tool } from "falcore";

const placeClip = new Tool({
  name: "place_clip",
  description: "Place an audio file on the timeline",     // write this for the agent: it decides from it
  params: [
    { name: "file_id", type: "string", description: "The file to place", required: true },
    { name: "start", type: "number", description: "Start time in seconds", required: true },
    { name: "track", type: "integer", description: "Track number (default 1)" },
  ],
});
console.log(JSON.stringify(placeClip.toDefinition()));   // exactly the JSON that will be sent
```

```text
{"name":"place_clip","description":"Place an audio file on the timeline","input_schema":{"type":"object","properties":{"file_id":{"type":"string","description":"The file to place"},"start":{"type":"number","description":"Start time in seconds"},"track":{"type":"integer","description":"Track number (default 1)"}},"required":["file_id","start"]}}
```

| `new Tool({...})` option | Meaning |
|---|---|
| `name` | What the agent calls it. Non-empty; unique in one registration. |
| `description` | When to use it. The only thing the agent knows about the tool. |
| `params` | An array of `ParamSpec`, or a record `{ at: "number", label: { type: "string", required: true } }`. No params means no arguments. |
| `inputSchema` | A ready-made JSON Schema instead of `params`. Not both. |

| `ParamSpec` field | Meaning |
|---|---|
| `name`, `type` | `type` is `string` (default), `number`, `integer`, `boolean`, `array`, `object`. |
| `description` | What the argument is. |
| `required` | The agent must always give it. Default `false`. |
| `enum` | Restrict the value to a list. |
| `items` | The element type of an `array`. |
| `default` | Documentation for the agent; the API does not fill it in. |

Mistakes (empty name, unknown type, repeated names, `items` on a non-array, both `params` and `inputSchema`) throw `InvalidRequestError` before anything is sent. Plain objects `{ name, description, input_schema }` are accepted everywhere a `Tool` is.

### Register, list, delete

```ts
const catalyst = new Catalyst();                          // a session already exists: catalyst.sessionId

const result = await catalyst.tools.register([placeClip]);     // for the current session
console.log(result.accepted, result.client_id);                // [ 'place_clip' ] sdk:sdk-11c4e69554c54e2cb644

for (const tool of await catalyst.tools.list()) console.log(tool.name, "-", tool.description);
                                                               // place_clip - Place an audio file on the timeline
await catalyst.tools.list({ all: true });                      // every tool the account has registered
await catalyst.tools.delete("place_clip");                     // remove by name
await catalyst.tools.register([placeClip], { mode: "replace" });   // make these the whole set
```

| Call | Returns |
|---|---|
| `tools.register(tools, { client_id?, session_id?, mode?, strict? }, request?)` | `ToolRegistration`: `accepted` (names), `rejected` (`{ name, reason }`), `client_id` (what was sent), `ok`. `mode`: `upsert` (default) adds or updates, `replace` makes these the whole set, `delete` removes the named ones. |
| `tools.list({ client_id?, session_id?, all? }, request?)` | `RegisteredTool[]`: `client_id`, `name`, `description`, `input_schema`, `updated_at`. |
| `tools.delete(names, { client_id?, session_id? }, request?)` | `ToolRegistration` for the removed names. |
| `tools.scopeId({ client_id?, session_id? })` | The `<client>:<session>` identifier that is sent. |

With `strict: true` (default) a tool the API refuses throws `InvalidRequestError` (code `TOOL_REJECTED`) naming each tool and the reason; with `strict: false` read `result.rejected`. A refused tool is not stored. Listing is free. It needs a gateway that keeps a copy of registrations; on one that does not, `list()` throws `FalcoreError("This server cannot list registered tools ...")`. Tools registered through the MCP `register_editor_tools` tool or a WebSocket message do not appear in `list()`.

### One session per user or per client

`catalyst.updateSessionId(id)` makes `id` the session every later call uses (it checks the id and returns it). A session is just an id you choose: letters, digits, `.`, `_`, `:`, `-`, up to 160 characters, starting with a letter or digit.

```ts
catalyst.updateSessionId("customer-42");
await catalyst.tools.register([placeClip, addMarker]);
catalyst.updateSessionId("customer-43");                  // another customer: nothing registered yet
console.log((await catalyst.tools.list()).map((t) => t.name));   // []
```

Tools belong to the session they were registered in, so register again after switching if the new session should have them. One client serving many users at once should not share a switching `Catalyst`; pass `session_id` on each call instead (`catalyst.tools.register([t], { session_id: "customer-42" })`, `catalyst.chat.create("...", { session_id: "customer-42", tools: true })`).

**What is sent.** The API stores tools per account and one `client_id`. To keep sessions apart the SDK sends `<client_id>:<session_id>` (default client `sdk`, so `sdk:customer-42`). Registering, listing, deleting and chatting all build it the same way; you will see it in `tools.list()` results. If you call the HTTP API yourself, use the same form. Named tool sets inside one session: `{ client_id: "premiere" }` on the calls, or `new Catalyst(key, { clientId: "premiere" })` / `catalyst.clientId = "premiere"` for the default name. The whole identifier must fit in 160 characters.

### Let the agent use them

```ts
await catalyst.chat.create("Put a whoosh at 2.5 seconds", { tools: true });   // this session's tools, default name
await catalyst.chat.create("...", { client_id: "premiere" });                  // a named tool set
```

Without `tools: true` or `client_id`, no tools are offered. When the agent wants a tool it sends a `tool_call` event; you answer with `client_tool_result` on the next turn. **`catalyst.toolRunner()` does that loop for you:**

```ts
import { Catalyst } from "falcore";

const catalyst = new Catalyst();
const runner = catalyst.toolRunner("sdk", { editorContext: () => ({ playhead: 12 }) });
runner.tool(
  "place_clip",
  { description: "Place an audio file on the timeline", input_schema: placeClip.toDefinition().input_schema },
  (call) => ({ track: 2, offset: call.arguments.start }),                        // runs in YOUR app
);
const answer = await runner.run({ message: "Put a whoosh at 2.5 seconds" });    // the client's own session
console.log(answer.data.reply);
```

Output of `examples/client-tools.mjs` against the local mock server (`docs/first-product/mock_server.py`; a real agent chooses its own words):

```text
session: sdk-11c4e69554c54e2cb644
registered: [ 'place_clip' ] as sdk:sdk-11c4e69554c54e2cb644
listed: place_clip - Place an audio file on the timeline
agent asked for: place_clip { file_id: 'fil_demo', start: 2.5 }
agent says: Done, it is on the timeline.
tools in customer-42: 0
```

The runner registers your tools for the run's session (once per session, `mode: "replace"`), chats with them on, calls your function for every `tool_call`, sends back what it returns (`success: true`, `data`), reports a thrown error or an unknown tool as `success: false` with the message (the agent decides what next), and stops at `done` (or with an error after `maxTurns`, default 25). Return an object; anything else is wrapped as `{ value }`. `editorContext` is a function whose result is sent with every turn (playhead, selection). Give `uploadVideo: () => "scene.mp4"` to `run()` for when the agent needs a video. Pass `session_id` to `run()` to run in another session.

## 5c. Sound design in an editor: several calls per turn

For sound design Catalyst asks your editor to do several things in one turn: place the sounds, set a level, mark the cues. A client that registers `capabilities: { multi_call: true, max_calls: 16 }` gets one `tool_call` event per call, all with the same `batch_id`, a 1-based `sequence`, the `total`, and `depends_on` (the `sequence` of a call that must succeed first, or `null`). Multi-call takes effect only where the server has `CLIENT_TOOL_MULTI_CALL` on; elsewhere you still get one call per turn and nothing here breaks.

The 11 tools of the **editor protocol v1** ship with the SDK:

```ts
import { Catalyst, EDITOR_TOOLS, EDITOR_CAPABILITIES } from "falcore";   // EDITOR_CAPABILITIES = { multi_call: true, max_calls: 16 }
await catalyst.tools.register(EDITOR_TOOLS, { capabilities: EDITOR_CAPABILITIES, client_id: "my-editor" });
```

`editor_get_state`, `editor_place_sounds`, `editor_set_gain`, `editor_set_fades`, `editor_crossfade`, `editor_duck`, `editor_mark_cues`, `editor_remove_sounds`, `editor_mute_sounds`, `editor_undo`, `editor_set_playhead`. You may register your own extra editing tools next to them (name them after editing; the server refuses names that suggest generation or analysis).

**The runner does the loop.** Give it a handler per tool:

```ts
const runner = catalyst.toolRunner("my-editor", { editorContext: () => myEditor.context(), capabilities: EDITOR_CAPABILITIES })
  .tools(EDITOR_TOOLS, { editor_place_sounds: async (call, ctx) => { /* ... */ return toolResult.ok({ placed: [...], failed: [] }); }, /* ... */ });
await runner.run({ message: "Add sound design", uploadVideo: () => "scene.mp4" });
```

| What the runner does | How |
|---|---|
| Runs the calls of a turn in `sequence` order | Even if the events arrive in another order. Repeats are dropped. |
| Skips dependents of a failed call | A call whose `depends_on` call failed is not run; it is answered `{ success: false, error: "skipped: dependency failed" }` (`SKIPPED_DEPENDENCY`). A skipped call counts as failed for the calls that depend on it. |
| Answers every id exactly once | One call: `client_tool_result`. Several: one `client_tool_results` array. `success` is always a real boolean. |
| Answers in pieces | `resultsPerRequest: 1` sends each answer in its own request; the agent waits (`needs_input`) until the last id is answered. |
| Downloads the call's files | `ctx.download(file)` / `ctx.fileUrl(file)`: `POST /v1/download` and then the short-lived link. `call.files` carries ids only, no URL. |
| Reports failure in the contract's shape | A handler returns data (`success: true`), `toolResult.fail("why", data?)`, or throws. A partly done call is `toolResult.ok({ placed, failed })`: `success` is true when at least one sound was placed. |
| Survives a dropped stream | It picks the stream up again where it stopped (`requests.events` with the last event id), up to `maxStreamResumes` (2) times, and never runs a call twice. |
| Bounds slow work | `handlerTimeoutMs` turns a hung handler into `success: false`; `maxTurns` stops a loop. Pass `request: { signal, timeout }` to `run()` for the chat requests. |
| Tells you what happened | `onToolResult(outcome)` per call and `runner.log`. |

**Place sounds with the trim applied.** The file you download is the whole generated sound; the timeline plays a part of it. `trim_start_seconds` is how far into the file the clip starts. Placing the file at `start_seconds` without it makes the sound begin too early.

```ts
import { applyTrim, trimmedClips } from "falcore";

const clips = await catalyst.sessions.clips(catalyst.sessionId);     // timeline with the trims applied
// { track_id, file_id, timeline_start_seconds, timeline_end_seconds, source_in_seconds, source_out_seconds, visible_seconds, ... }
const one = applyTrim(timeline.tracks[0]);                            // or one track at a time
```

For `editor_place_sounds` the `items` already carry `start_seconds`, `trim_start_seconds` and `visible_seconds`; use them as given.

**Media time and sequence time.** Catalyst speaks seconds of the video it analysed. Send the geometry in `editor_context` so the host can map: `timebase { fps_num, fps_den, drop_frame }`, `sample_rate`, `sequence_start_timecode`, `video_clip { clip_id, sequence_start_seconds, source_in_seconds, speed, reverse }`. `geometryOf(ctx)`, `mediaToSequence(g, t)`, `sequenceToMedia(g, t)` and `snapToFrame(t, timebase)` do the arithmetic; `cleanEditorContext(ctx, { strict })` checks it the way the server does.

**Redo one sound, change nothing else.** `catalyst.regenerate(trackId, { chunk_id?, prompt?, mode? })` redoes only that track (`POST /v1/assets/regenerate`); the answer's `files` hold the new sound and the track id stays the same. Then swap only that clip: `replacementItems(await catalyst.sessions.clips(session), trackId, newFileId)` gives the `editor_place_sounds` items at the old position and trims. For a follow-up in words ("the door slam sounds thin, redo only that") send it with `runner.run({ message })`: the agent redoes that layer and asks your editor to swap it. Take `trackId` and `chunk_id` from the timeline (`catalyst.sessions.timeline`), because a `trk_` id repeats across chunks.

A complete, runnable editor lives in [`examples/sound-design-editor.ts`](examples/sound-design-editor.ts): an in-memory timeline with the 11 protocol tools plus `list_tracks`, `add_track`, `rename_track`, `trim_clip`, `split_clip` and `export_stems` (sound design only, no video editing). The tests in `tests/sound-design-flow.test.ts` drive it against a scripted fake Catalyst (local HTTP and SSE, no network): a multi-call turn, a failed dependency, a partial resume, a dropped stream and a "redo only the bad stem" follow-up.

## 6. What you get back

### `Generation`

`wave.generate`, `composer.compose` and `chat.create` return a `Generation`: the server's answer plus shortcuts.

| Member | Type | Meaning |
|---|---|---|
| `.success` | `boolean` | `true` unless the call failed (failures throw instead). |
| `.request_id` | `string` | `req_...`. Quote it to support. |
| `.session_id` | `string \| null` | The session the files are in. |
| `.status` | `string` | `completed`, `needs_input`, `queued`, `running`, `failed`, `cancelled`. |
| `.data` | `object` | Route-specific result. For music: `genre`, `mood`, `bpm`, `key`, `effort`, `message`. For sounds: `count`, `requested`, `failed`. |
| `.files` | `FalcoreFile[]` | Every file produced. |
| `.usage` | `{ plumes, pricing_version? }` | What the call cost. |
| `.file` | `FalcoreFile \| undefined` | The main file: the master of a composition, otherwise the first file. |
| `.master` | `FalcoreFile \| undefined` | The finished track (role `master`); for a single sound, that sound. |
| `.stems` | `FalcoreFile[]` | Files whose kind is `stem`. |
| `.stem(role)` | `FalcoreFile` | One stem by instrument name. Throws `RangeError` listing the available names. |
| `.trackId(trackId)` | `Promise<FalcoreFile>` | The file behind a timeline track id (`trk_...`). Makes one free call to read the session timeline. Throws `RangeError` if the track is not in the session. |
| `.download(dest?, options?)` | `Promise<string \| Uint8Array>` | `catalyst.download(this.file, dest, options)`. |
| `.needsInput`, `.reply`, `.planMarkdown` | | Chat helpers. |

Fields the SDK does not know yet are kept, so a newer API never breaks an older SDK.

### `FalcoreFile`

| Field | Meaning |
|---|---|
| `file_id` | `fil_...` |
| `kind` | `audio`, `stem` or `video` |
| `role` | `master`, `sound`, or an instrument name for a stem |
| `format` | The stored format (`mp3`, `wav`, `mid`, `mp4`) |
| `duration`, `size_bytes` | When the server knows them |
| `plumes` | What this file cost |
| `expires_at` | When the stored file is removed |
| `session_id` | Filled in by the SDK |

## 7. `download`, `url` and `downloadAll`

### `download`

```ts
catalyst.download(target: Target, dest?: string, options?: DownloadOptions): Promise<string>
catalyst.download(target: Target, dest: string | undefined, options: DownloadOptions & { toBytes: true }): Promise<Uint8Array>

type Target = FalcoreFile | Generation | string | { file_id: string; session_id?: string | null };

interface DownloadOptions {
  format?: string;
  session_id?: string;
  toBytes?: boolean;
  overwrite?: boolean;
  expires_in?: number;
  expiry_date?: string;
  disposition?: string;
  onProgress?: (done: number, total: number) => void;
  timeout?: number;
  signal?: AbortSignal;
}
```

| Argument / option | Default | What it does |
|---|---|---|
| `target` | **required** | What to download: a `FalcoreFile`, a `Generation` (its main file), a file id string, or `{ file_id, session_id }`. |
| `dest` | current folder | Where to write. A **file path** is used exactly. A **folder** keeps the name `<file_id>.<format>`. Nothing means `./<file_id>.<format>`. The parent folder must exist. The data is written to `<name>.part` and renamed when complete, so an interrupted download never leaves a half-written file under the real name. |
| `format` | `"mp3"` | `mp3`, `wav`, `flac`, `ogg`, `mid` or `midi` (stems), `mp4` (video). A leading dot and capitals are tolerated (`.MP3`). A video downloads in its own format unless you ask. Anything else is rejected before any request. |
| `session_id` | the file's own session | Which session holds the file. **Required** when `target` is a plain file id the SDK has not returned. |
| `toBytes` | `false` (`true` outside Node) | Return a `Uint8Array` instead of writing a file. `dest` is ignored. |
| `overwrite` | `true` | `false` throws an error with `code: "EEXIST"` if `dest` already exists, and leaves it untouched. |
| `expires_in` | server default (30 days) | How long the signed link lives, in seconds: above 0, at most one year. |
| `expiry_date` | none | The link expires at this moment instead: ISO 8601 (`2026-12-31T00:00:00Z`) or epoch seconds. |
| `disposition` | `"attachment"` | `attachment` or `inline`. Matters only if the link is opened in a browser. |
| `onProgress` | none | `(doneBytes, totalBytes)`; `total` is 0 when the server does not say. |
| `timeout` | 10 minutes | Milliseconds. |
| `signal` | none | An `AbortSignal` to cancel. |

**Which session is used.** The API finds a file by its session, so a download always needs one. The SDK fills it in whenever it can be sure: a `FalcoreFile` (or `Generation`) returned by this SDK carries its session, including files from a finished background job, and a file id this client has returned is remembered. For any other file id (from another program, an older run, a database) **`session_id` is required**. The SDK never guesses: without it, `download` and `url` reject with `InvalidRequestError` (field `session_id`) before any request is sent.

```ts
await catalyst.download(song.master!);                                         // ./fil_....mp3
await catalyst.download(song.master!, "out/song.wav", { format: "wav" });       // exact path
await catalyst.download(song.stem("Grand Piano"), "stems/", { format: "mid" });
const bytes = await catalyst.download(sound, undefined, { toBytes: true });    // Uint8Array, nothing on disk
await catalyst.download({ file_id: "fil_...", session_id: "my-project" }, "a.mp3", { overwrite: false });
await catalyst.download(sound, undefined, { onProgress: (done, total) => console.log(done, "/", total) });
```

### `url`

The same `target` and link options, but it returns a `DownloadLink` (`{ url, expires_at, file_id }`) and downloads nothing. **The link needs no key, so anyone who has it can fetch the file until it expires.** Treat it like a password.

```ts
catalyst.url(target: Target, options?: { format?, session_id?, expires_in?, expiry_date?, disposition? }, request?: RequestOptions): Promise<DownloadLink>
```

### `downloadAll`

```ts
catalyst.downloadAll(generation: Generation, dest = ".", options?: DownloadAllOptions): Promise<Record<string, string>>

interface DownloadAllOptions {
  stems?: boolean; format?: string; stemFormat?: string; overwrite?: boolean;
  session_id?: string; expires_in?: number; expiry_date?: string; disposition?: string;
  onProgress?: (done: number, total: number) => void; timeout?: number; signal?: AbortSignal;
}
```

| Argument / option | Default | What it does |
|---|---|---|
| `generation` | **required** | The result of `wave.generate`, `composer.compose` or `chat.create`. |
| `dest` | `"."` | Folder to fill. Created if missing. |
| `stems` | `true` | `false` downloads only the main file. |
| `format` | `mp3` | Format of the main file. |
| `stemFormat` | `mid` | Format of each stem. Use `mp3` or `wav` for rendered audio. |
| `overwrite`, `session_id`, `expires_in`, `expiry_date`, `disposition`, `onProgress`, `timeout`, `signal` | | As in `download`. |

Returns `{ master: "path", "Grand Piano": "path", ... }`. Node only (it writes files).

## 8. `upload`

Upload a video so the agent can score it.

```ts
catalyst.upload(file: string | Blob | Uint8Array | ArrayBuffer, options?: UploadOptions, request?: RequestOptions): Promise<Envelope>

interface UploadOptions {
  session_id?: string; filename?: string; content_type?: string; auto_delete_days?: number;
  multipart?: boolean; concurrency?: number; onProgress?: (done: number, total: number) => void;
}
```

| Argument / option | Default | What it does |
|---|---|---|
| `file` | **required** | A file path (Node only), a `Blob` or `File`, or the bytes. |
| `session_id` | default session | The session the video joins. |
| `filename` | the path's name, or `video.mp4` | Name stored with the video. |
| `content_type` | `video/mp4` | MP4 is what the API accepts. |
| `auto_delete_days` | server default | Delete the video after this many days. |
| `multipart` | automatic | `undefined` chooses by size; `true` or `false` forces one way. |
| `concurrency` | `3` | How many 16 MiB parts go up at once (multipart only). |
| `onProgress` | none | `(doneBytes, totalBytes)`. |

A file up to about 90 MB goes in one request. A bigger one goes up in resumable 16 MiB parts, each verified by SHA-256; if it is interrupted, `catalyst.uploads.resume({ upload_id, file })` sends only what is missing. The answer holds `data.video_id`, which you pass to `chat.create(message, { video_id })`.

```ts
const up = await catalyst.upload("clip.mp4", { onProgress: (d, t) => console.log(`${d}/${t}`) });
const reply = await catalyst.chat.create("Add ambient city night sound", { video_id: String(up.data.video_id) });
```

## 9. Background jobs

Add `{ async: true }` to `wave.generate`, `composer.compose` or `chat.create`. The call returns a `Job` immediately and the work continues on the server.

```ts
const job = await catalyst.composer.compose("epic orchestral build", { duration: 120, async: true });

job.requestId;                                   // "req_..."
job.status;                                      // latest known status
const env = await job.wait({ timeoutMs: 600_000 });   // long-polls; returns the finished envelope
await job.get({ wait: 10 });                     // one poll; wait = N long-polls up to N seconds
await job.cancel();
for await (const frame of job.events()) console.log(frame.event);   // resumes after a dropped connection
```

| `Job` member | What it does |
|---|---|
| `wait({ timeoutMs = 900000, onProgress?, signal? })` | Waits for `completed` or `needs_input`. A `failed` request throws its own error (`QuotaExceededError`, `JobFailedError`, ...), a `cancelled` one throws `JobCancelledError`, and running out of `timeoutMs` throws `JobTimeoutError` (the job keeps running). `onProgress(envelope)` is called after each poll. |
| `get({ wait?, signal? })` | Fetch the current state. |
| `cancel()` | Ask the server to stop. |
| `events({ after? })` | Iterate events, resuming after a drop. |

`env.files` holds the results. Each file carries its session, so `catalyst.download(env.files[0]!)` works as is.

**Webhook instead of waiting.** Pass `webhook_url` and a `webhook_secret` (16 to 256 characters). The server POSTs the result when done. Check every delivery before trusting it:

```ts
import { verifyWebhook, WebhookVerificationError } from "falcore";

// verifyWebhook(payload: string | Uint8Array, signature: string, secret: string, opts?: { toleranceSeconds?: number; now?: number }): Promise<object>
try {
  const event = await verifyWebhook(rawBody, headers["falcore-signature"], secret);
} catch (e) {
  if (e instanceof WebhookVerificationError) { /* answer 400 and ignore the delivery */ }
}
```

`payload` must be the raw body, not re-serialised JSON. `toleranceSeconds` is how old a delivery may be (default 300).

## 10. Streaming

`{ stream: true }` returns a `Stream` of typed frames.

```ts
const stream = await catalyst.wave.generate("rain", { stream: true });
for await (const frame of stream) console.log(frame.event, frame.data);
const final = await stream.getFinal();      // the same envelope a normal call returns
```

Frame events: `started`, `progress`, `narration`, `message`, `plan`, `sound`, `file`, `tool_call`, `needs_video`, `usage`, `done`, `error`, `cancelled`. `stream.text()` yields just the message text. Break out of the loop (or call `stream.abort()`) to stop. A stream is never silently repeated: if the connection drops, resume with `catalyst.requests.events(requestId, { after: lastEventId })`.

## 11. Errors

Everything the SDK throws on purpose derives from `FalcoreError`.

```
FalcoreError
├── APIConnectionError          could not reach the server
│   └── APITimeoutError         no answer in time
├── APIUserAbortError           you aborted with a signal
├── APIStatusError              the server answered with an error
│   ├── InvalidRequestError     400/422 (also thrown locally, see section 12)
│   ├── AuthenticationError     401  UNAUTHORIZED, KEY_EXPIRED
│   ├── QuotaExceededError      402  QUOTA_EXCEEDED   (never retried)
│   ├── PermissionDeniedError   403
│   ├── NotFoundError           404
│   ├── ConflictError           409
│   ├── PayloadTooLargeError    413
│   ├── RateLimitError          429  RATE_LIMITED, CONCURRENCY_LIMIT
│   └── InternalServerError     5xx
│       └── UpstreamError       a service behind the API failed
├── JobFailedError, JobCancelledError, JobTimeoutError
└── WebhookVerificationError
```

`APIStatusError` fields: `status`, `code`, `message`, `retryable`, `requestId`, `details`, `headers`, `body`. `RateLimitError` adds `retryAfter` (seconds). **Branch on `code`, never on `message`.**

```ts
import { AuthenticationError, QuotaExceededError, RateLimitError, InvalidRequestError, APIConnectionError, APIStatusError } from "falcore";

try {
  const song = await catalyst.composer.compose("calm piano");
} catch (e) {
  if (e instanceof InvalidRequestError) console.log("fix the request:", e.details);   // also thrown locally, before sending
  else if (e instanceof AuthenticationError) console.log("check your key:", e.code);  // UNAUTHORIZED or KEY_EXPIRED
  else if (e instanceof QuotaExceededError) console.log("out of plumes:", e.details);
  else if (e instanceof RateLimitError) console.log("slow down for", e.retryAfter, "seconds");
  else if (e instanceof APIConnectionError) console.log("network problem; safe to retry");
  else if (e instanceof APIStatusError) console.log(e.status, e.code, e.requestId);
  else throw e;
}
```

File problems from `download` are ordinary Node errors with a `code` (`EEXIST` with `overwrite: false`, `ENOENT` for a missing parent folder, `EACCES`). `RangeError` comes from `.stem()` and `.trackId()` when the name is not there. A key never appears in an error message or `toString()`.

## 12. Validation before the request

The SDK checks the live API's own limits first, so a typo is a clear local `InvalidRequestError` (status 422, code `INVALID_REQUEST`) with `details: [{ field, message, client_side: true }]`. **No request is sent and nothing is charged.**

| Field | Rule |
|---|---|
| `prompt` | 1 to 8000 characters, not blank; required for `compose` |
| `prompts` | 1 to 50 items; not together with `prompt` |
| `model` | one of the lists in sections 3 and 4 (aliases mapped) |
| `effort` | `low` or `medium` (`mid` mapped) |
| `steps` | integer, 10 to 50 |
| `guidance_scale` | number, 1 to 10 |
| `duration` | above 0, at most 300 |
| `session_id`, `file_id`, `video_id` | `^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$` |
| `format` | `mp3 wav flac ogg mid midi mp4` |
| `expires_in` | integer, above 0, at most 365 days |
| `disposition` | `attachment` or `inline` |

The same checks are exported as `validate` (`import { validate } from "falcore"`) if you want to run them on your own input. If the server one day allows more than the SDK does, the server is still the judge: the SDK only stops requests it knows would be refused.

## 13. Per-call options, retries, timeouts, idempotency

The last argument of every method is `RequestOptions`:

| Option | What it does |
|---|---|
| `timeout` | Milliseconds for this call. |
| `signal` | An `AbortSignal`; aborting throws `APIUserAbortError` and is never retried. |
| `headers` | Extra headers for this call only. |
| `idempotencyKey` | Your own idempotency key (generated if you leave it out). |
| `maxRetries` | Overrides the client's `maxRetries` for this call. |

- **What is retried:** connection errors, `408`, `409` when the server says it is retryable, `429` (the `Retry-After` header is honoured) and `5xx`. Waits start at 0.5 s and double up to 8 s, with jitter, up to `maxRetries` (default 2). A `Retry-After` longer than 120 s is not waited for: the error is thrown.
- **Never retried:** `QuotaExceededError` and every other `4xx`.
- **Idempotency:** every generating POST carries an `Idempotency-Key` that is reused across the SDK's own retries, so a retry never creates a second job or a second charge. Reusing a key with a *different* request throws `ConflictError`.
- **Timeouts:** 30 s for reads, 10 minutes for generation and streams.
- **Raw response:** `const { data, response, requestId } = await client.call(...).withResponse()` on any `APIPromise` (headers, status, `x-request-id`).

## 14. `Wave` and `Composer` on their own

If you only need one product:

```ts
import { Wave, Composer } from "falcore";

const wave = new Wave("fal_live_...");
const sound = await wave.generate("rain on a tin roof", { duration: 4 });   // same options as catalyst.wave.generate
await wave.download(sound);                                                 // same arguments as catalyst.download
await wave.upload("clip.mp4");                                              // same arguments as catalyst.upload

const composer = new Composer("fal_live_...");
const song = await composer.compose("calm piano", { effort: "low" });       // same options as catalyst.composer.compose
await composer.download(song.master!);
```

Both take the same constructor arguments as `Catalyst`, and each keeps its own session (`.sessionId`).

## 15. `CatalystMCP`

The Falcore MCP server lets AI tools (Claude, Cursor, VS Code, Windsurf) call Falcore directly. `CatalystMCP` is deliberately not called `mcp`, so it never collides with an MCP library you already import.

```ts
import { CatalystMCP } from "falcore";

const mcp = new CatalystMCP({ apiKey: "fal_live_...", url: "https://api.falcorelabs.com/mcp", timeoutMs: 60_000 });

console.log(CatalystMCP.config("claude-code"));   // claude-code | claude-desktop | cursor | vscode | windsurf | stdio
await mcp.tools();                                // [{ name: "get_usage", description, inputSchema }, ...]
await mcp.call("get_usage", {});                  // run one tool: { content: [...], isError }
```

| Member | What it does |
|---|---|
| `new CatalystMCP(apiKey?, options?)` or `new CatalystMCP(options)` | Options: `apiKey` (default `FALCORE_API_KEY`), `url`, `timeoutMs` (default 60000), `fetch`. |
| `CatalystMCP.config(client)` | Static. Setup text for an AI tool. It refers to `$FALCORE_API_KEY` and never contains your key. An unknown client throws `InvalidRequestError`. |
| `.tools()` | The server's tool list. |
| `.call(name, args?)` | Run a tool. Failures throw `FalcoreError`. |
| `.url` | The endpoint. |

Fourteen tools exist: `chat`, `generate_sound`, `compose_music`, `upload_video`, `score_video`, `approve_plan`, `edit_plan`, `get_session`, `get_file_url`, `regenerate_layer`, `register_editor_tools`, `get_request`, `cancel_request`, `get_usage`. For an editor that cannot speak HTTP MCP, run the bridge: `FALCORE_API_KEY=... npx -y @falcore/mcp`.

## 16. Everything else on the client

All of these are on `Catalyst` as well as `Falcore`.

| Call | Purpose |
|---|---|
| `catalyst.usage.get()` | Balance (`plumes.remaining`), this month's use, limits and prices. Free, and works at a zero balance. |
| `catalyst.sessions.fetch(session_id, { file_id?, video_id? })` | A session's timeline, files and videos. |
| `catalyst.sessions.timeline(session_id)` | The sounds on the timeline with stable `trk_` and `chk_` ids. |
| `catalyst.assets.regenerate({ session_id, track_id, chunk_id?, mode?, prompt?, client_id?, async?, webhook_url?, webhook_secret? })` | Redo one sound. `mode` is `improve_prompt`, `vary_params` or `custom_prompt`. |
| `catalyst.tools.register(tools, { client_id, session_id, mode, strict })` | Tell the agent which editor tools you can run, for a session. Also `tools.list()`, `tools.delete()`, `tools.scopeId()`. The old `register(clientId, tools, mode)` form still works. Use `catalyst.toolRunner(id)` to answer the agent's calls. See [5b](#5b-client-tools-and-sessions). |
| `catalyst.requests.get / list / iter / cancel / events` | Follow any request. `list` and `iter` filter by `session_id`, `status`, `limit` (and `cursor` for `list`). |
| `catalyst.tokens.create({ ttl_seconds = 300, scopes?, origin? })` | A 30 to 600 second token for a browser. Create it on your server; never ship your key to a page. |
| `catalyst.webhooks.set(url) / get() / delete() / verify(...)` | The account-wide webhook. `set` returns the signing secret once; store it. |
| `catalyst.realtime.connect(session_id)` | WebSocket chat (global `WebSocket` on Node 22+, or pass `{ WebSocket }`). |
| `catalyst.soundDesign.scoreVideo({ file, prompt?, session_id?, approve?, edit?, outDir?, timeoutMs?, onProgress? })` | Upload, plan, approve, generate and download, in one call. `approve` is `"auto"`, `"never"`, or a function that gets the plan and returns `true`, `false` or an edited plan. |
| `catalyst.uploads.create / get / resume / complete / abort` | The lower-level upload calls (these take `session_id` inside the params). |
| `catalyst.files.url / download / downloadURL` | The lower-level download calls (these take `session_id` and `file_id` inside the params). |

The older `Falcore` client, where every call takes `session_id`, keeps working exactly as before and is the default export.

## 17. Runtimes: Node, browsers, edge

- **Node 18+:** everything works. Paths for `download`, `downloadAll` and `upload` use `node:fs`.
- **Deno, Bun:** work with the global `fetch`. Node-only file helpers behave as on Node where the runtime provides `node:fs`.
- **Browsers and edge workers:** `download` returns bytes (`toBytes` is on automatically); `upload` takes a `Blob` or `File`; `downloadAll` is not available. **Never put a `fal_live_` key in a page:** mint a short-lived token on your server with `catalyst.tokens.create()` and give the page that. A live key in a browser logs a warning.

## 18. Security

- Your key is never logged and never appears in an error, `toString()` or `JSON.stringify`.
- Signed download links need no key: do not paste them in public places.
- Verify every webhook with `verifyWebhook` before acting on it.

Report a vulnerability as described in [`SECURITY.md`](SECURITY.md).

## 19. Development

```bash
npm install && npm run check            # typecheck, lint, tests with coverage, build
FALCORE_LIVE=1 FALCORE_API_KEY=fal_test_... npm run test:live
```

Recorded fixtures live in [`docs/fixtures`](docs/fixtures); the API contract in [`docs/api`](docs/api).

## Before you ship

> [!IMPORTANT] Production checklist
> - Use a `fal_live_` key only on your server, from an environment variable.
> - Give every billed call an idempotency key (the SDK does this for you) so a retry never bills twice.
> - Put music and video sound design in background requests and use a webhook or the job's `wait`.
> - Handle `QuotaExceededError` and `RateLimitError`; never retry quota errors.
> - Pin an exact version of `falcore`: the SDK is 0.x and its surface can change between minor versions.

> [!WARNING] Never ship a live key in browser code. The SDK warns when it sees one; mint a short-lived token on your server instead.
