# Pitch Lens

A local sales coaching workspace for course and software conversations. The model workflow streams authorized meeting audio to ElevenLabs Scribe, analyzes reviewed turns with an Ollama model, and optionally classifies customer sentiment on-device.

[Set up Scribe, coaching, sentiment, and opt-in examples](backend/MODELS.md)

- [Run the backend and explore the API](backend/README.md)
- [Connect agents over MCP, ground coaching in product docs, and update the CRM after each call](backend/INTEGRATIONS.md)
- [Set up Google Meet audio capture](backend/VOICE.md)
- [Host the backend on Cloudflare for pilot users](deploy/cloudflare/DEPLOY.md)
- [Inspect the buying-signal benchmarks](ml/evaluation/README.md)
- [Compare the offline trained classifier with the live rules](ml/signal_classifier/README.md)
- [Contribute a blind review using fictional customer turns](ml/signal_classifier/REVIEW.md)

## Local testing workspace

From this checkout run `./start-workspace.sh` and open <http://127.0.0.1:8000/>.
Start a session, add customer and salesperson turns, and select **Analyze turn**. For the existing rules demo and benchmark tools, open **Rule-based workspace**. Sessions and model responses are saved in `.sessions/sessions.sqlite`, so they survive restarts. See [Keep sessions across restarts](backend/README.md#keep-sessions-across-restarts).
