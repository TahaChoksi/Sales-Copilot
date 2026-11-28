# Model coaching setup

Run the API on the loopback address. The server keeps sessions, reviewed turns, and generated suggestions in memory. The default workspace at `/` accepts typed turns, so you can try coaching before connecting a microphone. Open `/baseline` for the original rules and benchmark workspace.

## Coaching

Install and run Ollama locally, pull a chat model that supports structured output, and set the model name before starting the workspace. For example, with Ollama running and the project's Python environment installed:

```sh
ollama pull qwen2.5:7b
export SALES_COPILOT_LLM_MODEL=qwen2.5:7b
./start-workspace.sh
```

Open <http://127.0.0.1:8000/>. Start a session with checked product facts. Add a salesperson turn and a customer turn, then select **Analyze turn**. The server sends the selected customer turn and up to eleven preceding turns in entry or review order to Ollama on port 11434. It verifies that each cited quote occurs in the cited customer turn. A person still needs to judge whether a finding or suggested reply is supported. Reviewing captured segments in speaking order preserves conversation context.

## Scribe capture

1. Set `ELEVENLABS_API_KEY` in the backend environment. Use a key authorized for realtime speech recognition. The key stays on the backend.
2. Run `npm ci --prefix extension` and `npm run build --prefix extension`. Load the unpacked `extension/` directory in Chrome and set `SALES_COPILOT_EXTENSION_ORIGIN` to its exact `chrome-extension://...` origin before launching the backend. Scribe uses the WebSocket client installed by the existing Uvicorn standard extra and requires websockets 14 or newer.
3. Optionally set `SALES_COPILOT_KEYTERMS` to comma-separated product names or acronyms. ElevenLabs bills keyterm prompting separately. Keep within the provider's vocabulary limits.
4. Open the extension on the Meet tab, select **ElevenLabs Scribe Live**, confirm participant agreement for cloud transcription, and start capture. Audio from the selected tab and optional mic streams to ElevenLabs on separate connections. Provider retention depends on the ElevenLabs account settings.
5. Partial captions appear during capture. On a committed segment the backend waits for timing and PII redaction. Confirm the speaker and words to request model coaching on customer turns. For a mixed meeting tab, the reviewer assigns the role. Stop capture and review the remaining segments before ending the session.
6. Open the workspace link in the extension to inspect evidence and contribute reviewed feedback. The endpoint uses source-relative timestamps for captured turns. Typed turns have no audio clock.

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

After analysis, expand **Contribute a training example**. Review the excerpt, suggested reply, correction, and use case, remove identifying details in each, then explicitly confirm permission for training. For unedited Scribe text, the form starts with the provider's PII-redacted excerpt. If recognition was corrected, enter a fresh reviewed excerpt. Read every field, including generated replies, before saving. The database retains these edited fields, consent flag, reference IDs, model name, and save time. Repeated submissions with the same ID and content are idempotent. Training and evaluation can later split by session ID. Fine-tuning and centralized collection are future work.

## API

| Method | Path | Behavior |
|---|---|---|
| WS | `/api/v2/sessions/{id}/scribe` | Same start, PCM frames, and stop sequence as local capture. Adds replaceable partial captions and provider-redacted text on final segments. |
| POST | `/api/v2/sessions/{id}/analysis` | Accepts a reviewed customer turn ID. Returns model name, cited findings, suggested reply, sentiment status, and available source timing. |
| POST | `/api/v2/sessions/{id}/examples` | Saves one edited, explicitly authorized example to the configured local database. |

For an initial live check, use a fictional one-to-one call, speak a product name and a made-up personal name, stop mid-phrase, then inspect the final transcript, quote timing, redacted preview, and suggested reply.
