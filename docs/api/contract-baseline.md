# API contract baseline (Phase 0, 2026-11-07)

Public host `https://api.falcorelabs.com`. Routes `/v1/*` and `/mcp`. Auth `Authorization: Bearer fal_live_…` or `X-API-Key`. Recorded examples: `raptor-mcp-server/docs/SDK/fixtures/`.

| Route | Notes |
|---|---|
| `POST /v1/chat` | agent turn; `options.stream` true -> SSE; `input.video_id` starts video flow; replies `needs_input` with a plan; "PROCEED" executes; `client_id`, `editor_context`, `client_tool_result` for editor tools |
| `POST /v1/wave` | `model` required (`wave-apex-v1`); `input.prompt`/`prompts[]`; `options.duration/steps(12-50)/guidance_scale(1.5-10)` |
| `POST /v1/composer/compose` | `model` required (`composer-omni-2.5`, `composer-omni-2.0`, `wave-composer-omni-v1`, `wave-composer-pulse-v1`); `options.effort` low/mid |
| `POST /v1/upload` | multipart, `session_id` before `file`, MP4 only, 100 MB real limit |
| `POST /v1/download` | `{session_id,file_id,expires_in}` -> `{url,expires_at,...}` |
| `GET /v1/files/{token}` | signed link, token is the credential |
| `POST /v1/fetch`, `GET /v1/fetch/{session_id}` | session or single file |
| `POST /v1/tools` | `client_id`, `tools[]`, `mode` replace/upsert/delete. Answer: `accepted[]` and `rejected[{name,reason}]`. Tools are stored per account and `client_id`; the SDKs send `<client>:<session_id>` to keep sessions apart. |
| `GET /v1/tools` | Gateway only (not Catalyst): the tools this account registered through `POST /v1/tools`, `?client_id=` optional. `data: {count, tools[{client_id,name,description,input_schema,updated_at}], clients{}}`. Free. |
| `POST /v1/assets/regenerate` | `track_id` must currently be the layer id (Phase 1 fixes naming) |
| `POST /v1/ws/ticket`, `WS /v1/ws/chat/{id}` | ticket + header today; legacy frames |
| `GET /v1/health`, `POST /mcp` | MCP: initialize, tools/list, tools/call |

Envelope: `{success, request_id, service, session_id, status: completed|needs_input|failed, data, files[], usage{plumes}, error{code,message,retryable,details?}}`.
Rate limit: 60 requests/minute/key; headers `X-RateLimit-Limit/Remaining`, `X-Plumes-Balance`, `X-Plumes-Charged`; 429 carries `Retry-After`.
Gateway errors today: `{error, message}` (401 `unauthorized`, 402 `insufficient_plumes`, 403 `account_pending`, 404 `not_found`, 429 `rate_limit_exceeded|too_many_concurrent_requests|too_many_invalid_keys`, 502 `bad_gateway`, 503 `upstream_not_configured`). Cloudflare edge answers HTML 413 above 100 MB.
Known defects fixed in Phase 1: see the plan (leaked internals, mixed envelopes, `/catalyst` and legacy aliases, download host, WebSocket).

## Phase 1a changes (2026-11-08), see `raptor-mcp-server/docs/SDK/12-phase1a-report.md`
- Public paths are `/v1/*` and `/mcp` only. `/catalyst/*`, `/api/*` and the `/v1/compose` alias are gone (404).
- Every error, from the gateway or Catalyst, is the envelope: `error.code` in `UNAUTHORIZED, KEY_EXPIRED, QUOTA_EXCEEDED, ACCOUNT_PENDING, NOT_FOUND, INVALID_REQUEST, RATE_LIMITED, CONCURRENCY_LIMIT, UPSTREAM_UNAVAILABLE, SERVER_BUSY, INTERNAL, ...`; `service` is `gateway` or `catalyst`; `X-Request-Id` matches `request_id`. The only non-JSON error is Cloudflare's HTML 413 above 100 MB.
- `fetch` timeline: `tracks[].{id trk_…, kind, layer, chunk_id chk_…, file_id, start_seconds, end_seconds, trim_start_seconds, trim_end_seconds, prompt}`, `chunks[].{id, index, start_seconds, end_seconds, context}`. No `path` on videos.
- `assets/regenerate`: `{session_id, track_id: trk_…, chunk_id?: chk_…, mode?, prompt?, client_id?}` -> envelope with the new file in `files`.
- `GET /v1/health`, `/v1/ping`, `POST /v1/ws/ticket` use the envelope (`data.ticket`).
- Download links are `https://api.falcorelabs.com/v1/files/<token>` (GET/HEAD, no key).

