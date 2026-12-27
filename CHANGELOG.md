# Changelog

## Unreleased

- **Several tool calls per turn (editor protocol v1).** `ToolCall` now carries `batch_id`, `sequence`, `total` and `depends_on`. `tools.register(..., { capabilities: { multi_call, max_calls } })` (and the old form's last argument) registers them, checked locally (`max_calls` 1 to 64). `chat.create` takes `client_tool_results` (an array, 1 to 64, checked) next to `client_tool_result`. `EDITOR_TOOLS`, `EDITOR_TOOL_NAMES` and `EDITOR_CAPABILITIES` ship the 11 façade tools.
- **`ClientToolRunner` runs a whole batch**: calls in `sequence` order, dependents of a failed call answered `skipped: dependency failed`, one answer per id (`client_tool_result` for one, `client_tool_results` for several), `resultsPerRequest` to answer in pieces, `ctx.download` / `ctx.fileUrl` for the call's files, `toolResult.ok/fail` to report a failure without throwing, `handlerTimeoutMs`, `maxStreamResumes` (a dropped stream is picked up again via `requests.events`), `onToolResult`, `runner.log`, `runner.tools(defs, handlers)`. Handlers returning plain data behave as before.
- **Trim applied.** `applyTrim`, `trimmedClips`, `sessions.clips()`, `placementItem` and `replacementItems` turn `trim_start_seconds` into where a clip plays from.
- **Editor geometry.** `EditorContext` type, `cleanEditorContext`, `geometryOf`, `mediaToSequence`, `sequenceToMedia`, `snapToFrame`. `chat.create` drops malformed geometry fields before sending, like the server.
- **`catalyst.regenerate(trackId, options)`** redoes one sound (`POST /v1/assets/regenerate`) with local checks of the ids and mode.
- `examples/sound-design-editor.ts`: a simple in-memory sound-design editor; `tests/sound-design-flow.test.ts` with a scripted fake Catalyst (local HTTP and SSE).

- **Client tools, per session.** `new Tool({...})` describes a tool without hand-written JSON Schema. `catalyst.tools.register(tools, { client_id, session_id, mode, strict })`, `tools.list({ all })`, `tools.delete(names)` and `tools.scopeId()` work on the `Catalyst` client; tools belong to the session they are registered in (the SDK sends `<client_id>:<session_id>`). The old `tools.register("client-id", [defs], mode)` form is unchanged. A refused tool throws `InvalidRequestError` (code `TOOL_REJECTED`) unless `strict: false`.
- **`catalyst.updateSessionId(id)`** switches the default session, checked. `new Catalyst(key, { clientId })` / `catalyst.clientId` set the default tool-set name (`sdk`).
- **`catalyst.chat.create`** takes `tools: true` or `client_id: "name"` to let the agent use this session's tools.
- **`catalyst.toolRunner("name")`** registers for the session of each run (the client's own by default); `run()` no longer needs a `session_id` on a `Catalyst` runner. `falcore.toolRunner` is unchanged.
- `tools.list()` needs a gateway that keeps a copy of registrations and says so when it does not.

## 0.2.0

- **`Catalyst`, `Wave`, `Composer`**: the new front door. `catalyst.wave.generate("rain")`, `catalyst.composer.compose("calm piano")`, `catalyst.chat.create("...")`, `catalyst.download(file)`, `catalyst.upload(path)`. The session id is optional on generating calls (a private default session is created and reused); `Falcore` is unchanged and is still the default export.
- **`Generation`** results with `.file`, `.master`, `.stems`, `.stem(role)`, `.trackId(id)`, `.download()`; every file now carries its `session_id`.
- **Downloading** takes `format` (default `mp3`), `dest`, `toBytes`, `overwrite`, `expires_in`, `expiry_date`, `disposition`, `onProgress`; new `catalyst.url()` and `catalyst.downloadAll()`. A bare file id needs `session_id`; the SDK never guesses a session for it.
- **Checks before sending**: models (with `wave-apex-1` mapped to `wave-apex-v1`), `effort`, `steps`, `guidance_scale`, `duration`, prompts, ids, formats and link options fail locally as `InvalidRequestError` and cost nothing.
- **`CatalystMCP`**: setup text for AI tools, and `tools()` / `call()` against the Falcore MCP server.
- `baseURL` accepts a trailing `/v1`.

## 0.1.0
First release: wave, composer, chat (stream, async), uploads (single and resumable), files, sessions, assets, tools, requests, usage, tokens, webhooks, realtime; `soundDesign.scoreVideo`, `toolRunner`; typed errors; retries with idempotency keys; SSE parser.
