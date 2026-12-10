export {};
const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
const session = params.get("session");
// The capture page passes its backend: this computer by default, or a hosted https address.
function backendFrom(value: string | null): string {
  try {
    const url = new URL(value || "");
    if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
  } catch {
    // Fall through to the local backend.
  }
  return "http://127.0.0.1:8000";
}
const origin = backendFrom(params.get("backend"));
const path = (version: number) => origin + "/api/v" + version + "/sessions/" + encodeURIComponent(session || "");
el<HTMLAnchorElement>("full").href = origin + "/coach?session=" + encodeURIComponent(session || "");

type Turn = {turn_id: string; text: string; speaker: string};
type Segment = {source_id: string; segment_id: string; text: string; speaker: string | null; is_final: boolean;
  start_ms: number; end_ms: number};
type TranscriptRecord = {segment: Segment; turn: Turn | null; reviewed_text: string | null};
type Result = {turn_id: string; advice: {suggested_reply: string | null; findings: {quote: string}[]};
  reply_check?: {status: string; unsupported_claims?: string[]}};
// Coaching runs in the background, one entry per customer turn, so a slow model never blocks review.
// Finished results come from the server (only while their context is unchanged); this map holds what
// the server can't know yet: requests in flight, failures, and results newer than the last refresh.
type Local = {state: "loading"} | {state: "error"; message: string} | {state: "done"; result: Result; after: number};
const local = new Map<string, Local>();
let fromServer: Record<string, Result> = {};
let customers: Turn[] = [];
let shown: string | undefined;   // a turn the rep chose to look back at; otherwise the latest customer turn
let pending: Segment | undefined;
let busy = false;
let refreshes = 0;
let displayedTranscript = "";
let lines: {speaker: string; text: string; status: string; range: string; turnId?: string}[] = [];

function mediaTime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0")
    + "." + String(Math.floor(ms % 1000 / 100));
}

async function request(url: string, body?: object) {
  const response = await fetch(url, {signal: AbortSignal.timeout(body ? 100000 : 5000), credentials: "include",
    ...(body ? {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)} : {})});
  if (!response.ok) {
    const detail = (await response.json()).detail;
    throw Error(typeof detail === "string" ? detail : "The session request failed.");
  }
  return response.json();
}

function coachingFor(turnId: string): Local | undefined {
  const mine = local.get(turnId);
  if (mine?.state === "loading") return mine;
  const stored = fromServer[turnId];
  return stored ? {state: "done", result: stored, after: refreshes} : mine;
}

function renderCoaching() {
  const latest = customers.at(-1);
  const turn = customers.find(t => t.turn_id === shown) ?? latest;
  el("latest").hidden = !turn;
  if (!turn) return;
  const coaching = coachingFor(turn.turn_id);
  el("coaching-for").textContent = turn === latest ? "Latest customer turn" : "Earlier customer turn";
  el("customer").textContent = turn.text;
  el<HTMLButtonElement>("analyze").hidden = coaching?.state === "loading" || coaching?.state === "done";
  el("analyze").textContent = coaching?.state === "error" ? "Retry coaching" : "Get coaching";
  el<HTMLButtonElement>("to-latest").hidden = turn === latest;
  const result = coaching?.state === "done" ? coaching.result : undefined;
  el("reply").textContent = coaching?.state === "loading" ? "Getting coaching…"
    : coaching?.state === "error" ? coaching.message
    : result ? result.advice.suggested_reply || "Insufficient evidence for a suggested reply." : "";
  const claims = result?.reply_check?.status === "replaced" ? result.reply_check.unsupported_claims ?? [] : [];
  el("reply-note").textContent = claims.length ? "The model promised “" + claims.join("”, “")
    + "”, which isn't in the approved facts, so a safe reply is shown instead." : "";
  el("quotes").replaceChildren(...(result?.advice.findings ?? []).map(finding => {
    const item = document.createElement("li");
    item.textContent = finding.quote;
    return item;
  }));
}

