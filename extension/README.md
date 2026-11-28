# Google Meet capture harness

User-started, English-first audio capture for the local Sales Copilot backend.
It captures the selected meeting tab and optionally the salesperson's microphone;
it does not capture video frames or identify individual remote participants.

For the default ElevenLabs workflow, follow the [model setup](../backend/MODELS.md). Audio is forwarded to ElevenLabs by the local backend after participant agreement.

For the local Whisper workflow, see [backend/VOICE.md](../backend/VOICE.md) for installation, the exact extension
Origin configuration, controls, privacy boundaries and verification limitations.

```bash
npm ci --prefix extension
npm run build --prefix extension
npm test --prefix extension
```

Run commands from the repository root. Load `extension/` as an unpacked Chrome
extension after building. Source is under `src/`; generated `build/` and
`node_modules/` are ignored. The manifest requests `activeTab`, `tabCapture`, `sidePanel`, `storage`, and access to the loopback backend. Chrome session storage holds the active session ID keyed by Meet tab and meeting path. Transcript text stays out of extension storage. The compact side panel is scoped to the selected Meet tab.
