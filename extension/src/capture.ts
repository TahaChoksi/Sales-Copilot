// The backend runs on this computer by default. A hosted backend (behind Cloudflare Access) is set under
// Connection details; Chrome grants access to that one host when the rep saves it.
const LOCAL_API = "http://127.0.0.1:8000";
let API = LOCAL_API;
let WS = "ws://127.0.0.1:8000";
const backendReady = loadBackend();

function backendOrigin(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) return null;
    if (url.protocol === "https:") return url.origin;
    return url.origin === LOCAL_API || url.origin === "http://localhost:8000" ? LOCAL_API : null;
  } catch {
    return null;
  }
}
function useBackend(origin: string): void {
  API = origin;
  WS = origin.replace(/^http/, "ws");
}
async function loadBackend(): Promise<void> {
  try {
    const stored = (await chrome.storage.local.get("backendUrl")).backendUrl;
    const origin = typeof stored === "string" ? backendOrigin(stored) : null;
    if (origin) useBackend(origin);
  } catch {
    // No extension storage (tests): stay on the local backend.
  }
}
// Every request carries the Cloudflare Access login cookie when the backend is hosted.
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  await backendReady;
  return fetch(API + path, {credentials: "include", ...init});
}
const unreachable = () => API === LOCAL_API
  ? "Start the local backend on port 8000, then try again. See Connection details for your extension origin."
  : `Can't reach ${API}. Check the backend address in Connection details, and sign in to it in a Chrome tab.`;
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const form = $<HTMLFormElement>("capture-form");
const statusElement = $("status");
const startButton = $<HTMLButtonElement>("start");
const stopButton = $<HTMLButtonElement>("stop");
const endButton = $<HTMLButtonElement>("end-session");
$("origin").textContent = `Backend capture origin setting: ${location.origin}`;

type Speaker = "customer" | "salesperson" | null;
type WordGap = {start_ms: number; end_ms: number; duration_ms: number};
type RecordEvent = {
  reviewed_text: string | null;
  segment: {source_id: string; segment_id: string; text: string; review_required: boolean; speaker: Speaker};
  gaps: WordGap[];
  turn: {turn_id: string; text: string; speaker: Speaker;
    analysis: {recommendation: {suggested_response: string; supporting_facts: string[]} | null}} | null;
};
type AudioLabel = "Meeting tab" | "Microphone";
type Source = {stream: MediaStream; socket: WebSocket; context?: AudioContext;
  label: AudioLabel;
  playback?: AudioContext;
  worklet?: AudioWorkletNode; source?: MediaStreamAudioSourceNode; stopped: Promise<boolean>;
  finish: (confirmed: boolean) => void; flushed?: () => void; sent: number; acknowledgedMs: number};
const sources: Source[] = [];
let sessionId: string | null = null;
let stopping = false;
let captureError: string | null = null;

function meetingKey(): string {
  const query = new URLSearchParams(location.search);
  return "meeting:" + query.get("tab") + ":" + (query.get("meeting") || "");
}

function meetingTabId(): number {
  return Number(new URLSearchParams(location.search).get("tab"));
}

async function attachSession(id: string): Promise<void> {
  sessionId = id;
  $<HTMLAnchorElement>("workspace-link").href = API + "/coach?session=" + encodeURIComponent(id);
  try {
    await chrome.sidePanel.setOptions({tabId: meetingTabId(), enabled: true,
      path: "panel.html?session=" + encodeURIComponent(id) + "&backend=" + encodeURIComponent(API)});
    $<HTMLButtonElement>("panel").disabled = false;
  } catch {
    $<HTMLButtonElement>("panel").disabled = true;
    $("readiness").textContent += " Open the workspace to view coaching; the Meet panel is unavailable.";
  }
}

async function restoreSession(): Promise<void> {
  const key = meetingKey();
  const id = (await chrome.storage.session.get(key))[key];
  if (typeof id !== "string") return;
  await backendReady;
  const path = "/api/v1/sessions/" + encodeURIComponent(id);
  const response = await call(path, {signal: AbortSignal.timeout(5000)});
  if (response.status === 404) { await chrome.storage.session.remove(key); return; }
  if (!response.ok) throw Error("Cannot restore the previous session.");
  const session = await response.json();
  if (session.status !== "active") { await chrome.storage.session.remove(key); return; }
  const history = await call(path + "/transcripts", {signal: AbortSignal.timeout(5000)});
  if (!history.ok) throw Error("Cannot restore the review queue.");
  await attachSession(id);
  $<HTMLInputElement>("product").value = session.product.name;
  $<HTMLTextAreaElement>("facts").value = session.product.facts.join("\n");
  $<HTMLInputElement>("product").disabled = $<HTMLTextAreaElement>("facts").disabled = true;
  for (const record of (await history.json()).segments) {
    if (record.segment.is_final) showTranscript(record, "Saved turn");
  }
  endButton.disabled = false;
  statusElement.textContent = "Previous session restored. Review pending turns or start capture again.";
}

