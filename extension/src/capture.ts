// The backend runs on this computer by default. A hosted backend (behind Cloudflare Access) is set under
// Change address; Chrome grants access to that one host when the rep saves it.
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
// A hosted backend sits behind Cloudflare Access. Without Chrome's permission for its host, or with the Access login
// missing or expired, requests fail in ways that look like an outage; these errors say what to do instead.
class AccessError extends Error {}
const permissionMessage = () => `Chrome hasn't allowed this extension to reach ${new URL(API).host}. `
  + "Open Change address, select Save address and choose Allow when Chrome asks.";
const signInMessage = () => `Your Cloudflare Access sign-in for ${new URL(API).host} is missing or has expired. `
  + `Select Sign in to Pitch Lens under Change address (or open ${API}/ in a Chrome tab), sign in, then try again.`;
// Access answers a missing or expired login with a redirect to its login page (opaque, since requests don't follow
// it), a 401 or 403, or that page's HTML, where the API always answers JSON.
function signInNeeded(response: Response, origin: string): boolean {
  if (response.type === "opaqueredirect" || response.status === 401 || response.status === 403) return true;
  if (response.redirected && response.url && !response.url.startsWith(origin + "/")) return true;
  return /text\/html/i.test(response.headers?.get("content-type") ?? "");
}
async function hostAllowed(): Promise<boolean> {
  try { return await chrome.permissions.contains({origins: [API + "/*"]}); }
  catch { return true; } // No permissions API (tests): the request itself says what's wrong.
}
// Every request carries the Cloudflare Access login cookie when the backend is hosted.
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  await backendReady;
  if (API === LOCAL_API) return fetch(API + path, {credentials: "include", ...init});
  if (!await hostAllowed()) throw new AccessError(permissionMessage());
  const response = await fetch(API + path, {credentials: "include", redirect: "manual", ...init});
  if (signInNeeded(response, API)) throw new AccessError(signInMessage());
  return response;
}
const unreachable = () => API === LOCAL_API
  ? "Can't reach Pitch Lens on this computer. Start it on port 8000, or set your hosted address under Change address."
  : `Can't reach ${API}. If it's running, your Cloudflare Access sign-in may have expired: open it in a Chrome tab to sign in, then check again.`;
// The access error's own instructions when there is one, otherwise the fallback.
const explain = (error: unknown, fallback: string) => error instanceof AccessError ? error.message : fallback;
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const form = $<HTMLFormElement>("capture-form");
const statusElement = $("status");
const startButton = $<HTMLButtonElement>("start");
const stopButton = $<HTMLButtonElement>("stop");
const endButton = $<HTMLButtonElement>("end-session");
$("origin").textContent = `For Pitch Lens on this computer, set SALES_COPILOT_EXTENSION_ORIGIN to ${location.origin}`;

// The page's title says where the call is; while capturing, a clock runs beside "The call".
type Phase = "idle" | "starting" | "capturing" | "stopping" | "review" | "ended";
const clock = (ms: number) => { const s = Math.floor(ms / 1000); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
const TITLES: Record<Phase, string> = {idle: "Set up this call", starting: "Starting capture…", capturing: "Capturing",
  stopping: "Finishing the last words…", review: "Review, then end the session", ended: "Session ended"};
let clockTimer: ReturnType<typeof setTimeout> | undefined;
// Once a call starts the setup folds to one line, so the call gets the page.
function summarizeSetup(): void {
  const facts = ($<HTMLTextAreaElement>("facts").value ?? "").split("\n").filter(fact => fact.trim()).length;
  $("summary-text").textContent = [($<HTMLInputElement>("product").value ?? "").trim() || "No product",
    facts === 1 ? "1 fact" : facts + " facts", providerName().split(",")[0],
    $<HTMLInputElement>("microphone").checked ? "With your microphone" : "Meeting tab only"].join(" · ");
}
$("show-setup").addEventListener("click", () => {
  const open = document.body.classList.toggle("setup-open");
  $("show-setup").textContent = open ? "Hide setup" : "Show setup";
  $("show-setup").setAttribute("aria-expanded", String(open));
});
function setPhase(phase: Phase): void {
  if (document.body) document.body.dataset.phase = phase;
  $("phase-title").textContent = TITLES[phase];
  if (phase !== "idle") summarizeSetup();
  updateLiveCard();
  $("live").hidden = phase !== "capturing";
  // In a narrow tab the call moves above the setup when it starts (capture.css); bring it into view.
  if (phase === "starting" && window.matchMedia?.("(max-width: 959px)").matches) {
    window.scrollTo({top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"});
  }
  clearTimeout(clockTimer);
  if (phase !== "capturing") return;
  const started = Date.now();
  const tick = () => {
    const seconds = Math.floor((Date.now() - started) / 1000);
    $("clock").textContent = clock(seconds * 1000);
    clockTimer = setTimeout(tick, 1000 - (Date.now() - started) % 1000);
  };
  tick();
}
// Loudness of each 100 ms frame on a 60 dB scale, so speech fills most of the meter and silence none of it.
function showLevel(label: AudioLabel, frame?: ArrayBuffer): void {
  let level = 0;
  if (frame) {
    const samples = new Int16Array(frame);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    const rms = Math.sqrt(sum / Math.max(samples.length, 1)) / 32768;
    level = Math.max(0, Math.min(1, (20 * Math.log10(rms || 1e-6) + 60) / 54));
  }
  $(label === "Microphone" ? "meter-mic" : "meter-tab").style?.setProperty("--level", level.toFixed(2));
}
const SPEAKER: Record<string, string> = {customer: "Customer", salesperson: "You"};

type Speaker = "customer" | "salesperson" | null;
type WordGap = {start_ms: number; end_ms: number; duration_ms: number};
type RecordEvent = {
  reviewed_text: string | null;
  segment: {source_id: string; segment_id: string; text: string; review_required: boolean; speaker: Speaker;
    start_ms?: number};
  gaps: WordGap[];
  turn: {turn_id: string; text: string; speaker: Speaker;
    analysis: {recommendation: {suggested_response: string; supporting_facts: string[]} | null}} | null;
};
type AudioLabel = "Meeting tab" | "Microphone";
type Source = {stream: MediaStream; socket: WebSocket; context?: AudioContext;
  label: AudioLabel;
  playback?: AudioContext;
  worklet?: AudioWorkletNode; source?: MediaStreamAudioSourceNode; stopped: Promise<boolean>;
  finish: (confirmed: boolean) => void; flushed?: () => void; sent: number; acknowledgedMs: number;
  // Reconnecting: the socket's path and speaker, whether it was ever ready, the try count and pending timer, and the
  // audio missed while disconnected and acknowledged by earlier sockets.
  path: string; role: Speaker; established: boolean; reconnecting: boolean; retries: number;
  retryTimer?: ReturnType<typeof setTimeout>; missedMs: number; carriedMs: number};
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
      path: "panel.html?session=" + encodeURIComponent(id) + "&backend=" + encodeURIComponent(API)
        + "&audio=" + encodeURIComponent($<HTMLSelectElement>("provider").value)});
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
  // The v2 view of the session also carries the coaching already given, so restored lines come back marked.
  const response = await call("/api/v2/sessions/" + encodeURIComponent(id), {signal: AbortSignal.timeout(5000)});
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
  let waiting = 0;
  const coached = (session.coaching_by_turn ?? {}) as Record<string, {advice: Advice}>;
  for (const record of (await history.json()).segments) {
    if (!record.segment.is_final) continue;
    const {item, words} = showTranscript(record, "Restored");
    if (!record.turn) waiting += 1;
    // Lines coached before this page was reopened come back with their evidence, and the newest reply is pinned.
    else if (coached[record.turn.turn_id]) {
      showCoaching(item, words, record.turn, coached[record.turn.turn_id].advice, coachedCount++, record.segment.start_ms ?? 0);
    }
  }
  endButton.disabled = false;
  setPhase("review");
  statusElement.textContent = "Capture stopped · " + (waiting === 0 ? "every line confirmed. End the session when you're done."
    : waiting === 1 ? "1 line to confirm, then end the session." : waiting + " lines to confirm, then end the session.");
}

