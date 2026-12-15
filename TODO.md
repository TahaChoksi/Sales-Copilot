# Pitch Lens to-do list

The working list for the backend, the Chrome extension and the hosting. UI restyling is tracked in
[docs/design](docs/design/pitch-lens-ui-2026-12-14/LOG.md) instead. Tick an item in the same change that finishes it.

## Merged into this branch (from open PRs)

- [x] Run backend, extension and Worker tests on every PR (PR 4)
- [x] Keep call sessions across restarts with SQLite or Postgres (PR 5)
- [x] Consent while recording, call-wide numbering, /baseline layout, reply-parts check script (PR 6)
- [x] MCP server, product knowledge retrieval with sources, post-call CRM update (PR 7)

## Backend

### Storage and data
- [x] Run the Postgres persistence tests against a real Postgres and fix what fails
- [x] Run those Postgres tests in CI with a Postgres service container
- [x] Let a rep delete a call (transcript, coaching, items) through the API, for consent withdrawals
- [x] Add a retention setting that removes ended calls older than N days

### API robustness
- [x] Report storage and model configuration on a readiness endpoint, keeping /health cheap (GET /ready)
- [x] Cap audio frame size and message rate on the capture WebSockets
- [x] Handle Scribe disconnects and upstream errors without losing the session (close codes in backend/VOICE.md)
- [x] Check that the Docker image builds and boots and answers /health
- [x] Audit Python and npm dependencies for known vulnerabilities (none found, 2026-12-15)

### Integrations
- [x] Install the MCP extra in CI so the MCP tests run there instead of skipping
- [x] Add an end-to-end MCP test over stdio with a real MCP client
- [x] Retry the CRM webhook on transient failures, without blocking the request, and avoid duplicate posts for one call
- [x] Guard knowledge retrieval against oversized or unreadable files

## Chrome extension

- [x] Reconnect the capture WebSocket with backoff when the connection drops mid-call
- [x] Surface clear errors when a hosted backend's host permission or Access login is missing
- [x] Keep the type check strict and clean, and run it in CI
- [x] Add tests for reconnect, stop-during-reconnect and the background worker

## Follow-ups found overnight

- [ ] Cap total reconnects per call in the extension (the try count resets after each success, so a flapping link retries forever)
- [ ] Keep CRM delivery state in the session store, so a restart can't post a call twice (the idempotency key covers receivers that dedupe)
- [x] Give the Postgres connection a connect timeout so /ready can't hang on an unreachable database

## Needs Taha

- [ ] Provide a Postgres URL (Neon or Supabase) as `SALES_COPILOT_SESSIONS_DB` for the hosted app
- [ ] Provide an Anthropic API key to run `backend/examples/evaluate_reply_parts.py` against a real model
- [ ] Test capture on an authorised Google Meet call and record transcription and pause timing
- [ ] Merge the open PRs (4 to 7, or this combined branch)