async function checkReadiness(): Promise<void> {
  const query = new URLSearchParams({provider: $<HTMLSelectElement>("provider").value,
    extension_origin: location.origin});
  let response;
  try { response = await call("/api/v2/capture/readiness?" + query, {signal: AbortSignal.timeout(5000)}); }
  catch { throw Error(unreachable()); }
  if (!response.ok) throw Error(response.status === 403 ? unreachable() : "Update and restart the backend, then retry capture.");
  const {blockers, warnings} = await response.json();
  $("readiness").textContent = warnings.join(" ");
  if (blockers.length) throw Error(blockers.join(" "));
}

function append(id: string, text: string): void {
  const item = document.createElement("li");
  item.textContent = text; // Transcript and product facts never become HTML.
  $(id).append(item);
}

async function post(path: string, data: unknown = {}, timeoutMs = 10000): Promise<Record<string, unknown>> {
  const response = await call(path, {method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify(data), signal: AbortSignal.timeout(timeoutMs)});
  if (!response.ok) {
    const detail = (await response.json()).detail;
    throw new Error(typeof detail === "string" ? detail : "Check the submitted session or product fields.");
  }
  return await response.json() as Record<string, unknown>;
}

function showTranscript(data: RecordEvent, label: string): void {
  const item = document.createElement("li");
  const heading = document.createElement("strong");
  const transcript = document.createElement("p");
  const isScribe = data.segment.segment_id.startsWith("scribe-");
  function display({turn, reviewed_text}: RecordEvent) {
    let status = "Needs review";
    if (turn) status = reviewed_text != null ? "Confirmed" : "Processed automatically";
    heading.textContent = [label, (turn?.speaker ?? data.segment.speaker) || "Unknown speaker",
      status].join(" · ");
    transcript.textContent = turn?.text ?? data.segment.text;
    const advice = isScribe ? null : turn?.analysis?.recommendation;
    if (advice) transcript.textContent += "\n\nSuggestion: " + advice.suggested_response
      + advice.supporting_facts.map(fact => "\nSupplied fact: " + fact).join("");
  }
  display(data);
  item.append(heading, transcript);
  if (!data.turn && sessionId) {
    const reviewSessionId = sessionId;
    const editor = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Review turn";
    const labelElement = document.createElement("label");
    labelElement.textContent = "Check or correct this transcript before analysis";
    const input = document.createElement("textarea");
    input.value = data.segment.text; input.maxLength = 2000;
    labelElement.append(input);
    const speakerLabel = document.createElement("label");
    speakerLabel.textContent = "Confirmed speaker";
    const speakerSelect = document.createElement("select");
    for (const [value, name] of [["", "Choose speaker"], ["customer", "Customer"], ["salesperson", "Salesperson"]]) {
      const option = document.createElement("option"); option.value = value; option.textContent = name;
      speakerSelect.append(option);
    }
    speakerSelect.value = data.segment.speaker ?? ""; speakerLabel.append(speakerSelect);
    const button = document.createElement("button");
    button.type = "button"; button.className = "review"; button.textContent = "Use reviewed transcript";
    button.onclick = () => {
      if (!input.value.trim() || !speakerSelect.value) { statusElement.textContent = "Confirm both the words and speaker before analysis."; return; }
      button.disabled = true;
      void post(`/api/v1/sessions/${reviewSessionId}/transcripts/review`, {
        source_id: data.segment.source_id, segment_id: data.segment.segment_id,
        text: input.value, speaker: speakerSelect.value,
      }).then((record) => {
        const reviewed = record as unknown as RecordEvent;
        display(reviewed);
        editor.hidden = true;
        if (isScribe && reviewed.turn && speakerSelect.value === "customer") {
          const coaching = document.createElement("p");
          coaching.textContent = "Getting coaching…";
          item.append(coaching);
          void post(`/api/v2/sessions/${reviewSessionId}/analysis`,
            {turn_id: reviewed.turn.turn_id}, 100000).then(result => {
            const advice = result.advice as {suggested_reply: string | null; findings: {quote: string}[]};
            coaching.textContent = (advice.suggested_reply || "No suggested reply.")
              + advice.findings.map(f => "\nEvidence: " + f.quote).join("");
          }).catch(() => { coaching.textContent = "Model coaching unavailable. Retry this turn in the workspace."; });
        }
      }).catch(() => { button.disabled = false; statusElement.textContent = "Review could not be applied. The session may have ended or this transcript was already analysed."; });
    };
    editor.append(summary, labelElement, speakerLabel, button); item.append(editor);
  }
  $("empty-transcript").hidden = true;
  $("transcripts").append(item);
  for (const gap of data.gaps) append("pauses", `${label}: estimated word gap ${gap.duration_ms} ms (${gap.start_ms}–${gap.end_ms} ms).`);
}