function renderTranscript() {
  const marks = lines.map(line => line.turnId ? coachingFor(line.turnId)?.state ?? "" : "");
  const snapshot = JSON.stringify([lines, marks, shown]);
  if (snapshot === displayedTranscript) return;
  displayedTranscript = snapshot;
  el("panel-empty").hidden = lines.length > 0;
  el("panel-transcript").replaceChildren(...lines.map(({speaker, text, status, range, turnId}, index) => {
    const item = document.createElement("li");
    const heading = document.createElement("strong");
    heading.textContent = speaker + " · " + status + " · Source time " + range;
    const content = document.createElement("p");
    content.textContent = text;
    item.append(heading, content);
    // Earlier customer turns keep their coaching; let the rep bring it back without asking again.
    if (turnId && turnId !== customers.at(-1)?.turn_id && (marks[index] === "done" || marks[index] === "loading")) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "secondary";
      button.textContent = marks[index] === "done" ? "Show coaching" : "Coaching…";
      button.onclick = () => { shown = turnId; renderCoaching(); renderTranscript(); };
      item.append(button);
    }
    return item;
  }).reverse());
}

async function refresh() {
  const started = ++refreshes;
  const [history, state] = await Promise.all([request(path(1) + "/transcripts"), request(path(2))]);
  const finals = (history.segments as TranscriptRecord[]).filter(({segment}) => segment.is_final);
  const queue = finals.filter(({turn}) => !turn).map(({segment}) => segment);
  lines = finals.map(({segment, turn, reviewed_text}) => ({
    speaker: (turn?.speaker ?? segment.speaker) || "Unknown speaker",
    text: turn?.text ?? segment.text,
    status: !turn ? "Needs review" : reviewed_text != null ? "Confirmed" : "Processed automatically",
    range: mediaTime(segment.start_ms) + "–" + mediaTime(segment.end_ms),
    turnId: turn?.speaker === "customer" ? turn.turn_id : undefined,
  }));
  fromServer = state.coaching_by_turn ?? {};
  // A result the server no longer returns went stale (an earlier review changed its context), unless it
  // arrived after this refresh began.
  for (const [turnId, entry] of local) {
    if (entry.state === "done" && entry.after < started && !fromServer[turnId]) local.delete(turnId);
  }
  customers = (state.turns as Turn[]).filter(turn => turn.speaker === "customer");
  if (!customers.some(turn => turn.turn_id === shown)) shown = undefined;
  const next = state.status === "active" ? queue[0] : undefined;
  if (next && (next.segment_id !== pending?.segment_id || next.source_id !== pending?.source_id)) {
    el<HTMLTextAreaElement>("edit").value = next.text;
    el<HTMLSelectElement>("speaker").value = next.speaker || "";
  }
  pending = next;
  el("review").hidden = !next;
  renderTranscript();
  renderCoaching();
  el("panel-status").textContent = state.status === "ended" ? "Session ended." :
    queue.length ? queue.length + " awaiting review." : "No turns awaiting review.";
}

async function analyze(turn: Turn) {
  if (coachingFor(turn.turn_id)?.state === "loading") return;
  local.set(turn.turn_id, {state: "loading"});
  renderCoaching();
  renderTranscript();
  try {
    const result = await request(path(2) + "/analysis", {turn_id: turn.turn_id}) as Result;
    local.set(turn.turn_id, {state: "done", result, after: refreshes});
  } catch (error) {
    local.set(turn.turn_id, {state: "error", message: error instanceof Error ? error.message : "Retry coaching."});
  }
  renderCoaching();
  renderTranscript();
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
    if (record.turn.speaker === "customer") {
      shown = undefined;
      void analyze(record.turn);   // not awaited: the next turn can be reviewed while this one is coached
    }
  });
};
el("analyze").onclick = () => {
  const turn = customers.find(t => t.turn_id === shown) ?? customers.at(-1);
  if (turn) void analyze(turn);
};
el("to-latest").onclick = () => { shown = undefined; renderCoaching(); renderTranscript(); };
if (session) {
  void run(refresh);
  window.setInterval(() => { if (!document.hidden) void run(refresh); }, 3000);
} else el("panel-status").textContent = "Open the panel from a capture session.";