async function checkReadiness(): Promise<void> {
  const query = new URLSearchParams({provider: $<HTMLSelectElement>("provider").value,
    extension_origin: location.origin});
  let response;
  try { response = await call("/api/v2/capture/readiness?" + query, {signal: AbortSignal.timeout(5000)}); }
  catch (error) { throw Error(explain(error, unreachable())); }
  if (!response.ok) throw Error(response.status === 403 ? unreachable() : "Update and restart the backend, then retry capture.");
  const {blockers, warnings, data_flow} = await response.json();
  $("readiness").textContent = warnings.join(" ");
  $("consent-flow").textContent = consentFlow($<HTMLSelectElement>("provider").value, data_flow?.reviewed_text_and_facts ?? []);
  if (blockers.length) throw Error(blockers.join(" "));
}

// While recording, the page keeps saying who agreed and where the words go, not only on the setup page.
function consentFlow(provider: string, coaches: string[]): string {
  const audio = provider === "local" ? "Audio stays on this computer." : "Meeting audio goes to ElevenLabs Scribe.";
  // Where the words go matters to the rep; the exact model doesn't, so model ids in brackets are left out.
  const named = coaches.map(name => name.replace(/ \([^)]*\)/g, "")).filter(name => !/^Nowhere/.test(name));
  return audio + (named.length ? " Final lines and your facts go to " + named.join(", or if unavailable, ") + " for coaching." : "");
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