function fail(message: string): void {
  captureError = message;
  statusElement.textContent = message;
  void stopCapture();
}

function sourceStatus(label: AudioLabel, text: string): void {
  $(label === "Microphone" ? "level-mic" : "level-tab").textContent = text;
}

async function connectSource(stream: MediaStream, role: Speaker, label: AudioLabel, playback?: AudioContext): Promise<void> {
  const scribe = $<HTMLSelectElement>("provider").value === "scribe";
  const path = scribe ? `/api/v2/sessions/${sessionId}/scribe` : `/api/v1/sessions/${sessionId}/audio`;
  const socket = new WebSocket(WS + path);
  const partial = $(label === "Microphone" ? "partial-mic" : "partial-tab");
  let finish!: (confirmed: boolean) => void;
  const stopped = new Promise<boolean>((resolve) => { finish = resolve; });
  sourceStatus(label, "Connecting…");
  const source: Source = {stream, socket, stopped, finish, playback, label, sent: 0, acknowledgedMs: 0};
  sources.push(source);
  const ready = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("The local transcription service did not become ready.")), 15000);
    socket.onopen = () => socket.send(JSON.stringify({type: "start", source_id: crypto.randomUUID(),
      speaker: role, sample_rate: 16000, consent_confirmed: true,
      enable_coaching: $<HTMLInputElement>("coaching").checked}));
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data as string);
      if (message.type === "audio_ready") { clearTimeout(timeout); resolve(); }
      if (message.type === "audio_ack") {
        const received = message.received_ms as number;
        if (Math.floor(received / 1000) !== Math.floor(source.acknowledgedMs / 1000)) {
          sourceStatus(label, `Streaming · ${Math.floor(received / 1000)}s sent`);
        }
        source.acknowledgedMs = received;
      }
      if (message.type === "partial_transcript") partial.textContent = message.text ? label + " · " + message.text : "";
      if (message.type === "transcript_processed") {
        partial.textContent = "";
        showTranscript(message.data as RecordEvent, label);
      }
      if (message.type === "audio_pause") {
        const data = message.data as WordGap;
        append("pauses", `${label}: measured low-energy interval ${data.duration_ms} ms (${data.start_ms}–${data.end_ms} ms).`);
      }
      if (message.type === "audio_stopped") source.finish(true);
      if (message.type === "error") {
        clearTimeout(timeout);
        const recovery: Record<string, string> = {
          scribe_auth_error: "Check the ElevenLabs key and its speech recognition permissions.",
          scribe_quota_exceeded: "Check your ElevenLabs quota or switch to local transcription.",
          scribe_rate_limited: "ElevenLabs is rate limiting capture. Wait before restarting.",
          scribe_unaccepted_terms: "Review Scribe terms in the ElevenLabs dashboard.",
          scribe_session_time_limit_exceeded: "Scribe reached its session limit. Resume with a new stream.",
        };
        const error = new Error(recovery[message.code] || `Audio service: ${String(message.code)}. Review capture and retry.`);
        reject(error);
        if (!stopping && sources.includes(source)) fail(error.message);
      }
    };
    socket.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("Cannot connect to the local audio service. Check the server and extension origin setting."));
      if (!stopping && sources.includes(source)) fail("Audio connection failed. Capture stopped.");
    };
    socket.onclose = () => {
      clearTimeout(timeout);
      if (sources.includes(source)) partial.textContent = "";
      source.finish(false);
      reject(new Error("Audio service closed before becoming ready."));
      if (!stopping && sources.includes(source)) fail("Audio connection closed unexpectedly. Capture stopped; pending audio may be incomplete.");
    };
  });
  await ready;
  if (stopping || captureError) throw new Error("Capture startup was interrupted.");
  const context = new AudioContext({sampleRate: 16000});
  source.context = context;
  if (context.sampleRate !== 16000) throw new Error("This browser did not provide the required 16 kHz audio context.");
  await context.audioWorklet.addModule("build/pcm-worklet.js");
  const input = context.createMediaStreamSource(stream);
  const worklet = new AudioWorkletNode(context, "pcm-capture");
  source.source = input; source.worklet = worklet;
  worklet.port.onmessage = (event) => {
    if (!(event.data instanceof ArrayBuffer)) { source.flushed?.(); return; }
    if (socket.readyState !== WebSocket.OPEN) { fail("Audio connection lost. Capture stopped."); return; }
    if (!stopping && (socket.bufferedAmount > 512000 || source.sent * 100 - source.acknowledgedMs > 5000)) {
      fail("Transcription cannot keep up. Capture stopped rather than dropping audio silently."); return;
    }
    socket.send(event.data); source.sent++;
  };
  input.connect(worklet);
  const silent = context.createGain(); silent.gain.value = 0;
  worklet.connect(silent).connect(context.destination);
  for (const track of stream.getTracks()) track.onended = () => fail("An audio source ended. Capture stopped.");
  await context.resume();
  if (context.state !== "running") throw new Error(`${label} audio could not start. Restart capture in Chrome.`);
}

