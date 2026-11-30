export {};
const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const session = new URLSearchParams(location.search).get("session");
const origin = "http://127.0.0.1:8000";
const path = (version: number) => origin + "/api/v" + version + "/sessions/" + encodeURIComponent(session || "");
el<HTMLAnchorElement>("full").href = origin + "/coach?session=" + encodeURIComponent(session || "");

type Turn = {turn_id: string; text: string; speaker: string};
type Segment = {source_id: string; segment_id: string; text: string; speaker: string | null; is_final: boolean;
  start_ms: number; end_ms: number};
type TranscriptRecord = {segment: Segment; turn: Turn | null; reviewed_text: string | null};
let pending: Segment | undefined;
let latest: Turn | undefined;
let busy = false;
let displayedTranscript = "";

function mediaTime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0")
    + "." + String(Math.floor(ms % 1000 / 100));
}

async function request(url: string, body?: object) {
  const response = await fetch(url, {signal: AbortSignal.timeout(body ? 100000 : 5000),
    ...(body ? {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)} : {})});
  if (!response.ok) {
    const detail = (await response.json()).detail;
    throw Error(typeof detail === "string" ? detail : "The session request failed.");
  }
  return response.json();
}

function selectTurn(turn?: Turn) {
  if (latest?.turn_id !== turn?.turn_id) {
    el("reply").textContent = "";
    el("quotes").replaceChildren();
  }
  latest = turn;
  el("latest").hidden = !turn;
  el("customer").textContent = turn?.text || "";
}

async function refresh() {
  const [history, state] = await Promise.all([request(path(1) + "/transcripts"), request(path(2))]);
  const finals = (history.segments as TranscriptRecord[]).filter(({segment}) => segment.is_final);
  const queue = finals.filter(({turn}) => !turn).map(({segment}) => segment);
  const lines = finals.map(({segment, turn, reviewed_text}) => ({
    speaker: (turn?.speaker ?? segment.speaker) || "Unknown speaker",
    text: turn?.text ?? segment.text,
    status: !turn ? "Needs review" : reviewed_text != null ? "Confirmed" : "Processed automatically",
    range: mediaTime(segment.start_ms) + "–" + mediaTime(segment.end_ms),
  }));
  const snapshot = JSON.stringify(lines);
  if (snapshot !== displayedTranscript) {
    displayedTranscript = snapshot;
    el("panel-empty").hidden = lines.length > 0;
    el("panel-transcript").replaceChildren(...lines.reverse().map(({speaker, text, status, range}) => {
      const item = document.createElement("li");
      const heading = document.createElement("strong");
      heading.textContent = speaker + " · " + status + " · Source time " + range;
      const content = document.createElement("p");
      content.textContent = text;
      item.append(heading, content);
      return item;
    }));
  }
  const next = state.status === "active" ? queue[0] : undefined;
  if (next && (next.segment_id !== pending?.segment_id || next.source_id !== pending?.source_id)) {
    el<HTMLTextAreaElement>("edit").value = next.text;
    el<HTMLSelectElement>("speaker").value = next.speaker || "";
  }
  pending = next;
  el("review").hidden = !next;
  selectTurn((state.turns as Turn[]).filter(turn => turn.speaker === "customer").at(-1));
  el("panel-status").textContent = state.status === "ended" ? "Session ended." :
    queue.length ? queue.length + " awaiting review." : "No turns awaiting review.";
}

async function analyze(turn: Turn) {
  selectTurn(turn);
  el("reply").textContent = "Getting coaching…";
  el("quotes").replaceChildren();
  try {
    const result = await request(path(2) + "/analysis", {turn_id: turn.turn_id});
    el("reply").textContent = result.advice.suggested_reply || "Insufficient evidence for a suggested reply.";
    for (const finding of result.advice.findings) {
      const item = document.createElement("li");
      item.textContent = finding.quote;
      el("quotes").append(item);
    }
  } catch (error) {
    el("reply").textContent = error instanceof Error ? error.message : "Retry coaching.";
  }
}

async function run(action: () => Promise<void>) {
  if (busy) return;
  busy = true;
  const buttons = document.querySelectorAll<HTMLButtonElement>("button");
  buttons.forEach(button => { button.disabled = true; });
  try { await action(); }
  catch (error) { el("panel-status").textContent = error instanceof Error ? error.message : "Reconnect the backend."; }
  finally { busy = false; buttons.forEach(button => { button.disabled = false; }); }
}
el("review-form").onsubmit = event => {
  event.preventDefault();
  void run(async () => {
    if (!pending) return;
    const record = await request(path(1) + "/transcripts/review", {
      source_id: pending.source_id, segment_id: pending.segment_id,
      speaker: el<HTMLSelectElement>("speaker").value, text: el<HTMLTextAreaElement>("edit").value});
    await refresh();
    if (record.turn.speaker === "customer") await analyze(record.turn);
  });
};
el("analyze").onclick = () => { if (latest) void run(() => analyze(latest!)); };
if (session) {
  void run(refresh);
  window.setInterval(() => { if (!document.hidden) void run(refresh); }, 3000);
} else el("panel-status").textContent = "Open the panel from a capture session.";
