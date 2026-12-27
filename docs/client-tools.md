# Client tools and sessions (all SDKs)

Client tools let the agent act inside **your** editor or plugin. You describe the tools your app can run, register them for a session, chat with the agent in that session, and run each tool the agent asks for. This page is the shared contract: what every SDK does, why, and where the exact calls are in each language's README (section 5b).

## The five ideas

| Idea | Meaning |
|---|---|
| **Tool** | A name, a description (written for the agent) and typed arguments. `Tool`/`Param` build the JSON for you; plain `{name, description, input_schema}` objects also work. |
| **Session** | An id you choose (letters, digits, `.`, `_`, `:`, `-`; up to 160 characters; starts with a letter or digit). The client creates one when you build it and every call uses it. One session per user or per client is the intended pattern. |
| **Tool set** | A named group of tools inside a session. Default name `sdk`. |
| **Scope identifier** | What is actually sent: `<client_id>:<session_id>`, for example `sdk:customer-42`. |
| **Tool call** | When a tool would help, the agent stops and sends a `tool_call` event; you answer with `client_tool_result {tool_call_id, result: {success, data?, error?}}`. |

## Why the identifier is built this way

The API stores tools under your account and **one** identifier, `client_id`. It has no separate notion of a session for tools. Putting the session into that identifier keeps one session's tools apart from another's with no server change, and one rule (`<client_id>:<session_id>`) is used by registering, listing, deleting and chatting, so a tool registered in a session is found by a chat in that session and by nothing else. The whole identifier must fit in the API's 160-character limit; the SDKs check this before sending. Callers of the HTTP API (cURL, other languages) use the same form to see the same tools.

## What every SDK offers

| | Python | TypeScript | Rust |
|---|---|---|---|
| Describe | `Tool(name, description, params=, input_schema=)`, `Param(...)` | `new Tool({ name, description, params, inputSchema })` | `Tool::new(..).param(Param::string(..))` |
| Register | `catalyst.tools.register(tools, client_id=, session_id=, mode=, strict=)` | `catalyst.tools.register(tools, { client_id, session_id, mode, strict })` | `catalyst.tools().register(&tools)` + `.client_id() .session_id() .mode() .lenient()` |
| List | `catalyst.tools.list(client_id=, session_id=, all=)` | `catalyst.tools.list({ client_id, session_id, all })` | `catalyst.tools().list()` + `.client_id() .session_id() .all()` |
| Delete | `catalyst.tools.delete(names, ...)` | `catalyst.tools.delete(names, {...})` | `catalyst.tools().delete(&names)` |
| Switch session | `catalyst.update_session_id(id)` (alias `update_sessionId`) | `catalyst.updateSessionId(id)` | `catalyst.update_session_id(id)?` |
| Default tool-set name | `Catalyst(client_id=)`, `catalyst.client_id` | `new Catalyst(key, { clientId })`, `catalyst.clientId` | `Catalyst::builder().client_id(..)`, `client_id()` |
| Chat with tools | `catalyst.chat.create(msg, tools=True)` or `client_id=` | `catalyst.chat.create(msg, { tools: true })` or `{ client_id }` | `.chat().create(msg).tools(true)` or `.client_id(..)` |
| Run the loop | `ClientToolRunner(catalyst, "name")` | `catalyst.toolRunner("name")` | `catalyst.tool_runner("name")` |

## Behaviour all three share

- **Checks before sending.** An empty name, an unknown argument type, a repeated argument or tool name, `items` on a non-array, both `params` and `input_schema`, a bad session or client id, or an identifier longer than 160 characters fail locally as an invalid-request error (422, `INVALID_REQUEST`, `client_side: true`).
- **A refused tool is an error by default.** The API answers with `accepted` and `rejected` (`{name, reason}`); a refused tool is not stored. The SDK raises with code `TOOL_REJECTED` naming each tool, unless you opt out (`strict=False`, `strict: false`, `.lenient()`), in which case read `rejected`.
- **Listing is free** and needs a gateway that keeps a copy of registrations (`GET /v1/tools`). On one that does not (404 or 405) the SDK says so. Tools registered through MCP `register_editor_tools` or a WebSocket message are not in the list.
- **The old call is unchanged.** `register(client_id, [dicts], mode)` still registers under exactly the name you give, with no session.
- **The runner** registers your tools for the session of each run (once per session, `replace`), chats with them on, calls your function for each `tool_call`, sends the result (`success: true` plus data; an exception, an `Err` or an unknown tool is `success: false` with the message), and stops at `done` or after `max_turns` (25). `editor_context` is sent with every turn.

## Run it for real, offline

`docs/first-product/mock_server.py` answers `POST` and `GET /v1/tools` and a small `/v1/chat`, so each SDK's example runs without a key:

```bash
python3 docs/first-product/mock_server.py                       # terminal 1
export FALCORE_API_KEY=fal_test_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA FALCORE_BASE_URL=http://127.0.0.1:8099
python python/examples/client_tools.py                           # terminal 2 (or node typescript/examples/client-tools.mjs, or cargo run --example client_tools)
```

```text
session: sdk-4cdc7c245bf54c0ab066
registered: ['place_clip'] as sdk:sdk-4cdc7c245bf54c0ab066
listed: place_clip - Place an audio file on the timeline
agent asked for: place_clip {'file_id': 'fil_demo', 'start': 2.5}
agent says: Done, it is on the timeline.
tools in customer-42: 0
```

(Real run of the Python example against the mock. The mock refuses tools named `wave`, `composer` or `chat` so you can see a rejection; which names the live server refuses is the server's decision.)

## Several calls per turn (editor protocol v1)

A client that registers `capabilities: { multi_call: true, max_calls: 16 }` (only honoured where the server runs with `CLIENT_TOOL_MULTI_CALL`) may get several `tool_call` events in one turn. They share a `batch_id` and carry `sequence` (1-based), `total` and `depends_on` (the `sequence` that must succeed first, or null). Run them in `sequence` order; a call whose dependency failed is answered `success: false, error: "skipped: dependency failed"`; answer all in `client_tool_results: [{tool_call_id, result}]` (one request or several; the agent waits until every id is answered). A single call is still answered with `client_tool_result`. Files in `tool_call.files` have no URL: use `POST /v1/download {session_id, file_id}` and fetch the link.

TypeScript: `catalyst.tools.register(EDITOR_TOOLS, { capabilities: EDITOR_CAPABILITIES })`, `catalyst.toolRunner(...).tools(defs, handlers)` (the runner does ordering, dependency skipping, the answer array and `resultsPerRequest`), `applyTrim` / `sessions.clips()` for `trim_start_seconds`, `catalyst.regenerate(trackId)` and `replacementItems` to redo one sound. See `typescript/README.md` section 5c and `typescript/examples/sound-design-editor.ts`.
