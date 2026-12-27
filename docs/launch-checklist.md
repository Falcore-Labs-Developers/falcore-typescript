# Launch checklist (beta to 1.0)

Done in code (see the phase reports in `raptor-mcp-server/docs/SDK/`): contract, envelope, async/idempotency, webhooks, test keys, scopes, tokens, uploads, MCP, three SDKs, CLI, docs site generator, examples, stability policy.

## Before the beta (needs you)
- [ ] Deploy Catalyst, then the gateway (run `npm run db:push` on the production gateway DB first); create the Cloudflare queues `falcore-catalyst-jobs` and `-dev`.
- [ ] Run every SDK's live test and `SDKs/mcp/tests/live_client.py` against the deployed API with a `fal_test_` key; run `python docs/SDK/examples/live_e2e.py usage testmode` and one real (paid) video flow.
- [ ] Give `SDKs/` its own git repo; add CI: per SDK lint/type/test, the docs `build.py --check` and `check_examples.py`, live smoke against staging on a schedule.
- [ ] Publish names: PyPI `falcore`, npm `falcore` and `@falcore/mcp`, crates.io `falcore` (trusted publishing / provenance, SBOM, Dependabot).
- [ ] Host the docs (`python3 SDKs/docs-site/build.py dist` -> `docs.falcorelabs.com`), publish `security.txt`, set up the status page and SLO alerts, secret scanning.
- [ ] Rotate the key that was shared in chat.

## Not built yet
- Dashboard UI for keys (create, revoke, rotate), scopes, test keys, IP allowlist, request log, webhooks, invoices: the gateway admin API has them; the admin page has no controls for test keys, scopes or the allowlist.
- OAuth 2.1 for MCP connectors (dynamic client registration, consent screen).
- Per-class rate-limit buckets. Refunds for async jobs that fail after the 202.

## Beta to GA
Invite 5 to 10 design partners for two weeks; fix feedback; freeze the contract; pen test; tag 1.0 after two weeks with no breaking change.

## Found by the live run against the dev deployment (2026-11-08, `scripts/live-all.sh`, dev key)

Passed live: usage, wave (sync) + download, composer + chat stream, typed 404, idempotency header path, upload start/parts of 1-8 MiB, MCP over HTTP and stdio (20 of 24 checks), CLI `usage`.

Blocked by the deployment, not by the SDKs (fix on the Catalyst/Cloudflare side, then re-run `scripts/live-all.sh`):

1. **Asynchronous requests answer `501 NOT_IMPLEMENTED`.** The dev Worker has no `JOBS_QUEUE` binding. Create the queue and uncomment the `queues` blocks in `deploy/cloudflare/wrangler.jsonc` (`falcore-catalyst-jobs`, and `-dev` for the dev Worker). This blocks: `async` + jobs + events, `score_video` helpers, idempotent replay, the MCP `async` handle and `get_request`.
2. **A full 16 MiB upload part returns `503` after about 75 s** (Cloudflare error page). Parts of 1, 4 and 8 MiB succeed, at roughly 0.2 MB/s, so the part handler's R2 write is too slow on the Worker. Either speed up the write path or reduce `part_size_bytes` (for example 4 MiB; the SDKs follow whatever the server returns). Videos over about 8 MiB are affected the same way on `POST /v1/upload` until this is fixed.