## Phase 1b changes (2026-11-08), see `raptor-mcp-server/docs/SDK/13-phase1b-report.md`
- `Idempotency-Key` (8-128 chars of `A-Za-z0-9._:-`) on chat, wave, composer/compose, assets/regenerate: replay returns the original with `Idempotent-Replayed: true`; a different body or route is `409 CONFLICT`. `options.idempotency_key` no longer exists. The SDKs send a key on every POST and reuse it across retries.
- `options.async: true` -> `202`, `Location: /v1/requests/{id}`, `Retry-After: 2`; `options.webhook_url` + `options.webhook_secret` (with async); async and stream together are `422`; where background work is not enabled `501 NOT_IMPLEMENTED`.
- `GET /v1/requests/{id}` (`Prefer: wait=N<=25`, `ETag`, `304`), `GET /v1/requests/{id}/events` (SSE with `id:`, `Last-Event-ID`), `POST /v1/requests/{id}/cancel`, `GET /v1/requests` (`session_id`, `status`, `limit`, `cursor`). Statuses: `queued, running, completed, needs_input, failed, cancelled`. Ids are `req_` + 20 hex.
- Webhook events `request.completed|failed|needs_input|cancelled`; header `Falcore-Signature: t=<unix>,v1=<hmac-sha256 hex of "<t>.<body>">`; receivers reject timestamps older than 5 minutes.
- Following a request is free at the gateway but counts toward the per-minute and concurrency limits; long-poll instead of polling tightly.
- Recorded shapes: `raptor-mcp-server/docs/SDK/fixtures/requests/`.

## Phase 1c
WebSocket `/v1/ws/chat/{session_id}?ticket=` carries the stream frames plus `seq`/`id`, with `resume`, `cancel`, heartbeat and close codes 1000/1008/4001/4008. Published spec: `GET /v1/openapi.json` (copy: `raptor-mcp-server/docs/SDK/openapi.v1.json`). MCP v2: 13 tools addressed by `session_id`, `structuredContent` = envelope, `resource_link` files, `async` handles. Details: `raptor-mcp-server/docs/SDK/14-phase1c-report.md`.

## Phase 2 (platform)
Full detail: `raptor-mcp-server/docs/SDK/15-phase2-report.md`. What the SDKs must model:
- **Keys**: `fal_live_…`, `fal_test_…` (free, canned WAV results, `Falcore-Mode: test` on answers), browser tokens `fal_tok_…` (`POST /v1/tokens`, 30-600 s, scopes, optional origin; may read `/v1/usage` only).
- **Scopes**: `chat`, `generate`, `files:read`, `mcp`; a missing scope is 403 `FORBIDDEN` with `details.required_scope`. An IP allowlist refusal is 403 `FORBIDDEN` with `details.reason: ip_not_allowed`.
- **`GET /v1/usage`** (gateway): `data.plumes{remaining,used,exhausted,exhausted_at}`, `requests`, `by_route`, `limits{requests_per_minute,concurrent_requests}`, `prices`, `key{id,prefix,mode,via}`, `period`, `webhook_configured`. Free, works at zero balance.
- **Quota**: 402 `QUOTA_EXCEEDED` (`retryable:false`, `details{remaining,balance,required,unit}`) never auto-retried; reads, downloads, usage and upload parts keep working at zero; on `/mcp` a refused `tools/call` is an `isError` result with the same error. Webhook event `quota.exhausted` once per exhaustion.
- **Billing**: a request that ends with status >= 400 is not billed (credits returned).
- **Headers on every answer**: `X-Request-Id` (a caller's `req_…` id is kept end to end), `RateLimit-Limit/Remaining/Reset` plus `X-RateLimit-*`, `X-Plumes-Balance`, `X-Plumes-Charged`.
- **Account webhook** (`/v1/webhook`): signature `Falcore-Signature: t=<unix>,v1=<hmac-sha256 of "<t>.<body>">`, same scheme as request webhooks; `webhooks.verify` must accept both. The published spec now has a `webhooks` section.
- **Big uploads**: `POST /v1/uploads` -> `PUT /v1/uploads/{id}/parts/{n}` (16 MiB parts, `X-Content-SHA256` optional, parallel and repeatable) -> `GET` to resume -> `POST …/complete` (repeatable) / `DELETE`. `uploads.create(path)` uses it above the single-upload limit.
- **MCP**: 14 tools (`get_usage` added; it works only through the gateway).
- **CORS**: allowlisted origins only (`CORS_ALLOWED_ORIGINS`); the SDKs never set `Origin`.
