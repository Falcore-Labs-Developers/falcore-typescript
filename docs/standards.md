# SDK standards (all languages)

Behaviour is identical across Python, TypeScript and Rust; only idiom differs. Source: `raptor-mcp-server/docs/SDK/10-final-implementation-plan.md`, sections 5 and 8.

## Client
- `api_key` from argument or `FALCORE_API_KEY`; `base_url` default `https://api.falcorelabs.com`; routes under `/v1`.
- Timeouts: connect 5 s; read 30 s for reads; 600 s for generation and streams; per-request override.
- `max_retries` 2; backoff 0.5 s doubling to 8 s with jitter; honour `Retry-After` up to 120 s.
- Header `User-Agent: falcore-<lang>/<version> (<runtime>)`, `Falcore-Version` (API date), `Idempotency-Key` on every POST (auto, reused across retries).
- Keys are masked in repr/Debug (`fal_live_****`), never logged, never in URLs. Warn if a live key is used in a browser runtime.

## Client tools and sessions
- The client owns a default session (`sdk-<20 hex>`) created at construction; `update_session_id(id)` (Python also `update_sessionId`, TypeScript `updateSessionId`, Rust `update_session_id`) validates and switches it.
- Tools are registered, listed and deleted per session: the wire `client_id` is `<client_id>:<session_id>` (default client `sdk`), at most 160 characters. Chat takes `tools=true` or a `client_id` and scopes it the same way. The unscoped `register(client_id, defs, mode)` stays.
- `Tool`/`Param` build `{name, description, input_schema}`; invalid tools fail locally. A refused tool raises `TOOL_REJECTED` unless the caller opts out. `list` reads `GET /v1/tools` (gateway) and explains a 404/405. See `docs/client-tools.md`.

## Errors
`FalcoreError > APIConnectionError > APITimeoutError`; `APIStatusError` carrying `status, code, message, retryable, request_id, details` with subclasses `BadRequest/Invalid(422,400), Authentication(401), PermissionDenied(403), NotFound(404), Conflict(409), PayloadTooLarge(413), RateLimit(429, retry_after), QuotaExceeded(402), InternalServer(5xx), Upstream`. Both error shapes on the wire (gateway `{error,message}` today, envelope after Phase 1) parse into the same classes.

## Retry rules
Retry: connection errors, timeouts, 408, 409, 429, >=500 (and `error.retryable=true`). Never retry: `QuotaExceeded`, 4xx other than the above. POST retried only with an idempotency key.

## Streaming
Typed events `started, progress, narration, message, plan, sound, file, tool_call, needs_video, usage, done, error`; skip `: keepalive`; `close()`/`AbortSignal`/drop cancels; no silent reconnect of billed streams (resume via `/v1/requests/{id}/events` once async lands).

## Async jobs (mandatory in v1 API)
`create(..., async=True)` returns `Job` with `wait(timeout)`, `events()`, `cancel()`, `result()`; helpers default to async + polling using `poll_after_seconds`.

## Files
`files.url`, `files.download(path|stream, on_progress)`, `uploads.create(path, on_progress)` (direct upload above 100 MB).

## Tests every SDK must pass
Recorded fixtures (`raptor-mcp-server/docs/SDK/fixtures/`); all error codes; 429 timing; SSE edge cases (split frames, keepalive, early close, mid-stream `error`); idempotent retry; key never present in logs/errors; live smoke on staging with the test key; lint/type/format gates.