async function stopCapture(): Promise<void> {
  if (stopping) return;
  stopping = true; stopButton.disabled = true;
  statusElement.textContent = captureError ?? "Stopping capture and finishing buffered speech…";
  await Promise.all(sources.map(async (source) => {
    if (source.worklet && source.context?.state === "running") {
      const flushed = new Promise<void>((resolve) => { source.flushed = resolve; });
      source.worklet.port.postMessage({type: "flush"});
      const didFlush = await Promise.race([flushed.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000))]);
      if (!didFlush) captureError = "Audio stopped, but the final partial frame could not be confirmed. Review the last transcript.";
    }
    source.stream.getTracks().forEach((track) => track.stop());
    if (source.context && source.context.state !== "closed") await source.context.close();
    if (source.playback && source.playback.state !== "closed") await source.playback.close();
    if (source.socket.readyState === WebSocket.OPEN) {
      source.socket.send(JSON.stringify({type: "stop"}));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 30000); });
      const confirmed = await Promise.race([source.stopped, deadline]);
      clearTimeout(timer);
      if (!confirmed) captureError ??= "Final transcription was not confirmed. Review the last transcript.";
    } else {
      captureError ??= "Final transcription was not confirmed. Review the last transcript.";
    }
    source.socket.close();
    sourceStatus(source.label, `Stopped · ${Math.floor(source.acknowledgedMs / 1000)}s sent`);
  }));
  sources.length = 0;
  form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input,select,textarea")
    .forEach((input) => { input.disabled = Boolean(sessionId) && ["product", "facts"].includes(input.id); });
  $<HTMLInputElement>("consent").checked = false;
  endButton.disabled = !sessionId;
  startButton.disabled = false; stopping = false;
  statusElement.textContent = captureError ?? "Audio stopped. Review transcripts, then end the session. History remains in memory until the server restarts.";
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  void (async () => {
    startButton.disabled = true; captureError = null;
    endButton.disabled = true;
    statusElement.textContent = "Requesting audio access…";
    let tabStream: MediaStream | undefined;
    let microphone: MediaStream | undefined;
    let playback: AudioContext | undefined;
    try {
      if (!$<HTMLInputElement>("consent").checked) throw new Error("Confirm participant agreement first.");
      form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input,select,textarea")
        .forEach((input) => { input.disabled = true; });
      await checkReadiness();
      const tabId = meetingTabId();
      const current = await chrome.tabs.getCurrent();
      if (!Number.isInteger(tabId) || tabId <= 0 || !current.id) throw new Error("Open capture by clicking the extension on the Google Meet tab.");
      const id = await chrome.tabCapture.getMediaStreamId({targetTabId: tabId, consumerTabId: current.id});
      tabStream = await navigator.mediaDevices.getUserMedia({video: false,
        audio: {mandatory: {chromeMediaSource: "tab", chromeMediaSourceId: id}} as MediaTrackConstraints});
      if (!tabStream.getAudioTracks().length) throw new Error("The selected tab has no audio track.");
      // Restore call playback immediately, before any microphone permission prompt.
      playback = new AudioContext();
      playback.createMediaStreamSource(tabStream).connect(playback.destination);
      await playback.resume();
      if ($<HTMLInputElement>("microphone").checked) microphone = await navigator.mediaDevices.getUserMedia({
        video: false, audio: {echoCancellation: true, noiseSuppression: false, autoGainControl: false},
      });
      const facts = $<HTMLTextAreaElement>("facts").value.split("\n").map((fact) => fact.trim()).filter(Boolean);
      if (!sessionId) {
        const session = await post("/api/v1/sessions", {product: {name: $<HTMLInputElement>("product").value, facts}});
        const id = session.session_id as string;
        await chrome.storage.session.set({[meetingKey()]: id});
        $("transcripts").replaceChildren();
        $("pauses").replaceChildren();
        $("empty-transcript").hidden = false;
        await attachSession(id);
      }
      const role = $<HTMLSelectElement>("remote-role").value as Speaker | "";
      if (!microphone) sourceStatus("Microphone", "Off · your voice is excluded");
      await connectSource(tabStream, role || null, "Meeting tab", playback);
      if (microphone) await connectSource(microphone, "salesperson", "Microphone");
      if (stopping || captureError) throw new Error("Capture startup was interrupted.");
      form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input,select,textarea")
        .forEach((input) => { input.disabled = true; });
      stopButton.disabled = false;
      statusElement.textContent = "Capture is running. Keep this tab open while you are in Meet.";
    } catch (error) {
      tabStream?.getTracks().forEach((track) => track.stop());
      microphone?.getTracks().forEach((track) => track.stop());
      if (playback && playback.state !== "closed") await playback.close();
      captureError = error instanceof DOMException && error.name === "NotAllowedError"
        ? "Audio permission was denied. Allow the requested source in Chrome or turn off the microphone and retry."
        : error instanceof Error ? error.message : "Capture failed.";
      await stopCapture();
    }
  })();
});
stopButton.addEventListener("click", () => { void stopCapture(); });
endButton.addEventListener("click", () => { void endSession(false); });
// The server refuses to end while final segments await review, unless the rep explicitly finishes without
// them, so a stale tab can't close the review queue either.
async function endSession(discardPendingReviews: boolean): Promise<void> {
  if (!sessionId || sources.length) return;
  endButton.disabled = true;
  let response: Response;
  try {
    response = await call(`/api/v1/sessions/${sessionId}/end`, {method: "POST",
      headers: {"Content-Type": "application/json"}, signal: AbortSignal.timeout(10000),
      body: JSON.stringify({discard_pending_reviews: discardPendingReviews})});
  } catch {
    endButton.disabled = false;
    statusElement.textContent = "Could not end the session. Check the local server.";
    return;
  }
  if (response.status === 409) {
    const detail = (await response.json().catch(() => ({}))).detail;
    if (detail?.code === "pending_reviews") {
      endButton.disabled = false;
      const count = Number(detail.pending);
      const waiting = count === 1 ? "1 final segment still needs" : `${count} final segments still need`;
      if (confirm(`${waiting} review. The last turns can hold the agreed next step.\n\n`
        + "OK: end the session without them. They can't be reviewed afterwards.\n"
        + "Cancel: keep the session open and review them first.")) return endSession(true);
      statusElement.textContent = `${waiting} review. Confirm them here or in the Meet panel, then end the session.`;
      return;
    }
  }
  if (!response.ok) {
    endButton.disabled = false;
    statusElement.textContent = "Could not end the session. Check the local server.";
    return;
  }
  {
    await chrome.storage.session.remove(meetingKey());
    await chrome.sidePanel.setOptions({tabId: meetingTabId(), enabled: false}).catch(() => {});
    $<HTMLButtonElement>("panel").disabled = true;
    sessionId = null;
    $<HTMLInputElement>("product").disabled = false; $<HTMLTextAreaElement>("facts").disabled = false;
    document.querySelectorAll<HTMLButtonElement>(".review").forEach((button) => { button.disabled = true; });
    statusElement.textContent = "Session ended. You can start a new capture session.";
  }
}
window.addEventListener("pagehide", () => {
  // Closing the page stops devices immediately. An abrupt close cannot reliably
  // finish a final transcript or end the session; use the Stop button normally.
  for (const source of sources) { source.stream.getTracks().forEach((track) => track.stop()); source.socket.close(); }
});

