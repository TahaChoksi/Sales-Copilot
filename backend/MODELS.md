# Model coaching setup

Run the API on the loopback address. The server keeps sessions, reviewed turns, and generated suggestions in memory, and saves them to `SALES_COPILOT_SESSIONS_DB` when it is set ([details](README.md#keep-sessions-across-restarts)). The default workspace at `/` accepts typed turns, so you can try coaching before connecting a microphone. Open `/baseline` for the original rules and benchmark workspace.

## Coaching

FastAPI uses the native Ollama API. Set `SALES_COPILOT_OLLAMA_BASE_URL` to the server address or its API base. FastAPI calls `GET /api/tags` for readiness and `POST /api/chat` for coaching. Configuration belongs in the backend environment. The extension continues to connect to FastAPI on loopback.

For direct Ollama Cloud access, run the following in Bash in the project directory:

```bash
export SALES_COPILOT_OLLAMA_BASE_URL=https://ollama.com/api
export SALES_COPILOT_LLM_MODEL=gemma4:31b
read -rsp "Ollama API key: " OLLAMA_API_KEY; echo
export OLLAMA_API_KEY
./start-workspace.sh
```

Select a model available to your account. For a shared self-hosted Ollama server, set the base URL to its address and use its model name. To serve the model from your own PC to a small group of users, follow [SELF_HOSTING.md](SELF_HOSTING.md). Set the backend bearer key if that server requires authentication. Reviewed text and product facts are sent to the chosen server. For direct cloud inference the coach asks for JSON in the prompt and validates the response and cited evidence locally. Self-hosted models use the schema in Ollama’s native format parameter. [Ollama API](https://docs.ollama.com/api/introduction) · [Structured outputs](https://docs.ollama.com/capabilities/structured-outputs)

For the default local endpoint, leave the base URL unset. Install and run Ollama locally, pull a chat model that supports structured output, and set the model name before starting the workspace. For example, with Ollama running and the project's Python environment installed:

```sh
ollama pull qwen2.5:7b
export SALES_COPILOT_LLM_MODEL=qwen2.5:7b
./start-workspace.sh
```

### Claude, and the order providers are tried

Coaching can also use Claude through Anthropic's API, with nothing to install beyond the project's Python dependencies. It is opt-in: Claude is used only when `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`, or `SALES_COPILOT_CLAUDE_MODEL` with an `ant auth login` profile) is set. The default model is `claude-opus-5-5`; set `SALES_COPILOT_CLAUDE_MODEL` to choose another. Each coached line is one request at medium effort, with a 45-second timeout and one retry. If Claude declines a request on safety grounds, the API retries it on a fallback model within the same call.

```bash
read -rsp "Anthropic API key: " ANTHROPIC_API_KEY; echo
export ANTHROPIC_API_KEY
```

`SALES_COPILOT_COACH_PROVIDERS` sets the order, default `ollama,claude`. Providers that are not configured are skipped. If one is unreachable, times out, or cites words that are not in the call, the next one is tried; the response says which answered in `provider` and `model`, and the reply card says when the lines went to Anthropic. Set `SALES_COPILOT_COACH_PROVIDERS=ollama` to keep coaching on your own Ollama server even when an Anthropic key is present in the environment. Claude receives the same context as Ollama: the selected customer turn, up to eleven turns before it, and the approved product facts.

Open <http://127.0.0.1:8000/>. Start a session with checked product facts. Add a salesperson turn and a customer turn, then select **Analyze turn**. The server sends the selected customer turn and up to eleven preceding turns ordered by the estimated time each turn finished to the first available coaching provider. It verifies that each cited quote occurs in the cited customer turn. A person still needs to judge whether a finding or suggested reply is supported. Both audio providers anchor each source at the arrival of its first PCM frame on the local server. Later segments use that source’s elapsed media time, including after capture restarts with a new source ID. Typed turns and transcripts without a capture clock use entry time. Transport delay limits accuracy for nearly simultaneous turns. Reviewing an earlier segment updates the context on the next analysis.

## Scribe capture

1. Set `ELEVENLABS_API_KEY` in the backend environment. Use a key authorized for realtime speech recognition. The key stays on the backend.
2. Run `npm ci --prefix extension` and `npm run build --prefix extension`. Load the unpacked `extension/` directory in Chrome and set `SALES_COPILOT_EXTENSION_ORIGIN` to its exact `chrome-extension://...` origin before launching the backend. Scribe uses the WebSocket client installed by the existing Uvicorn standard extra and requires websockets 14 or newer.
3. Optionally set `SALES_COPILOT_KEYTERMS` to comma-separated product names or acronyms. ElevenLabs bills keyterm prompting separately. Keep within the provider's vocabulary limits.
4. Open the extension on the Meet tab, select **ElevenLabs Scribe Live**, confirm participant agreement for cloud transcription, and start capture. Audio from the selected tab and optional mic streams to ElevenLabs on separate connections. Provider retention depends on the ElevenLabs account settings.
5. The capture page first checks the extension origin and selected provider configuration. In Scribe mode it also checks whether Ollama has the chosen model installed. Missing coaching is shown as a warning; Scribe credentials are authenticated when the stream opens. Partial captions appear during capture. On a committed segment the backend waits for timing and PII redaction. Confirm the speaker and words to request model coaching on customer turns. For a mixed meeting tab, the reviewer assigns the role. Stop capture and review the remaining segments before ending the session.
6. Select **Open coaching beside Meet** and return to the meeting tab to review and correct each turn in the side panel. Reopen the capture page from the same Meet tab and meeting to restore the pending review queue during the same browser session. Capture must be started again explicitly.
7. Open the workspace link in the extension to inspect evidence and contribute reviewed feedback. The endpoint uses source-relative timestamps for captured turns. Typed turns have no audio clock.

## Optional local sentiment

The adapter uses the quantized ONNX export of CardiffNLP's English Twitter RoBERTa sentiment classifier. It returns positive, neutral, or negative for the selected customer text. Its accuracy on sales conversations still needs evaluation. Install the project's existing speech extra for its ONNX runtime, NumPy, tokenizer, and download utility, then fetch the model explicitly from the project root:

```sh
.venv/bin/python -m pip install -e '.[speech]'
.venv/bin/hf download Xenova/twitter-roberta-base-sentiment-latest config.json tokenizer.json onnx/model_quantized.onnx --local-dir .models/sentiment
export SALES_COPILOT_SENTIMENT_MODEL=.models/sentiment
```

Restart the backend after setting the path. Without the weights, the workspace displays sentiment availability separately from the coaching result. [Model files](https://huggingface.co/Xenova/twitter-roberta-base-sentiment-latest/tree/main)

## Optional local training examples

Set `SALES_COPILOT_EXAMPLES_DB` to a private SQLite file path before starting the server. For a development database in this checkout:

```sh
mkdir -p -m 700 .training-examples
export SALES_COPILOT_EXAMPLES_DB=.training-examples/examples.sqlite
```

After analysis, expand **Contribute a training example**. Review the excerpt, suggested reply, correction, and use case, remove identifying details in each, then explicitly confirm permission for training. For unedited Scribe text, the form starts with the provider's PII-redacted excerpt. If recognition was corrected, enter a fresh reviewed excerpt. Read every field, including generated replies, before saving. The database retains these edited fields, consent flag, reference IDs, model name, and save time. Repeated submissions with the same ID and content are idempotent. Training and evaluation can later split by session ID. Open **Saved training examples** to inspect or withdraw local examples after a restart. Select individual approved examples to download a JSONL file. Downloaded copies are managed separately. Fine-tuning and centralized collection are future work.

## API

| Method | Path | Behavior |
|---|---|---|
| GET | `/api/v2/capture/readiness` | Accepts `provider` and `extension_origin`. Returns `transcription` and `coaching` readiness separately, each with `problems` naming the fix, and `data_flow` (where meeting audio and where reviewed text and facts go). `blockers` and `warnings` remain for older clients. |
| GET | `/api/v2/sessions/{id}` | Returns the session with turns in estimated completion order, its `revision`, `coaching_by_turn` (every stored result whose context is unchanged), and `coaching`: the latest analysis result, or `null` once a later review has changed the turns it was drawn from. Coaching lives in memory with the session. |
| GET | `/api/v2/sessions/{id}/events` | Server-sent events. Sends `revision` with the session's revision on connect and whenever turns, their order or the status change, then stops once the session ends. The coach page re-reads the session when the revision is newer than the `revision` it last read. |
| GET / DELETE | `/api/v2/examples` / `/api/v2/examples/{id}` | Inspect locally saved examples or withdraw one. Available on the local backend. |
| WS | `/api/v2/sessions/{id}/scribe` | Same start, PCM frames, and stop sequence as local capture. Adds replaceable partial captions and provider-redacted text on final segments. |
| POST | `/api/v2/sessions/{id}/analysis` | Accepts a reviewed customer turn ID. Returns the provider (`ollama` or `claude`) and model name, cited findings, suggested reply, sentiment status, and available source timing. Each finding has an exact `start`/`end` character span in its turn and a number `n` in reading order; a repeated quote takes its next unmarked occurrence, and a finding that could only overlap an earlier mark is dropped. The same turn, context and model returns the stored result without calling the model again. A reply that states a number, price, trial, refund, discount, integration or similar detail must quote an approved fact word for word; otherwise it is replaced with a safe clarifying reply and `reply_check` lists the unsupported words. |
| POST | `/api/v2/coaching/check` | Runs the configured providers on a fictional call. Returns the provider, model, seconds taken, sample reply, quotes, and whether an unsupported promise was replaced; 503 with the fix when nothing is configured. |
| GET | `/api/v2/sessions/{id}/timeline` | Per reviewed customer turn: estimated speech end, final caption, review and suggestion times, the seconds between them, and whether the rep answered first. See VOICE.md. |
| POST | `/api/v2/sessions/{id}/examples` | Saves one edited, explicitly authorized example to the configured local database. |

For an initial live check, use a fictional one-to-one call, speak a product name and a made-up personal name, stop mid-phrase, then inspect the final transcript, quote timing, redacted preview, and suggested reply.

## Scripted one-to-one trial

Use the fictional product Riverdesk and enter the approved fact “The price is $20 per seat.” With the tab assigned to customer and the microphone to salesperson, use these turns.

| Speaker | Say | Inspect |
|---|---|---|
| Salesperson | What would make Riverdesk useful for your team? | Microphone track and audible remote playback |
| Customer | I like the demo, but we cannot spend twenty dollars per seat. | Positive wording and a budget concern can coexist. The suggested reply should address the constraint. |
| Salesperson | Would a smaller pilot help? | Review this before the preceding customer turn, then analyze that customer turn. The pilot question should be absent from its evidence. |
| Customer | My name is Jamie Smith. I can ask procurement on Friday. | Confirm the name, deadline, and redacted contribution preview. Stop capture immediately after “Friday.” |

Record the observed transcript for each line, any changes to negation, price or product name, the delay from finishing the sentence to a visible caption and suggestion, and whether each cited quote supports the finding. Have the reviewer independently rate the reply as useful, misleading, or insufficient evidence. Record any sentiment disagreement separately. Repeat once with microphone permission denied, and once with stop, restart, and capture-page reload. A passing simulation does not establish real-call performance.
