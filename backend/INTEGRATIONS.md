# Agents, product knowledge and CRM updates

Three additions turn Pitch Lens from a coaching screen into something other systems and agents can use:

1. **Product knowledge retrieval.** Coaching draws on a folder of product documents, not just the facts typed per call.
2. **CRM update after the call.** Each call produces a structured record that quotes the customer, and can be pushed to a CRM.
3. **An MCP server.** Claude, an ElevenLabs voice agent or any MCP client can run a call, get coaching and write the CRM update.

All three follow the same rule as the live coaching: anything shown as evidence must be checkable. Findings quote
the customer exactly, replies may only state product details that an approved fact or passage says word for
word, and the CRM record cites a reviewed turn for every item.

```
 Google Meet / phone call                         Product docs (Markdown)
          │ audio                                          │
          ▼                                                ▼
 ElevenLabs Scribe ──► reviewed turns ──► rules ──► BM25 retrieval ──► Claude / Ollama coach
                              │                                                │
                              │                          claim guard: quotes and facts verified
                              ▼                                                ▼
                     CRM update record ◄──────────── findings and next steps
                              │
               webhook (HubSpot, Salesforce, Zapier, n8n)

 MCP server (stdio or streamable HTTP) ──► the same HTTP API, for Claude and ElevenLabs agents
```

## 1. Product knowledge retrieval

Point `SALES_COPILOT_KNOWLEDGE_DIR` at a folder of `.md` or `.txt` files, such as pricing pages, FAQs and
security answers. A fictional example ships in [`examples/knowledge`](examples/knowledge).

```bash
export SALES_COPILOT_KNOWLEDGE_DIR=backend/examples/knowledge
```

How it works ([`app/knowledge.py`](app/knowledge.py)):

- Each sentence becomes a passage, labelled with its file and the nearest heading. Sentences are the unit
  because the claim guard matches whole facts verbatim; a reply can quote a sentence, not a paragraph.
- For each customer turn the five best passages are found with Okapi BM25 over light word stems. The query is
  the selected turn, weighted, plus the two customer turns before it.
- Retrieved passages join the rep's typed facts. The existing claim guard in [`app/claims.py`](app/claims.py)
  then applies unchanged: a reply that states "ten seconds" is kept only if a retrieved passage says it.
- The coaching result gains `knowledge.passages` (what was retrieved, with scores) and `knowledge.citations`
  (where in the reply each passage is quoted, with its file and section).
- Files are re-read when one changes, so editing the docs needs no restart.
- Files that cannot be used are skipped with a logged warning, never a crash: files over 1 MB (or past 20 MB
  for the folder), files that are not valid UTF-8 or cannot be read, and symlinks that resolve outside the
  folder. A missing folder logs a warning and coaching runs without retrieved knowledge.