function showTranscript(data: RecordEvent, label: string): {item: HTMLElement; words: HTMLElement} {
  const item = document.createElement("li");
  const heading = document.createElement("p");
  const transcript = document.createElement("p");
  heading.className = "who";
  transcript.className = "words";
  const isScribe = data.segment.segment_id.startsWith("scribe-");
  const ruleAdvice = document.createElement("p");
  ruleAdvice.className = "suggestion";
  let adviceShown = false;
  // The same line grammar as the Meet panel: who, when, and a tag only when the line is an exception.
  function display({turn, reviewed_text}: RecordEvent) {
    const speaker = turn?.speaker ?? data.segment.speaker;
    item.className = speaker === "customer" ? "them" : speaker === "salesperson" ? "you" : "unknown";
    const who = (speaker && SPEAKER[speaker]) || (label === "Restored" ? "Unknown speaker" : label);
    const start = data.segment.start_ms;
    const parts: (Node | string)[] = [who];
    if (typeof start === "number") parts.push(" · " + clock(start));
    if (!turn || reviewed_text == null) {
      const tag = document.createElement("span");
      tag.className = turn ? "tag" : "tag is-waiting";
      tag.textContent = turn ? "Auto" : "To confirm";
      parts.push(" · ", tag);
    }
    heading.replaceChildren(...parts);
    transcript.textContent = turn?.text ?? data.segment.text;
    // Local Whisper lines can carry rule-based coaching from the backend.
    const advice = isScribe ? null : turn?.analysis?.recommendation;
    if (advice) {
      ruleAdvice.textContent = "You could say: " + advice.suggested_response
        + advice.supporting_facts.map(fact => "\nFrom your facts: " + fact).join("");
      if (!adviceShown) { adviceShown = true; item.append(ruleAdvice); }
    }
  }
  item.append(heading, transcript);
  display(data);
  if (!data.turn && sessionId) {
    const reviewSessionId = sessionId;
    waiting.set(data.segment.source_id + "/" + data.segment.segment_id, data.segment.start_ms ?? 0);
    updateLiveCard();
    // The panel's question, inline: who said this? One tap answers it; the words are edited only if they're wrong.
    const review = document.createElement("div");
    review.className = "review-turn";
    const ask = document.createElement("p");
    ask.className = "ask";
    ask.textContent = "Who said this?";
    const labelElement = document.createElement("label");
    labelElement.className = "edit-words";
    labelElement.hidden = true;
    const labelText = document.createElement("span");
    labelText.className = "visually-hidden";
    labelText.textContent = "What was said";
    const input = document.createElement("textarea");
    input.value = data.segment.text; input.maxLength = 2000; input.rows = 2;
    input.oninput = () => { transcript.textContent = input.value; };
    labelElement.append(labelText, input);
    const chips = [["customer", "Customer"], ["salesperson", "Me"]].map(([speaker, name]) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = speaker === "customer" ? "chip primary" : "chip";
      chip.textContent = name;
      chip.dataset.speaker = speaker;
      return chip;
    });
    const edit = document.createElement("button");
    edit.type = "button"; edit.className = "quiet"; edit.textContent = "Edit words";
    edit.onclick = () => {
      labelElement.hidden = !labelElement.hidden;
      edit.textContent = labelElement.hidden ? "Edit words" : "Done";
      if (!labelElement.hidden) input.focus?.();
    };
    const row = document.createElement("div");
    row.className = "review-row";
    row.append(ask, ...chips, edit);
    const confirmAs = (speaker: string) => {
      if (!input.value.trim()) { statusElement.textContent = "Add the words before confirming who said them."; return; }
      chips.forEach(chip => { chip.disabled = true; });
      void post(`/api/v1/sessions/${reviewSessionId}/transcripts/review`, {
        source_id: data.segment.source_id, segment_id: data.segment.segment_id,
        text: input.value, speaker,
      }).then((record) => {
        const reviewed = record as unknown as RecordEvent;
        display(reviewed);
        review.hidden = true;
        waiting.delete(data.segment.source_id + "/" + data.segment.segment_id);
        updateLiveCard();
        if (isScribe && reviewed.turn && speaker === "customer") {
          coachLine(item, transcript, reviewed.turn, reviewSessionId, data.segment.start_ms ?? 0);
        }
      }).catch((error: unknown) => {
        chips.forEach(chip => { chip.disabled = false; });
        statusElement.textContent = explain(error,
          "Review could not be applied. The session may have ended or this transcript was already analysed.");
      });
    };
    chips.forEach(chip => { chip.onclick = () => confirmAs(chip.dataset.speaker!); });
    review.append(row, labelElement); item.append(review);
  }
  $("empty-transcript").hidden = true;
  $("transcripts").append(item);
  for (const gap of data.gaps) append("pauses", `${label}: about ${(gap.duration_ms / 1000).toFixed(1)} s of quiet at ${clock(gap.start_ms)}.`);
  return {item, words: transcript};
}

// Coaching for a confirmed customer line, drawn the way the Meet panel draws it: the evidence marked in the line,
// and the reply in the dark card pinned at the top of the call, which always answers the newest coached line.
let latestCoached = -1;
let coachedCount = 0;
let citeCount = 0;
function coachLine(item: HTMLElement, words: HTMLElement, turn: {turn_id: string; text: string}, reviewSessionId: string,
  start: number): void {
  const order = coachedCount++;
  const note = document.createElement("p");
  note.className = "suggestion is-quiet";
  note.textContent = "Getting coaching…";
  item.append(note);
  void post(`/api/v2/sessions/${reviewSessionId}/analysis`, {turn_id: turn.turn_id}, 100000).then(result => {
    showCoaching(item, words, turn, result.advice as Advice, order, start, note);
  }).catch((error: unknown) => {
    note.textContent = explain(error, "Coaching didn't answer. Coach this line again in the Meet panel.");
  });
}
type Advice = {suggested_reply: string | null; findings: SampleFinding[]; reply_parts?: ReplyPart[]};
type ReplyPart = {start: number; end: number; quotes: string[]};
function showCoaching(item: HTMLElement, words: HTMLElement, turn: {text: string}, advice: Advice, order: number,
  start: number, existing?: HTMLElement): void {
    const note = existing ?? document.createElement("p");
    if (!existing) item.append(note);
    // Marks are numbered across the whole call, in the order lines are coached, so no two lines share a number.
    const base = citeCount;
    const {parts, spans} = markText(turn.text, advice.findings, base);
    citeCount += spans.length;
    words.replaceChildren(...parts);
    item.className += " is-coached";
    note.className = "suggestion";
    note.textContent = advice.suggested_reply ? "You could say: " + advice.suggested_reply : "Nothing to suggest for this line.";
    if (order < latestCoached) return;
    latestCoached = order;
    liveStart = start;
    // The pinned card already says this line's reply, so the line doesn't repeat it.
    if (answered) answered.className = answered.className.replace(/ ?is-answered/g, "");
    item.className += " is-answered";
    answered = item;
    const facts = ($<HTMLTextAreaElement>("facts").value ?? "").split("\n");
    const reply = advice.suggested_reply;
    const {parts: replyParts, quoted} = citedParts(reply ?? "", advice.reply_parts ?? [], spans, facts, base);
    if (reply) $("live-reply").replaceChildren(...replyParts);
    else $("live-reply").textContent = "Nothing to suggest for this line. Keep listening.";
    $("live-based").replaceChildren(...(reply && spans.length
      ? ["Based on", ...spans.map(([, f], i) => cite(base + i + 1, KIND_NAMES[f.kind] ? f.kind : "sample"))] : []));
    $("live-fact").hidden = !quoted;
    $("live-copy").hidden = !reply;
    $("live-card").hidden = false;
    updateLiveCard();
}
// The card follows the panel's rules: it names what it is, and when the customer said more since, it says so and
// steps back until that line is confirmed.
const waiting = new Map<string, number>();
let answered: HTMLElement | undefined;
let liveStart = -1;
function updateLiveCard(): void {
  const phase = document.body?.dataset.phase;
  const over = phase === "review" || phase === "ended";
  const newer = [...waiting.values()].filter(start => start > liveStart);
  $("live-label").textContent = over ? "Suggested reply" : "Say next";
  // Once stopped, the last thing they said still counts: the card says so instead of looking finished.
  $("live-stale").textContent = !newer.length ? ""
    : phase === "ended" ? "They also said something at " + clock(Math.min(...newer)) + " that wasn't confirmed."
    : "They said more at " + clock(Math.min(...newer)) + (over ? ". Confirm it below to coach it." : ". Confirm it below to update.");
  $("live-stale").hidden = !newer.length;
  $("live-card").className = "prompter live-card" + (newer.length ? " is-stale" : "");
  $("live-copy").textContent = newer.length ? "Copy anyway" : "Copy";
  $("live-copy").className = newer.length ? "ghost" : "";
}
// The card follows the page's phase wherever it's set, so its label and stale rule can't fall out of step.
if (typeof MutationObserver !== "undefined" && document.body) {
  new MutationObserver(updateLiveCard).observe(document.body, {attributes: true, attributeFilter: ["data-phase"]});
}
$("live-copy").addEventListener("click", () => {
  const button = $<HTMLButtonElement>("live-copy");
  void navigator.clipboard.writeText($("live-reply").textContent || "").then(() => {
    button.textContent = "Copied";
    setTimeout(updateLiveCard, 1600);
  }).catch(() => { button.textContent = "Select the text to copy"; });
});

