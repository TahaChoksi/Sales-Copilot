# Google Meet capture harness

User-started, English-first audio capture for the local Pitch Lens backend.
It captures the selected meeting tab and optionally the salesperson's microphone;
it does not capture video frames or identify individual remote participants.

For the default ElevenLabs workflow, follow the [model setup](../backend/MODELS.md). Audio is forwarded to ElevenLabs by the local backend after participant agreement.

For the local Whisper workflow, see [backend/VOICE.md](../backend/VOICE.md) for installation, the exact extension
Origin configuration, controls, privacy boundaries and verification limitations.

```bash
npm ci --prefix extension
npm run typecheck --prefix extension
npm run build --prefix extension
npm test --prefix extension
```

Run commands from the repository root. Load `extension/` as an unpacked Chrome
extension after building. Source is under `src/`; generated `build/` and
`node_modules/` are ignored. The manifest requests `activeTab`, `tabCapture`, `sidePanel`, `storage`, and access to the loopback backend. A hosted backend is set under **Connection details** on the capture page; Chrome then asks for access to that one https host, and requests carry its Cloudflare Access login (see [deploy/cloudflare/DEPLOY.md](../deploy/cloudflare/DEPLOY.md)). The manifest's public `key` fixes the extension ID at `mfcghmnghikncpigfmgnlficihainoli` for every install, so set `SALES_COPILOT_EXTENSION_ORIGIN=chrome-extension://mfcghmnghikncpigfmgnlficihainoli` for a local backend too. Chrome session storage holds the active session ID keyed by Meet tab and meeting path. Transcript text stays out of extension storage. The compact side panel is scoped to the selected Meet tab.

On Windows, after configuring your provider and extension origin in PowerShell,
start the backend from the repository root with
`.\.venv\Scripts\python.exe -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000`.
Reload the unpacked extension in Chrome after rebuilding.

Open the extension from the Meet tab. To include your side of the call, select
**Include my microphone** before starting. Agree to audio processing, start
capture, and keep the capture tab open. The stream counters show audio accepted
by the local backend, including silence. Scribe can display draft captions, and
both providers add finalized turns to the call transcript for review. Use
**Stop capture** to finish buffered speech before closing the tab. The
transcript is held in the backend session's memory until the server restarts.

If the audio connection drops mid-call, the capture page reconnects to the same
session on its own, waiting 1, 2, 4, 8 then 15 seconds between tries, and says
how much audio was missed; audio is not queued while disconnected. It stops
capture instead, with the reason, when the server ended the session or refused
the stream (close code 1008 or 1009), after five failed tries, or once you stop
capture. With a hosted backend, a missing Chrome permission for its host or a
missing or expired Cloudflare Access login is reported as such, with the step
to fix it.
