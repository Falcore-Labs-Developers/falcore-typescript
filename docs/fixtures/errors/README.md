# Error fixtures

Gateway errors (`gateway.*`) use the Catalyst envelope since Phase 1 (`service: "gateway"`, `X-Request-Id` header = `request_id`). Headers worth asserting: `Retry-After` on 429, `X-RateLimit-Limit/Remaining` on the per-minute 429.
`catalyst.*` are unchanged recordings. `edge.413.payload-too-large.html` is Cloudflare's own page for bodies over 100 MB; a Worker cannot intercept it, so SDKs must treat a non-JSON 413 as `PayloadTooLargeError`.