function fail(message: string): void {
  captureError = message;
  statusElement.textContent = message;
  void stopCapture();
}

function sourceStatus(label: AudioLabel, text: string): void {
  $(label === "Microphone" ? "level-mic" : "level-tab").textContent = text;
}

// A capture socket that drops mid-call reconnects to the same session, with a fresh source ID because the backend
// wants a new one for each continuous stream, backing off 1, 2, 4, 8 then 15 s. Audio recorded while disconnected is
// counted and dropped rather than queued, so memory stays bounded and the transcript's timing stays honest.
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];
// Closes worth retrying: the network or a proxy dropped the connection (1001, 1005, 1006, 1014), or the server
// failed, restarted or asked to try again later (1011, 1012, 1013). Any other close, such as a policy close (1008)
// for a broken rule or an ended session, or a frame too big (1009), stops capture with its reason.
const RETRY_CLOSES = new Set([1001, 1005, 1006, 1011, 1012, 1013, 1014]);
// After these errors the server keeps the session and closes with 1011 or 1013 ("reconnect with a new source_id"),
// so the close that follows is retried instead of ending capture.
const RETRY_ERRORS = new Set([
  "scribe_unavailable", "scribe_disconnected", "scribe_timeout", "scribe_rate_limited",
  "scribe_session_time_limit_exceeded",
]);

function closeMessage(code: number, reason: string): string {
  if (code === 1008 && /session/i.test(reason)) return "This session ended on the server, so capture stopped. Review the call below.";
  if (code === 1008 && /origin/i.test(reason)) {
    return `Pitch Lens refused this extension. Set SALES_COPILOT_EXTENSION_ORIGIN to ${location.origin}, restart it, then start capture again.`;
  }
  if (code === 1008 || code === 1009) {
    return "Pitch Lens refused the audio stream (too much audio at once, or a frame it won't accept). Capture stopped; start it again.";
  }
  return "Audio connection closed unexpectedly. Capture stopped; pending audio may be incomplete.";
}
const connectError = () => API === LOCAL_API
  ? "Cannot connect to the local audio service. Check the server and extension origin setting."
  : `Cannot open the audio connection to ${new URL(API).host}. If your Cloudflare Access sign-in expired, open ${API}/ `
    + "in a Chrome tab to sign in, then start capture again.";
const lostMessage = () => "Lost the connection to Pitch Lens and couldn't reconnect, so capture stopped. "
  + (API === LOCAL_API ? "Check that it's still running, then start capture again."
    : `If your Cloudflare Access sign-in expired, open ${API}/ in a Chrome tab to sign in, then start capture again.`);