BM25 was chosen over embeddings for the first version: it needs no model or network, takes well under a
millisecond for a few thousand passages, and is deterministic, so retrieval is tested exactly. An embedding or
hybrid ranker can replace `KnowledgeBase.search` behind the same interface.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v2/knowledge/status` | Whether a knowledge base is loaded, its documents and passage count |
| `GET /api/v2/knowledge/search?q=…&k=5` | Ranked passages for a query |

## 2. CRM update after the call

`GET /api/v2/sessions/{id}/crm-update` returns a record like this ([`app/crm.py`](app/crm.py)):

```json
{
  "schema": "pitch-lens.crm-update.v1",
  "outcome": {"value": "follow_up_needed",
              "basis": {"turn_id": "…", "quote": "I need some time to decide.", "signal": "deferral"}},
  "goals": [{"turn_id": "…", "quote": "Our goal is to stop double-booking rooms."}],
  "objections": [{"objection": "price", "quote": "It's too expensive for us right now.", "status": "open"}],
  "customer_questions": [{"quote": "Does it integrate with Outlook?", "confirmed_answered": false}],
  "next_steps": [{"quote": "loop in Priya from finance", "observation": "Copy Priya on the link."}],
  "suggested_tasks": ["Book a follow-up call before the customer's decision date.",
                      "Follow up on the open price concern."]
}
```

- **Outcome** comes from the latest clear buying signal, because what the customer said last matters most.
- **Objections** are marked resolved when the customer says so, using the existing conversation state.
- **Next steps** come from the model's `next_step` findings, kept only if their quote is still in a reviewed turn.

To push records to a CRM, set `SALES_COPILOT_CRM_WEBHOOK` to an https URL (plain http only to localhost) and
optionally `SALES_COPILOT_CRM_WEBHOOK_TOKEN`, sent as a bearer token, then `POST` with `{"deliver": true}`. Only
ended calls can be sent, so a record is final.

- The POST answers at once with `"status": "queued"` and the webhook is called after the response, so a slow
  CRM never holds up the request. `GET` the same path (or `POST` without `deliver`) to see the outcome:
  `sent` or `failed`, with the HTTP status and the number of attempts.
- Connection errors, timeouts, 5xx and 429 are retried twice, after 1 s and 4 s (a `Retry-After` of up to
  10 s is honoured). Other 4xx answers and redirects are final; redirects are not followed, so the token
  never goes to another host.
- Every post about one call carries the same `Idempotency-Key`, so a receiver can drop duplicates. A call
  that is queued or sent is not posted again; pass `{"deliver": true, "resend": true}` to post it once more
  (with the same key). A failed delivery can simply be pushed again.
- Delivery state is kept in memory, so after a restart a call can be posted once more; the stable key lets
  the receiver drop it. Logs name the webhook's host only, never its path or the token.

## 3. MCP server

[`app/mcp_server.py`](app/mcp_server.py) exposes Pitch Lens over the Model Context Protocol. It calls the
backend's HTTP API, so an agent gets the same checks as the web app.

| Tool | What it does |
| --- | --- |
| `start_call` | Start a call for a product and its approved facts |
| `log_turn` | Add a customer or salesperson turn; returns the detected signal and objections |
| `get_call` | Read the call so far and its conversation state |
| `coach_turn` | Coaching for a customer turn, with the knowledge each reply part quotes |
| `search_product_knowledge` | Search the knowledge base |
| `end_call` | End the call (pending reviews must be discarded explicitly) |
| `crm_update` | Build the CRM record, and send it when `send` is true |

Read-only tools are marked `readOnlyHint`, and `crm_update` is marked `openWorldHint` because it can reach an
outside system.

Install and run it next to a running backend:

```bash
python -m pip install -e ".[mcp]"
python -m app.mcp_server                  # stdio
python -m app.mcp_server --http 8765      # streamable HTTP at http://127.0.0.1:8765/mcp
```

`PITCH_LENS_URL` sets the backend (default `http://127.0.0.1:8000`). For the Cloudflare deployment, set
`PITCH_LENS_ACCESS_CLIENT_ID` and `PITCH_LENS_ACCESS_CLIENT_SECRET` to a Cloudflare Access service token.

### Claude Desktop or Claude Code

```json
{
  "mcpServers": {
    "pitch-lens": {
      "command": "python",
      "args": ["-m", "app.mcp_server"],
      "cwd": "/path/to/Sales-Copilot/backend",
      "env": {"PITCH_LENS_URL": "http://127.0.0.1:8000"}
    }
  }
}
```

Then ask, for example: "Start a Roomwise call, log what the customer said, and tell me how to answer the price
objection."

### An ElevenLabs voice agent on an outbound call

ElevenLabs Agents can use remote MCP servers as tools
([docs](https://elevenlabs.io/docs/eleven-agents/customization/tools/mcp)). Serve the MCP server over
streamable HTTP on a public https address, add it to the agent as an MCP server, and give the agent a prompt
such as:

> At the start of each call, call `start_call`. After each thing you or the customer says, call `log_turn`.
> When the customer raises a concern, call `coach_turn` and use its suggested reply. When the call ends, call
> `end_call` and then `crm_update` with `send` set to true.

The agent then makes the call, and the CRM is updated with an evidence-backed record when it hangs up, with no
manual write-up.

**Before exposing it:** the MCP server has no login of its own. Put it behind Cloudflare Access or another
authenticating proxy, as the backend already is, and use only synthetic or consented calls.

## Tests

```bash
python -m pip install -e ".[dev,mcp]"
python -m pytest backend/tests/test_knowledge.py backend/tests/test_crm.py backend/tests/test_mcp_server.py
```

The MCP tests drive the real FastAPI app in-process, from `start_call` through coaching to the CRM record, and
one test runs it as a client would: a backend process with a temporary SQLite store, and
`python -m app.mcp_server` launched over stdio by the `mcp` client library. The CRM tests deliver to a local
webhook and check the bearer token, the idempotency key, retries and that a call is posted once.
