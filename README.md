# Sales Co-Pilot

A local sales-coaching prototype for course and software conversations. The FastAPI backend uses transcript evidence and supplied product facts to suggest responses. The optional Chrome extension captures meeting audio for local transcription.

- [Run the backend and explore the API](backend/README.md)
- [Set up Google Meet audio capture](backend/VOICE.md)
- [Inspect the buying-signal benchmarks](ml/evaluation/README.md)
- [Compare the offline trained classifier with the live rules](ml/signal_classifier/README.md)
- [Contribute a blind review using fictional customer turns](ml/signal_classifier/REVIEW.md)

## Local testing workspace

From this checkout run `./start-workspace.sh` and open <http://127.0.0.1:8000/>.
Choose **Try sample conversation** for a populated coaching session. Use **Voice
& review** to try transcript correction, or open the workspace from the Chrome
capture extension for a real session. **Model evaluation** shows the saved
comparison and accepts fictional turns with your own labels. Install the
optional ML dependencies (`python -m pip install -e '.[ml]'`) to rerun it.
Session history lasts for the lifetime of the local server. The session URL
reopens the same conversation while that server is running.