async function connectSource(stream: MediaStream, role: Speaker, label: AudioLabel, playback?: AudioContext): Promise<void> {
  const scribe = $<HTMLSelectElement>("provider").value === "scribe";
  const path = scribe ? `/api/v2/sessions/${sessionId}/scribe` : `/api/v1/sessions/${sessionId}/audio`;
  let finish!: (confirmed: boolean) => void;
  const stopped = new Promise<boolean>((resolve) => { finish = resolve; });
  sourceStatus(label, "Connecting…");
  const source: Source = {stream, socket: new WebSocket(WS + path), stopped, finish, playback, label, sent: 0, acknowledgedMs: 0,
    path, role, established: false, reconnecting: false, retries: 0, missedMs: 0, carriedMs: 0};
  sources.push(source);
  await listen(source);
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
    showLevel(label, event.data);
    const socket = source.socket;
    // Disconnected: the frame is dropped and counted. A socket that is closing gets its close event next.
    if (source.reconnecting || socket.readyState !== WebSocket.OPEN) { source.missedMs += 100; return; }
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

// Handles the source's current socket until it is ready; afterwards its close decides whether to reconnect.
function listen(source: Source): Promise<void> {
  const {socket, label} = source;
  const partial = $(label === "Microphone" ? "partial-mic" : "partial-tab");
  source.sent = 0;
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("The local transcription service did not become ready."));
      // A reconnect that never becomes ready counts as a dropped connection.
      if (source.established && socket === source.socket) {
        socket.onclose = socket.onerror = socket.onmessage = null;
        socket.close();
        dropped(source, 1006, "", true);
      }
    }, 15000);
    socket.onopen = () => socket.send(JSON.stringify({type: "start", source_id: crypto.randomUUID(),
      speaker: source.role, sample_rate: 16000, consent_confirmed: true,
      enable_coaching: $<HTMLInputElement>("coaching").checked}));
    socket.onmessage = (event) => {
      if (socket !== source.socket) return;
      const message = JSON.parse(event.data as string);
      if (message.type === "audio_ready") {
        clearTimeout(timeout);
        if (source.reconnecting) reconnected(source);
        source.established = true;
        resolve();
      }
      if (message.type === "audio_ack") {
        const received = message.received_ms as number;
        if (Math.floor(received / 1000) !== Math.floor(source.acknowledgedMs / 1000)) {
          sourceStatus(label, "Listening");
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
        // A passing upstream failure: the close that follows reconnects.
        if (source.established && !stopping && RETRY_ERRORS.has(message.code)) return;
        clearTimeout(timeout);
        const recovery: Record<string, string> = {
          scribe_auth_error: "Check the ElevenLabs key and its speech recognition permissions.",
          scribe_quota_exceeded: "Check your ElevenLabs quota or switch to local transcription.",
          scribe_rate_limited: "ElevenLabs is rate limiting capture. Wait before restarting.",
          scribe_unaccepted_terms: "Review Scribe terms in the ElevenLabs dashboard.",
          scribe_session_time_limit_exceeded: "Scribe reached its session limit. Resume with a new stream.",
          scribe_key_missing: "Set ELEVENLABS_API_KEY on the backend and restart it, then start capture again.",
          scribe_unexpected_response: "Scribe sent a reply Pitch Lens couldn't use. Start capture again; if it repeats, switch to local transcription.",
          audio_frame_too_large: "Pitch Lens refused an audio frame that was too large. Start capture again.",
          audio_rate_exceeded: "Pitch Lens refused audio arriving too fast. Start capture again.",
        };
        const error = new Error(recovery[message.code] || `Audio service: ${String(message.code)}. Review capture and retry.`);
        reject(error);
        if (!stopping && sources.includes(source)) fail(error.message);
      }
    };
    socket.onerror = () => {
      // Once capture is running, the close event that follows decides whether to reconnect.
      if (source.established) return;
      clearTimeout(timeout);
      reject(new Error(connectError()));
      if (!stopping && sources.includes(source)) fail("Audio connection failed. Capture stopped.");
    };
    socket.onclose = (event) => {
      clearTimeout(timeout);
      if (socket !== source.socket) return;
      if (sources.includes(source)) partial.textContent = "";
      reject(new Error("Audio service closed before becoming ready."));
      const code = event?.code ?? 1006;
      const reason = event?.reason ?? "";
      if (source.established) { dropped(source, code, reason, RETRY_CLOSES.has(code)); return; }
      source.finish(false);
      if (!stopping && sources.includes(source)) fail(closeMessage(code, reason));
    };
  });
}

// The current socket of a running source went away: reconnect after a delay, or stop capture and say why.
function dropped(source: Source, code: number, reason: string, retry: boolean): void {
  if (stopping || !sources.includes(source)) { source.finish(false); return; }
  if (!retry || source.retries >= RECONNECT_DELAYS_MS.length) {
    source.reconnecting = false;
    source.finish(false);
    fail(retry ? lostMessage() : closeMessage(code, reason));
    return;
  }
  // "Try again later" (1013) waits at least 5 s.
  const delay = Math.max(RECONNECT_DELAYS_MS[source.retries], code === 1013 ? 5000 : 0);
  source.retries++;
  source.reconnecting = true;
  source.carriedMs += source.acknowledgedMs;
  source.acknowledgedMs = 0;
  sourceStatus(source.label, `Reconnecting · try ${source.retries} of ${RECONNECT_DELAYS_MS.length}`);
  statusElement.textContent = `Lost the connection to Pitch Lens. Reconnecting in ${Math.round(delay / 1000)} s; `
    + "audio until then won't be transcribed.";
  source.retryTimer = setTimeout(() => {
    source.retryTimer = undefined;
    if (stopping || !sources.includes(source)) return;
    source.socket = new WebSocket(WS + source.path);
    // A failed try is handled by its own close or timeout, which schedules the next one.
    listen(source).catch(() => {});
  }, delay);
}

function reconnected(source: Source): void {
  source.reconnecting = false;
  source.retries = 0;
  sourceStatus(source.label, "Listening");
  const missed = Math.round(source.missedMs / 1000);
  source.missedMs = 0;
  statusElement.textContent = "Reconnected. " + (missed
    ? `About ${missed} s of ${source.label.toLowerCase()} audio was missed while disconnected.`
    : "No audio was missed.");
}