$("panel").addEventListener("click", () => {
  void chrome.sidePanel.open({tabId: meetingTabId()}).catch(() => {
    statusElement.textContent = "Could not open the Meet panel. Open the workspace to review coaching.";
  });
});

window.addEventListener("DOMContentLoaded", () => {
  startButton.disabled = true;
  void restoreSession().then(() => { startButton.disabled = false; }).catch(() => {
    statusElement.textContent = "Could not restore the previous session. Start the backend and reload this page.";
  });
});

// Pre-call check: transcription and coaching are reported separately, and coaching is proven by an actual
// suggestion on a fictional call rather than by a model listing.
const PROVIDER_NAMES: Record<string, string> = {claude: "Claude", ollama: "Ollama"};
async function preCallCheck(): Promise<void> {
  const button = $<HTMLButtonElement>("precheck");
  button.disabled = true;
  $("precheck-results").hidden = false;
  $("check-transcription").textContent = $("check-coaching").textContent = "Checking…";
  $("flow-audio").textContent = $("flow-text").textContent = "";
  try {
    const query = new URLSearchParams({provider: $<HTMLSelectElement>("provider").value, extension_origin: location.origin});
    const response = await call("/api/v2/capture/readiness?" + query, {signal: AbortSignal.timeout(5000)});
    if (!response.ok) throw Error(response.status === 403 ? unreachable() : "Update and restart the backend, then run the check again.");
    const ready = await response.json();
    $("check-transcription").textContent = ready.transcription.ready ? "Ready." : "Not ready. " + ready.transcription.problems.join(" ");
    $("flow-audio").textContent = ready.data_flow.audio;
    $("flow-text").textContent = ready.data_flow.reviewed_text_and_facts.join(", or if unavailable, ");
    if (!ready.coaching.ready) {
      $("check-coaching").textContent = "Not ready. " + ready.coaching.problems.join(" ");
      return;
    }
    $("check-coaching").textContent = "Asking for a suggestion on a fictional customer line…";
    const check = await call("/api/v2/coaching/check", {method: "POST", signal: AbortSignal.timeout(100000)});
    const sample = await check.json().catch(() => ({}));
    if (!check.ok) {
      $("check-coaching").textContent = "Not ready. " + (typeof sample.detail === "string" ? sample.detail : "The coaching check failed.");
      return;
    }
    const notes = ready.coaching.problems.length ? " Note: " + ready.coaching.problems.join(" ") : "";
    $("check-coaching").textContent = `Ready. ${PROVIDER_NAMES[sample.provider] ?? sample.provider} (${sample.model}) `
      + `answered in ${sample.seconds} s. Customer: “${sample.customer}” Suggested reply: `
      + (sample.suggested_reply ? `“${sample.suggested_reply}”` : "none (not enough evidence)")
      + (sample.reply_replaced ? " The model's own reply promised something not in the facts, so it was replaced." : "")
      + notes;
  } catch (error) {
    $("check-transcription").textContent = error instanceof Error && error.name !== "TimeoutError" && !(error instanceof TypeError)
      ? error.message : unreachable();
    $("check-coaching").textContent = "";
  } finally {
    button.disabled = false;
  }
}
$("precheck").addEventListener("click", () => { void preCallCheck(); });

