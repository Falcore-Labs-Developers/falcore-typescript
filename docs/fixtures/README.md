# Contract baseline fixtures (Phase 0 freeze)

Recorded on 2026-11-07 against production `https://api.falcorelabs.com` with a live key. Keys, signed file tokens and internal storage paths are redacted.
They describe the contract AS OF PHASE 0, including known defects (leaked `path`/`chunkId`/`sound_id`, mixed error envelopes). Phase 1 changes them on purpose; every change must update the matching fixture and `CHANGELOG` in the same PR.
Not asserted on: generated text, `request_id` values, timestamps, durations of generated audio.

## Phase 1 update
`pre-phase1.*` records behaviour that no longer exists (the old `fetch` timeline with internal ids and a video `path`); it stays only as a diff reference. Current shapes: `fetch.timeline.public.json`, `regenerate.200.json`, `health.200.json`, `ws-ticket.200.json`, `errors/gateway.*`.
The Phase 0 success recordings (`wave`, `upload`, `composer`, chat SSE) are still accurate except the SSE `tool_call` for `request_video_upload`, which no longer has `target_service`.

## Phase 1b update
`requests/` holds the asynchronous-request shapes: the 202 answer, a request in each state, the list, the recorded event stream (`events.sse`, each event has `id:`), a keyed synchronous answer, the idempotency and async-unavailable errors, and a signed webhook delivery (the secret in that file is a made-up example). Generated from the code that builds the responses, so they cannot drift.