async function stopCapture(): Promise<void> {
  if (stopping) return;
  stopping = true; stopButton.disabled = true;
  setPhase("stopping");
  statusElement.textContent = captureError ?? "Stopping capture and finishing buffered speech…";
  await Promise.all(sources.map(async (source) => {
    // Stopped while waiting to reconnect: no new try starts, and a try in flight is closed below.
    clearTimeout(source.retryTimer);
    source.retryTimer = undefined;
    if (source.reconnecting) {
      source.reconnecting = false;
      captureError ??= "Capture stopped while reconnecting, so audio since the connection dropped wasn't transcribed. Review the last lines.";
    }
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
    showLevel(source.label);
    sourceStatus(source.label, "Stopped · " + clock(source.carriedMs + source.acknowledgedMs) + " captured");
  }));
  sources.length = 0;
  form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input,select,textarea")
    .forEach((input) => { input.disabled = Boolean(sessionId) && ["product", "facts"].includes(input.id); });
  $<HTMLInputElement>("consent").checked = false;
  endButton.disabled = !sessionId;
  startButton.disabled = false; stopping = false;
  setPhase(sessionId ? "review" : "idle");
  statusElement.textContent = captureError ?? "Audio stopped. Review the call, then end the session.";
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  void (async () => {
    startButton.disabled = true; captureError = null;
    endButton.disabled = true;
    setPhase("starting");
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
        citeCount = 0;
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
      setPhase("capturing");
      statusElement.textContent = "Capture is running. Keep this tab open while you're in Meet.";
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
$("end-anyway").addEventListener("click", () => { $("end-confirm").hidden = true; void endSession(true); });
$("end-review").addEventListener("click", () => {
  $("end-confirm").hidden = true;
  statusElement.textContent = "Confirm the waiting lines here or in the Meet panel, then end the session.";
  document.querySelector<HTMLElement>(".review-turn")?.scrollIntoView({block: "center"});
});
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
  } catch (error) {
    endButton.disabled = false;
    statusElement.textContent = explain(error, "Could not end the session. Check the local server.");
    return;
  }
  if (response.status === 409) {
    const detail = (await response.json().catch(() => ({}))).detail;
    if (detail?.code === "pending_reviews") {
      endButton.disabled = false;
      const count = Number(detail.pending);
      // Asked on the page, not in a browser dialog: ending without them can't be undone.
      $("end-confirm-text").textContent = (count === 1 ? "1 line still needs" : `${count} lines still need`)
        + " checking. The last lines often hold the agreed next step, and once the session ends they can't be checked.";
      $("end-confirm").hidden = false;
      $("end-review").focus?.();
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
    setPhase("ended");
    statusElement.textContent = "Session ended. You can start a new capture session.";
  }
}
window.addEventListener("pagehide", () => {
  // Closing the page stops devices immediately. An abrupt close cannot reliably
  // finish a final transcript or end the session; use the Stop button normally.
  for (const source of sources) {
    clearTimeout(source.retryTimer);
    source.socket.onclose = null;
    source.stream.getTracks().forEach((track) => track.stop());
    source.socket.close();
  }
});

$("panel").addEventListener("click", () => {
  void chrome.sidePanel.open({tabId: meetingTabId()}).catch(() => {
    statusElement.textContent = "Could not open the Meet panel. Open the workspace to review coaching.";
  });
});

window.addEventListener("DOMContentLoaded", () => {
  startButton.disabled = true;
  void restoreSession().then(() => { startButton.disabled = false; }).catch((error: unknown) => {
    statusElement.textContent = explain(error, "Could not restore the previous session. Start the backend and reload this page.");
  });
});

// When an update changes a card's height in place, ease from the old height to the new one so the lines below glide
// instead of jumping (slow in, slow out). Skipped under reduced motion and where the browser can't animate.
function smoothHeight(element: HTMLElement, update: () => void): void {
  const before = element.offsetHeight;
  update();
  const after = element.offsetHeight;
  if (!before || !after || Math.abs(after - before) < 2 || typeof element.animate !== "function"
    || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  element.animate([{height: before + "px", overflow: "hidden"}, {height: after + "px", overflow: "hidden"}],
    {duration: Math.min(420, 180 + Math.abs(after - before) * 1.5), easing: "cubic-bezier(.22,1,.36,1)"});
}

// Pre-call check: the connection, transcription and coaching are reported separately, and coaching is proven by an
// actual suggestion on a fictional call rather than by a model listing.
const PROVIDER_NAMES: Record<string, string> = {claude: "Claude", ollama: "Ollama"};
type Row = "connection" | "transcription" | "coaching";
function row(name: Row, state: "" | "is-checking" | "is-ok" | "is-fail", text: string): void {
  $("row-" + name).className = state;
  $("check-" + name).textContent = text;
}
// The fictional customer line marked the way the panel marks a real one, with its notes, and the reply in the
// panel's card, the rep's own facts underlined where it quotes them.
type SampleFinding = {kind: string; quote: string; observation?: string};
const KIND_NAMES: Record<string, string> = {goal: "Goal", concern: "Concern", question: "Question", next_step: "Next step"};
function cite(n: number, kind: string): HTMLElement {
  const badge = document.createElement("span");
  badge.className = "cite";
  badge.dataset.kind = kind;
  badge.textContent = String(n);
  return badge;
}
// A customer line with each quoted piece of evidence highlighted and numbered, in the order it was said.
// Numbers start after `base`, so a whole call can share one sequence.
function markText(customer: string, findings: SampleFinding[], base = 0): {parts: (Node | string)[]; spans: [number, SampleFinding][]} {
  const spans: [number, SampleFinding][] = [];
  for (const finding of findings) {
    const at = finding.quote ? customer.indexOf(finding.quote) : -1;
    if (at >= 0 && !spans.some(([start, f]) => at < start + f.quote.length && at + finding.quote.length > start)) spans.push([at, finding]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const parts: (Node | string)[] = [];
  let cursor = 0;
  spans.forEach(([at, finding], index) => {
    const mark = document.createElement("mark");
    mark.dataset.kind = KIND_NAMES[finding.kind] ? finding.kind : "sample";
    mark.dataset.n = String(base + index + 1);
    mark.style.setProperty("--i", String(index));
    mark.textContent = finding.quote;
    parts.push(customer.slice(cursor, at), mark);
    cursor = at + finding.quote.length;
  });
  parts.push(customer.slice(cursor));
  return {parts, spans};
}
// The reply with the rep's approved facts dotted where it quotes them as written.
// The reply with each cited part numbered where it ends, matching the numbers on the customer's words.
function citedParts(reply: string, replyParts: ReplyPart[], spans: [number, SampleFinding][], facts: string[], base = 0
): {parts: (Node | string)[]; quoted: boolean} {
  const out: (Node | string)[] = [];
  let cursor = 0, quoted = false;
  const plain = (text: string) => { const f = factParts(text, facts); quoted ||= f.quoted; return f.parts; };
  replyParts.forEach((part, index) => {
    const ns = part.quotes.map(q => spans.findIndex(([, f]) => f.quote === q)).filter(i => i >= 0);
    if (!ns.length || part.start < cursor) return;
    out.push(...plain(reply.slice(cursor, part.start)));
    const span = document.createElement("span");
    span.className = "part";
    span.dataset.n = ns.map(i => base + i + 1).join(" ");
    span.style.setProperty("--i", String(index));
    const badges = document.createElement("span");
    badges.className = "part-cites";
    badges.setAttribute("aria-label", "answers " + ns.map(i => "their " + (KIND_NAMES[spans[i][1].kind] ?? "point").toLowerCase()
      + ", “" + (spans[i][1].quote.length > 48 ? spans[i][1].quote.slice(0, 46) + "…" : spans[i][1].quote) + "”").join(" and "));
    badges.append(...ns.map(i => cite(base + i + 1, KIND_NAMES[spans[i][1].kind] ? spans[i][1].kind : "sample")));
    span.append(...plain(reply.slice(part.start, part.end)), badges);
    out.push(span);
    cursor = part.end;
  });
  out.push(...plain(reply.slice(cursor)));
  return {parts: out, quoted};
}
function factParts(reply: string, facts: string[]): {parts: (Node | string)[]; quoted: boolean} {
  const parts: (Node | string)[] = [];
  let rest = reply;
  let quoted = false;
  for (const fact of facts.map(f => f.trim().replace(/\.$/, "")).filter(Boolean)) {
    const at = rest.indexOf(fact);
    if (at < 0) continue;
    const span = document.createElement("span");
    span.className = "fact";
    span.textContent = fact;
    parts.push(rest.slice(0, at), span);
    rest = rest.slice(at + fact.length);
    quoted = true;
  }
  parts.push(rest);
  return {parts, quoted};
}
// On a wide page the rehearsal fills the empty call column beside the checklist; in a narrow one it stays in its row.
function placeSample(): void {
  const sample = $("check-sample");
  const wide = isWide();
  // Moving a node restarts its animations, so it only moves when its place actually changes.
  if (wide && sample.parentElement !== $("rehearsal-slot")) $("rehearsal-slot").append?.(sample);
  // Narrow, it sits under the checklist rather than inside a row of it: one box, not three.
  if (!wide && sample.previousElementSibling !== $("precheck-results")) $("precheck-results").after?.(sample);
  // The heading shows only with a rehearsal under it.
  $("rehearsal").hidden = !wide || sample.hidden;
}
const isWide = () => Boolean(window.matchMedia?.("(min-width: 960px)").matches && document.body?.dataset.phase === "idle");
window.matchMedia?.("(min-width: 960px)").addEventListener?.("change", placeSample);
function showSample(customer: string, findings: SampleFinding[], reply: string | null, facts: string[],
  replyParts: ReplyPart[] = []): void {
  const {parts, spans} = markText(customer, findings);
  const notes = spans.map(([, finding], index) => {
    const item = document.createElement("li");
    item.dataset.kind = KIND_NAMES[finding.kind] ? finding.kind : "sample";
    item.style.setProperty("--i", String(index));
    const kind = document.createElement("span");
    kind.className = "kind";
    kind.textContent = KIND_NAMES[finding.kind] ?? "Evidence";
    const why = document.createElement("span");
    why.className = "why";
    why.textContent = finding.observation ?? "";
    item.append(cite(index + 1, item.dataset.kind), kind, why);
    return item;
  });
  const {parts: replyNodes, quoted} = citedParts(reply ?? "", replyParts, spans, facts);
  // Placed before it's filled, so its entrance plays once, where it will stay.
  placeSample();
  smoothHeight($("rehearsal").hidden ? $("row-coaching") : $("rehearsal"), () => {
    $("sample-line").replaceChildren(...parts);
    $("sample-notes").replaceChildren(...notes);
    $("sample-based").replaceChildren(...(spans.length && reply ? ["Based on", ...spans.map(([, f], i) => cite(i + 1, KIND_NAMES[f.kind] ? f.kind : "sample"))] : []));
    if (reply) $("sample-reply").replaceChildren(...replyNodes);
    else $("sample-reply").textContent = "Nothing to say yet. There wasn't enough to go on, so it would ask a question first.";
    $("sample-facts").hidden = !quoted;
    const sample = $("check-sample");
    sample.className = "sample is-fresh";
    sample.hidden = false;
    $("rehearsal").hidden = !isWide();
  });
}
async function preCallCheck(): Promise<void> {
  const button = $<HTMLButtonElement>("precheck");
  button.disabled = true;
  row("connection", "is-checking", "Checking…");
  row("transcription", "", providerName());
  row("coaching", "", "Not checked yet");
  $("check-sample").hidden = true; $("rehearsal").hidden = true;
  $("flow-audio").textContent = $("flow-text").textContent = "";
  try {
    const query = new URLSearchParams({provider: $<HTMLSelectElement>("provider").value, extension_origin: location.origin});
    let response: Response;
    try { response = await call("/api/v2/capture/readiness?" + query, {signal: AbortSignal.timeout(5000)}); }
    catch (error) { row("connection", "is-fail", explain(error, unreachable())); return; }
    if (!response.ok) {
      row("connection", "is-fail", response.status === 403 ? unreachable() : "This Pitch Lens is out of date. Update and restart it, then check again.");
      return;
    }
    const ready = await response.json();
    row("connection", "is-ok", API === LOCAL_API ? "Running on this computer." : "Signed in at " + new URL(API).host + ".");
    row("transcription", ready.transcription.ready ? "is-ok" : "is-fail",
      ready.transcription.ready ? "Ready." : "Not ready. " + ready.transcription.problems.join(" "));
    $("flow-audio").textContent = "Meeting audio goes to " + ready.data_flow.audio + ".";
    // Where the words go matters to the rep; the exact model doesn't, so model ids in brackets are left out.
    $("flow-text").textContent = ("Checked lines and your facts go to "
      + ready.data_flow.reviewed_text_and_facts.join(", or if unavailable, ") + ".").replace(/ \([^)]*\)/g, "");
    if (!ready.coaching.ready) {
      row("coaching", "is-fail", "Not ready. " + ready.coaching.problems.join(" "));
      return;
    }
    row("coaching", "is-checking", "Asking for a reply to a made-up customer line…");
    let check: Response;
    const facts = ($<HTMLTextAreaElement>("facts").value ?? "").split("\n").map(fact => fact.trim()).filter(Boolean);
    const product = ($<HTMLInputElement>("product").value ?? "").trim();
    const own = facts.length > 0 && product.length > 0;
    try {
      check = await call("/api/v2/coaching/check", {method: "POST", signal: AbortSignal.timeout(100000),
        ...(own ? {headers: {"Content-Type": "application/json"}, body: JSON.stringify({product: {name: product, facts}})} : {})});
    }
    catch (error) {
      row("coaching", "is-fail", error instanceof AccessError ? "Not ready. " + error.message
        : error instanceof Error && error.name === "TimeoutError"
        ? "Not ready. No answer within 100 s." : "Not ready. The connection dropped while the model was answering.");
      return;
    }
    const sample = await check.json().catch(() => ({}));
    if (!check.ok) {
      row("coaching", "is-fail", "Not ready. " + (typeof sample.detail === "string" ? sample.detail : "The coaching check failed."));
      return;
    }
    const notes = ready.coaching.problems.length ? " Note: " + ready.coaching.problems.join(" ") : "";
    row("coaching", "is-ok", `Ready. ${PROVIDER_NAMES[sample.provider] ?? sample.provider} answered in ${sample.seconds} s.`
      + (sample.reply_replaced ? " Its own reply promised something not in your facts, so a safe one replaced it." : "") + notes);
    $("sample-source").textContent = own ? "Rehearsed with your facts." : "Rehearsed with a made-up product. Add your facts above to rehearse with them.";
    showSample(sample.customer, sample.findings ?? (sample.quotes ?? []).map((quote: string) => ({kind: "sample", quote})),
      sample.suggested_reply, sample.facts ?? [], sample.reply_parts ?? []);
  } finally {
    button.disabled = false;
    button.textContent = "Check again";
  }
}
$("precheck").addEventListener("click", () => { void preCallCheck(); });

// The transcription choice names itself in the checklist and in what the participants agree to.
const providerName = () => $<HTMLSelectElement>("provider").value === "local" ? "Local Whisper, on this computer" : "ElevenLabs Scribe";
$("provider").addEventListener("change", () => {
  row("transcription", "", providerName());
  $("flow-audio").textContent = "";
  $("consent-who").textContent = $<HTMLSelectElement>("provider").value === "local"
    ? "their audio being transcribed on this computer" : "ElevenLabs transcribing their audio";
});

// Backend address setting. A hosted address needs Chrome's permission for that one host, and the rep must
// sign in to it once in a normal tab so Chrome holds the Cloudflare Access login cookie.
function showBackend(): void {
  $<HTMLInputElement>("backend-url").value = API;
  const signIn = $<HTMLAnchorElement>("backend-signin");
  signIn.hidden = API === LOCAL_API;
  signIn.href = API + "/";
  row("connection", "", API === LOCAL_API ? "On this computer" : new URL(API).host);
  row("transcription", "", providerName());
  row("coaching", "", "Not checked yet");
  $("check-sample").hidden = true; $("rehearsal").hidden = true;
  $("flow-audio").textContent = $("flow-text").textContent = "";
  if (!sessionId) $<HTMLAnchorElement>("workspace-link").href = API + "/";
}
$("backend-form").addEventListener("submit", event => {
  event.preventDefault();
  void (async () => {
    const status = $("backend-status");
    const origin = backendOrigin($<HTMLInputElement>("backend-url").value);
    if (!origin) {
      status.textContent = "Enter an https address such as https://app.pitchlens.io, or http://127.0.0.1:8000.";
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