// Backend address setting. A hosted address needs Chrome's permission for that one host, and the rep must
// sign in to it once in a normal tab so Chrome holds the Cloudflare Access login cookie.
function showBackend(): void {
  $<HTMLInputElement>("backend-url").value = API;
  const signIn = $<HTMLAnchorElement>("backend-signin");
  signIn.hidden = API === LOCAL_API;
  signIn.href = API + "/";
  if (!sessionId) $<HTMLAnchorElement>("workspace-link").href = API + "/";
}
$("backend-form").addEventListener("submit", event => {
  event.preventDefault();
  void (async () => {
    const status = $("backend-status");
    const origin = backendOrigin($<HTMLInputElement>("backend-url").value);
    if (!origin) {
      status.textContent = "Enter an https address such as https://copilot.example.com, or http://127.0.0.1:8000.";
      return;
    }
    if (sessionId || sources.length) {
      status.textContent = "End the current session before changing the backend.";
      return;
    }
    // Asked from the click, so Chrome shows its permission prompt for this host only.
    if (origin !== LOCAL_API && !await chrome.permissions.request({origins: [origin + "/*"]})) {
      status.textContent = "Chrome didn't allow access to " + origin + ", so the address wasn't changed.";
      return;
    }
    await chrome.storage.local.set({backendUrl: origin});
    useBackend(origin);
    showBackend();
    status.textContent = origin === LOCAL_API ? "Using the backend on this computer."
      : "Saved. Sign in once with the link below, then run the pre-call check.";
  })();
});
void backendReady.then(showBackend);
