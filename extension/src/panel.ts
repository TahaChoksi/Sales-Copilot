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
type Finding = {quote: string; kind?: string; observation?: string; turn_id?: string; start?: number; end?: number; n?: number};
type ReplyPart = {start: number; end: number; quotes: string[]};
type Result = {turn_id: string; provider?: string;
  advice: {suggested_reply: string | null; findings: Finding[]; reply_parts?: ReplyPart[]};
  reply_check?: {status: string; unsupported_claims?: string[]}};
// Coaching runs in the background, one entry per customer turn, so a slow model never blocks review.
// Finished results come from the server (only while their context is unchanged); this map holds what
// the server can't know yet: requests in flight, failures, and results newer than the last refresh.
type Local = {state: "loading"} | {state: "error"; message: string} | {state: "done"; result: Result; after: number};
const local = new Map<string, Local>();
let fromServer: Record<string, Result> = {};
let customers: Turn[] = [];
let facts: string[] = [];
let shown: string | undefined;   // a turn the rep chose to look back at; otherwise the latest customer turn
let pending: Segment | undefined;
let busy = false;
let polling = false;
let ended = false;
const startMs = new Map<string, number>();
let refreshes = 0;
let displayedTranscript = "";
let displayedCoaching = "";
let lastCoaching: {turnId: string; state?: string} | undefined;
const times = new Map<string, string>();
let lines: {speaker: string; text: string; status: string; time: string; key: string; turnId?: string}[] = [];
const KIND: Record<string, string> = {goal: "Goal", concern: "Concern", question: "Question", next_step: "Next step"};
const SPEAKER: Record<string, string> = {customer: "Customer", salesperson: "You"};

const clock = (ms: number) => { const s = Math.floor(ms / 1000); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
function node(tag: string, className: string, ...children: (Node | string)[]): HTMLElement {
  const item = document.createElement(tag);
  item.className = className;
  item.append(...children);
  return item;
}

// A hosted backend sits behind Cloudflare Access: say what to do when Chrome's permission for its host is missing, or
// when Access answers instead of the API (a redirect to its login page, a 401 or 403, or that page's HTML).
const hosted = origin !== "http://127.0.0.1:8000";
async function hostAllowed(): Promise<boolean> {
  try { return await chrome.permissions.contains({origins: [origin + "/*"]}); }
  catch { return true; } // No permissions API (tests): the request itself says what's wrong.
}
function signInNeeded(response: Response): boolean {
  if (response.type === "opaqueredirect" || response.status === 401 || response.status === 403) return true;
  if (response.redirected && response.url && !response.url.startsWith(origin + "/")) return true;
  return /text\/html/i.test(response.headers?.get("content-type") ?? "");
}

async function request(url: string, body?: object) {
  const host = origin.replace(/^https:\/\//, "");
  if (hosted && !await hostAllowed()) {
    throw Error(`Chrome hasn't allowed this extension to reach ${host}. On the capture page, open Change address, `
      + "select Save address and choose Allow when Chrome asks.");
  }
  const response = await fetch(url, {signal: AbortSignal.timeout(body ? 100000 : 5000), credentials: "include",
    ...(hosted ? {redirect: "manual" as RequestRedirect} : {}),
    ...(body ? {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)} : {})});
  if (hosted && signInNeeded(response)) {
    throw Error(`Your Cloudflare Access sign-in for ${host} is missing or has expired. Open ${origin}/ in a Chrome tab, `
      + "sign in, then reopen this panel.");
  }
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

// The customer's words with each cited quote highlighted in place and numbered; quotes from other turns
// can't be marked here, so their notes carry the quote instead.
function marked(text: string, findings: (Finding & {n: number; kind: string})[]): {parts: (Node | string)[]; inLine: Set<number>} {
  const spans: [number, number, Finding & {n: number; kind: string}][] = [];
  for (const f of findings) {
    if (f.turn_id && f.turn_id !== shownTurn()?.turn_id) continue;
    let start = f.start !== undefined && text.slice(f.start, (f.end ?? 0)) === f.quote ? f.start : text.indexOf(f.quote);
    while (start >= 0 && spans.some(([a, b]) => start < b && start + f.quote.length > a)) start = text.indexOf(f.quote, start + 1);
    if (start >= 0 && f.quote) spans.push([start, start + f.quote.length, f]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const parts: (Node | string)[] = [];
  let cursor = 0;
  spans.forEach(([start, end, f], index) => {
    parts.push(text.slice(cursor, start));
    const mark = node("mark", "", f.quote);
    mark.dataset.kind = f.kind;
    mark.dataset.n = String(f.n);
    mark.style.setProperty("--i", String(index));
    parts.push(mark);
    cursor = end;
  });
  parts.push(text.slice(cursor));
  return {parts, inLine: new Set(spans.map(([, , f]) => f.n))};
}

function cite(f: {n: number; kind: string}, index: number): HTMLElement {
  const badge = node("span", "cite", String(f.n));
  badge.dataset.kind = f.kind;
  badge.style.setProperty("--i", String(index));
  return badge;
}

// Approved facts the reply quotes word for word get a dotted underline. Exact matches only.
// The reply with each cited part numbered where it ends, so the rep sees what each part answers.
// Text the coach didn't tie to a finding stays plain.
function citedReply(reply: string, replyParts: ReplyPart[], findings: Finding[]): {parts: (Node | string)[]; used: boolean} {
  const byQuote = new Map(findings.map(f => [f.quote, f]));
  const out: (Node | string)[] = [];
  let cursor = 0, used = false;
  const plain = (text: string) => { const m = factMarked(text); used ||= m.used; return m.parts; };
  replyParts.forEach((part, index) => {
    const cited = part.quotes.map(q => byQuote.get(q)).filter((f): f is Finding => Boolean(f));
    if (!cited.length || part.start < cursor) return;
    out.push(...plain(reply.slice(cursor, part.start)));
    const span = node("span", "part", ...plain(reply.slice(part.start, part.end)));
    span.dataset.n = cited.map(f => f.n).join(" ");
    span.dataset.kind = cited[0].kind ?? "sample";
    span.style.setProperty("--i", String(index));
    span.tabIndex = 0;
    const badges = node("span", "part-cites", ...cited.map(f => cite({n: f.n ?? 0, kind: f.kind ?? "sample"}, index)));
    badges.setAttribute("aria-label", "answers " + cited.map(f => "their " + (KIND[f.kind ?? ""] ?? "point").toLowerCase()
      + ", “" + (f.quote.length > 48 ? f.quote.slice(0, 46) + "…" : f.quote) + "”").join(" and "));
    span.append(badges);
    out.push(span);
    cursor = part.end;
  });
  out.push(...plain(reply.slice(cursor)));
  return {parts: out, used};
}
function factMarked(reply: string): {parts: (Node | string)[]; used: boolean} {
  const parts: (Node | string)[] = [];
  let rest = reply;
  let used = false;
  for (const fact of facts.filter(f => f && reply.includes(f))) {
    const at = rest.indexOf(fact);
    if (at < 0) continue;
    parts.push(rest.slice(0, at), node("span", "fact", fact));
    rest = rest.slice(at + fact.length);
    used = true;
  }
  parts.push(rest);
  return {parts, used};
}

const shownTurn = () => customers.find(t => t.turn_id === shown) ?? customers.at(-1);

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


function renderCoaching() {
  smoothHeight(el("latest"), renderCoachingNow);   // the card and the notes together, so what follows glides
}
function renderCoachingNow() {
  const latest = customers.at(-1);
  const turn = shownTurn();
  el("latest").hidden = !turn;
  // Until there's a customer line, a faded example shows what the panel will do with one.
  el("ghost").hidden = Boolean(turn);
  if (!turn) return;
  const coaching = coachingFor(turn.turn_id);
  const result = coaching?.state === "done" ? coaching.result : undefined;
  const snapshot = JSON.stringify([turn, turn === latest, coaching?.state, coaching?.state === "error" ? coaching.message : "",
    result?.advice, result?.reply_check, facts, times.get(turn.turn_id), ended, newerLine(), ended ? unconfirmedAfter(customers.at(-1)?.turn_id) : ""]);
  if (snapshot === displayedCoaching) return;
  displayedCoaching = snapshot;
  // The entrance plays once, when a result arrives for the line already on screen; polling never replays it.
  const fresh = Boolean(result) && lastCoaching?.turnId === turn.turn_id && lastCoaching.state === "loading";
  lastCoaching = {turnId: turn.turn_id, state: coaching?.state};

  el("coaching-for").textContent = turn === latest ? "Latest customer turn" : "Earlier turn";
  // The card names what it is: a line to say now, one that was due earlier, or a record once the call is over.
  el("say-label").textContent = ended ? "Suggested reply" : turn === latest ? "Say next" : "You could have said";
  // Newer words are waiting in the dock, so this reply may already be out of date: say so, and dim it.
  const newer = turn === latest ? newerLine() : "";
  // After the call, a line nobody confirmed still counts: the card says so rather than looking complete.
  const missed = turn === latest && ended ? unconfirmedAfter(latest?.turn_id) : "";
  el("stale").textContent = newer ? "They said more at " + newer + ". Confirm it below to update."
    : missed ? "They also said something at " + missed + " that wasn't confirmed." : "";
  el("stale").hidden = !newer && !missed;
  el("said-time").textContent = times.has(turn.turn_id) ? " · " + times.get(turn.turn_id) : "";
  el<HTMLButtonElement>("to-latest").hidden = turn === latest;
  const findings = (result?.advice.findings ?? []).map((f, i) => ({...f, n: f.n ?? i + 1, kind: KIND[f.kind ?? ""] ? f.kind! : "sample"}));
  const {parts, inLine} = marked(turn.text, findings);
  el("customer").replaceChildren(...parts);
  el("quotes").replaceChildren(...findings.map((f, index) => {
    const item = node("li", "", cite(f, index), node("span", "kind", KIND[f.kind] ?? "Evidence"));
    item.dataset.kind = f.kind;
    item.style.setProperty("--i", String(index));
    if (!inLine.has(f.n)) item.append(node("q", "", f.quote));
    if (f.observation) item.append(node("span", "why", f.observation));
    return item;
  }));

  const reply = result?.advice.suggested_reply ?? null;
  const replyElement = el("reply");
  replyElement.className = "";
  el("prompter").className = "prompter" + (coaching?.state === "loading" ? " is-loading" : "") + (fresh ? " is-fresh" : "")
    + (newer ? " is-stale" : "");
  el("said").className = "said-block" + (fresh ? " is-fresh" : "");
  let usedFact = false;
  if (coaching?.state === "loading") replyElement.textContent = "Getting coaching…";
  else if (coaching?.state === "error") { replyElement.textContent = coaching.message; replyElement.className = "is-quiet"; }
  else if (result && reply) {
    const marks = citedReply(reply, result.advice.reply_parts ?? [], findings);
    replyElement.replaceChildren(...marks.parts); usedFact = marks.used;
  }
  else if (result) { replyElement.textContent = "Nothing to suggest for this line. Keep listening."; replyElement.className = "is-quiet"; }
  else { replyElement.textContent = "Not coached yet."; replyElement.className = "is-quiet"; }
  el("fact-note").hidden = !usedFact;
  // "Based on" arrives with its first number, never pointing at nothing.
  el("based").replaceChildren(...(reply && findings.length ? [node("span", "based-label", "Based on"), ...findings.map(cite)] : []));
  el("prompter").style.setProperty("--n", String(findings.length));
  const claims = result?.reply_check?.status === "replaced" ? result.reply_check.unsupported_claims ?? [] : [];
  el("reply-note").textContent = claims.length ? "The model promised “" + claims.join("”, “")
    + "”, which isn't in the approved facts, so a safe reply is shown instead." : "";
  el("reply-note").hidden = !claims.length;
  el<HTMLButtonElement>("copy").hidden = !reply;
  // An out-of-date reply can still be copied, but the button says so and steps back.
  el("copy").textContent = newer ? "Copy anyway" : "Copy";
  el("copy").className = newer ? "ghost" : "";
  el<HTMLButtonElement>("analyze").hidden = coaching?.state === "loading" || coaching?.state === "done";
  el("analyze").textContent = coaching?.state === "error" ? "Retry coaching" : "Get coaching";
}

function renderTranscript() {
  const marks = lines.map(line => line.turnId ? coachingFor(line.turnId)?.state ?? "" : "");
  const current = shownTurn()?.turn_id;
  const checking = pending ? pending.source_id + "/" + pending.segment_id : "";
  const snapshot = JSON.stringify([lines, marks, current, checking]);
  if (snapshot === displayedTranscript) return;
  displayedTranscript = snapshot;
  // The line being checked lives in the dock until it's confirmed, so it isn't listed twice.
  // The line shown above with its coaching isn't repeated below either.
  const above = (line: {key: string; turnId?: string}) => line.key === checking || Boolean(line.turnId && line.turnId === current);
  const listed = lines.some(line => !above(line));
  el("panel-empty").hidden = listed || customers.length > 0;
  el("history-title").hidden = !listed;
  el("panel-transcript").replaceChildren(...lines.flatMap(({speaker, text, status, time, key, turnId}, index) => {
    if (above({key, turnId})) return [];
    const tags = status === "To confirm" ? [" · ", node("span", "tag is-waiting", "To confirm")]
      : status === "Processed automatically" ? [" · ", node("span", "tag", "Auto")]
      : status === "Not confirmed" ? [" · ", node("span", "tag", "Not confirmed")] : [];
    const item = node("li", (speaker === "customer" ? "them" : speaker === "salesperson" ? "you" : "unknown")
      + (status === "To confirm" ? " is-waiting" : "") + (turnId && turnId === current && customers.length > 1 ? " is-shown" : ""),
      node("p", "who", SPEAKER[speaker] ?? "Unknown speaker", " · ", time, ...tags), node("p", "words", text));
    // Earlier customer turns keep their coaching; let the rep bring it back without asking again.
    if (turnId && turnId !== customers.at(-1)?.turn_id && turnId !== shown && (marks[index] === "done" || marks[index] === "loading")) {
      const button = node("button", "", marks[index] === "done" ? "Show coaching" : "Coaching…") as HTMLButtonElement;
      button.type = "button";
      button.onclick = () => { shown = turnId; renderCoaching(); renderTranscript(); };
      item.append(button);
    }
    return [item];
  }).reverse());
}

// Consent and where the audio goes stay in view for as long as the call is live. The transcription service is read
// from the lines themselves when there are any (Scribe's ids say so), otherwise from what the capture page passed.
function showPrivacy(finals: TranscriptRecord[]) {
  const scribe = finals.length ? finals.some(({segment}) => segment.segment_id.startsWith("scribe-")) : params.get("audio") !== "local";
  const privacy = el("privacy");
  privacy.hidden = ended;
  privacy.replaceChildren(node("b", "", "Everyone agreed to this recording."),
    scribe ? " Audio goes to ElevenLabs to be transcribed." : " Audio is transcribed on this computer.");
}

function showError(message: string) {
  el("panel-error").textContent = message;
  el("panel-error").hidden = !message;
}

async function refresh() {
  const started = ++refreshes;
  const [history, state] = await Promise.all([request(path(1) + "/transcripts"), request(path(2))]);
  const finals = (history.segments as TranscriptRecord[]).filter(({segment}) => segment.is_final);
  const queue = finals.filter(({turn}) => !turn).map(({segment}) => segment);
  for (const {segment, turn} of finals) if (turn) { times.set(turn.turn_id, clock(segment.start_ms)); startMs.set(turn.turn_id, segment.start_ms); }
  ended = state.status !== "active";
  // Once the call is over, the recap takes the notes' place right under the line it was made from.
  if (document.body?.dataset) document.body.dataset.ended = ended ? "true" : "";
  showPrivacy(finals);
  lines = finals.map(({segment, turn, reviewed_text}) => ({
    speaker: (turn?.speaker ?? segment.speaker) || "",
    text: turn?.text ?? segment.text,
    // Once the session ends, unreviewed lines can't be reviewed any more, so they stop asking.
    status: !turn ? (state.status === "active" ? "To confirm" : "Not confirmed")
      : reviewed_text != null ? "Confirmed" : "Processed automatically",
    time: clock(segment.start_ms),
    key: segment.source_id + "/" + segment.segment_id,
    turnId: turn?.speaker === "customer" ? turn.turn_id : undefined,
  }));
  fromServer = state.coaching_by_turn ?? {};
  facts = state.product?.facts ?? [];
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
    el("edit-view").textContent = next.text;
    el<HTMLInputElement>("speaker").value = next.speaker || "";
    setEditing(false);
  }
  pending = next;
  el("review").hidden = !next;
  el("review-count").textContent = queue.length > 1 ? "1 of " + queue.length : "";
  el("review-time").textContent = next ? clock(next.start_ms) : "";
  showError("");
  renderTranscript();
  renderCoaching();
  const waiting = state.status === "active" && queue.length > 0;
  el("panel-status").textContent = state.status === "ended" ? "Session ended" : waiting ? queue.length + " to confirm"
    : lines.length || customers.length ? "Up to date" : "No lines yet";
  el("panel-status").className = waiting ? "is-waiting" : "";
  renderRecap();
  // The latest customer line is coached as soon as it's final, whether the rep confirmed it or it went through
  // on its own; earlier lines wait for a tap.
  // A line coached once and then dropped because its context changed waits for the rep to ask again.
  for (const turn of customers) if (coachingFor(turn.turn_id)) autoAsked.add(turn.turn_id);
  const latest = customers.at(-1);
  if (!ended && latest && !autoAsked.has(latest.turn_id)) {
    autoAsked.add(latest.turn_id);
    void analyze(latest);
  }
}
const autoAsked = new Set<string>();

// Once the call ends, everything the customer revealed, by kind, in the order they said it: the notes for the CRM.
function renderRecap() {
  const recap = el("recap");
  const byKind = new Map<string, {quote: string; time: string}[]>();
  if (ended) for (const turn of customers) {
    const coaching = coachingFor(turn.turn_id);
    if (coaching?.state !== "done") continue;
    for (const f of coaching.result.advice.findings) {
      const kind = KIND[f.kind ?? ""] ? f.kind! : "";
      if (!kind || !f.quote) continue;
      byKind.set(kind, [...byKind.get(kind) ?? [], {quote: f.quote, time: times.get(turn.turn_id) ?? ""}]);
    }
  }
  recap.hidden = byKind.size === 0;
  const snapshot = JSON.stringify([...byKind]);
  if (recap.dataset.snapshot === snapshot) return;
  const first = !recap.dataset.snapshot || recap.dataset.snapshot === "[]";
  recap.dataset.snapshot = snapshot;
  el("recap-groups").replaceChildren(...Object.keys(KIND).filter(kind => byKind.has(kind)).map(kind => {
    const group = node("section", "recap-group");
    group.dataset.kind = kind;
    const items = byKind.get(kind)!;
    group.append(node("h3", "kind", KIND[kind] + (items.length > 1 ? "s" : "")),
      node("ul", "", ...items.map(item => node("li", "", node("q", "", item.quote), item.time ? node("span", "when", item.time) : ""))));
    return group;
  }));
  if (first && byKind.size) gatherIntoRecap();
}
// When the call ends, each highlighted phrase travels from the customer's line into "What they told you":
// the recap is visibly made of the words that were marked. Played once; skipped with reduced motion.
function gatherIntoRecap(): void {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const marks = Array.from(el("customer").querySelectorAll?.("mark") ?? []) as HTMLElement[];
  const rows = Array.from(el("recap-groups").querySelectorAll?.("li") ?? []) as HTMLElement[];
  if (!rows.length || typeof rows[0].animate !== "function") return;
  el("recap").scrollIntoView?.({block: "nearest"});
  const FLIGHT = 560, GAP = 600;   // one phrase in the air at a time
  const flights: {row: HTMLElement; quote: HTMLElement; from: HTMLElement}[] = [];
  const others: HTMLElement[] = [];
  for (const row of rows) {
    const quote = row.querySelector("q") as HTMLElement | null;
    const from = quote && marks.find(mark => (mark.textContent ?? "").startsWith(quote.textContent ?? "\u0000"));
    if (quote && from) flights.push({row, quote, from}); else others.push(row);
  }
  const total = 160 + flights.length * GAP;
  el("customer").animate([{opacity: 1}, {opacity: .4, offset: .15}, {opacity: .4, offset: .85}, {opacity: 1}],
    {duration: total + 300, easing: "ease-in-out"});
  // Rows and kind labels wait, empty, until something lands in them.
  for (const group of Array.from(el("recap-groups").children) as HTMLElement[]) {
    const first = flights.findIndex(f => group.contains(f.row));
    const at = first < 0 ? total : 160 + first * GAP + FLIGHT * .8;
    group.querySelector(".kind")?.animate([{opacity: 0}, {opacity: 1}], {duration: 220, delay: at, fill: "backwards"});
  }
  flights.forEach(({row, quote, from}, step) => {
    const start = 160 + step * GAP;
    const a = from.getBoundingClientRect(), b = quote.getBoundingClientRect();
    const scale = parseFloat(getComputedStyle(from).fontSize) / (parseFloat(getComputedStyle(quote).fontSize) || 1);
    const hl = getComputedStyle(quote.closest(".recap-group") ?? quote).getPropertyValue("--hl").trim() || "transparent";
    const dx = a.left - b.left, dy = a.top - b.top;
    quote.style.position = "relative"; quote.style.zIndex = "3"; quote.style.transformOrigin = "0 0";
    // Until its turn, the phrase isn't anywhere: not waiting on the line, not sitting in the recap.
    if (start > 0) quote.animate([{opacity: 0}, {opacity: 0}], {duration: start});
    // The phrase leaves its place in the line (the space stays), so there's never a second copy of it.
    from.animate([{opacity: 1}, {opacity: 0, offset: .08}, {opacity: 0, offset: .92}, {opacity: 1}],
      {duration: total + 300 - start, delay: start});
    // It lifts, arcs, and settles at the recap's size: anticipation, an arc, then a soft landing.
    quote.animate([
      {transform: `translate(${dx}px, ${dy}px) scale(${scale})`, backgroundColor: hl, boxShadow: "0 0 0 0 transparent"},
      {transform: `translate(${dx * .5}px, ${dy * .5 - 16}px) scale(${(scale + 1) / 2})`, backgroundColor: hl,
        boxShadow: "0 12px 24px -14px rgb(0 0 0/.4)", offset: .5},
      {transform: "none", backgroundColor: hl, boxShadow: "0 0 0 0 transparent", offset: .82},
      {transform: "none", backgroundColor: "transparent"}],
      {duration: FLIGHT + 260, delay: start, easing: "cubic-bezier(.22,1,.36,1)", fill: "backwards"});
    row.querySelector(".when")?.animate([{opacity: 0}, {opacity: 1}], {duration: 200, delay: start + FLIGHT * .8, fill: "backwards"});
  });
  // Phrases from earlier lines have nowhere visible to fly from; they fade in once the flights are done.
  others.forEach((row, i) => row.animate([{opacity: 0, transform: "translateY(4px)"}, {opacity: 1, transform: "none"}],
    {duration: 260, delay: total + i * 80, easing: "cubic-bezier(.22,1,.36,1)", fill: "backwards"}));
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

// Background polling never touches the controls; only the rep's own confirm locks the dock while it saves.
async function poll() {
  if (polling) return;
  polling = true;
  try { await refresh(); }
  catch (error) { showError(error instanceof Error ? error.message : "Reconnect the backend."); }
  finally { polling = false; }
}
async function run(action: () => Promise<void>) {
  if (busy) return;
  busy = true;
  const buttons = document.querySelectorAll<HTMLButtonElement>("#review button");
  buttons.forEach(button => { button.disabled = true; });
  try { await action(); }
  catch (error) { showError(error instanceof Error ? error.message : "Reconnect the backend."); }
  finally { busy = false; buttons.forEach(button => { button.disabled = false; }); }
}
// The start of the oldest line waiting in the dock, when it came after the latest customer turn.
function unconfirmedAfter(turnId?: string): string {
  const from = lines.findIndex(line => line.turnId === turnId);
  return lines.slice(from + 1).find(line => line.status === "Not confirmed")?.time ?? "";
}
function newerLine(): string {
  const latest = customers.at(-1);
  if (!pending || ended || !latest) return "";
  return pending.start_ms > (startMs.get(latest.turn_id) ?? Infinity) ? clock(pending.start_ms) : "";
}
function setEditing(editing: boolean) {
  el("edit").hidden = !editing;
  el("edit-view").hidden = editing;
  el("edit-toggle").textContent = editing ? "Done" : "Edit words";
}
el("review-form").onsubmit = event => {
  event.preventDefault();
  confirmLine();
};
function confirmLine() {
  if (!el<HTMLInputElement>("speaker").value || !el<HTMLTextAreaElement>("edit").value.trim()) return;
  void run(async () => {
    if (!pending) return;
    const record = await request(path(1) + "/transcripts/review", {
      source_id: pending.source_id, segment_id: pending.segment_id,
      speaker: el<HTMLInputElement>("speaker").value, text: el<HTMLTextAreaElement>("edit").value});
    await refresh();
    if (record.turn.speaker === "customer") {
      shown = undefined;
      void analyze(record.turn);   // not awaited: the next turn can be reviewed while this one is coached
    }
  });
}
// Cmd or Ctrl + Enter confirms, so a correction never needs the mouse.
el("edit").onkeydown = event => {
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) confirmLine();
};
el("edit").oninput = () => { el("edit-view").textContent = el<HTMLTextAreaElement>("edit").value; };
el("edit-toggle").onclick = () => {
  const editing = el("edit").hidden;
  setEditing(editing);
  if (editing) el("edit").focus();
};
// One tap confirms who said it; the words were already right in most cases.
function confirmAs(speaker: string) {
  el<HTMLInputElement>("speaker").value = speaker;
  confirmLine();
}
el("as-customer").onclick = () => confirmAs("customer");
el("as-me").onclick = () => confirmAs("salesperson");
// Keys 1 and 2 do the same from anywhere in the panel, except while typing.
document.addEventListener?.("keydown", event => {
  const target = event.target as HTMLElement | null;
  if (el("review").hidden || event.metaKey || event.ctrlKey || event.altKey || target?.closest?.("textarea,input,select")) return;
  if (event.key === "1") confirmAs("customer");
  if (event.key === "2") confirmAs("salesperson");
});
el("analyze").onclick = () => {
  const turn = shownTurn();
  if (turn) void analyze(turn);
};
el("copy").onclick = () => {
  const button = el<HTMLButtonElement>("copy");
  void navigator.clipboard.writeText(el("reply").textContent || "").then(() => {
    button.textContent = "Copied";
    traceEvidence();
    window.setTimeout(() => {
      button.textContent = el("prompter").className.includes("is-stale") ? "Copy anyway" : "Copy";
    }, 1600);
  }).catch(() => { button.textContent = "Select the text to copy"; });
};
// As the reply leaves for the call, the words it rests on light up once, in the order they were said:
// the rep sees what they're answering without reading the notes again.
let tracing = 0;
function traceEvidence(): void {
  const marks = Array.from(el("customer").querySelectorAll?.("mark") ?? []) as HTMLElement[];
  const parts = Array.from(el("reply").querySelectorAll?.(".part") ?? []) as HTMLElement[];
  const light = (item: HTMLElement, step: number) => {
    item.className = item.className.replace(/ ?is-traced/g, "");
    void item.offsetWidth;   // restart the animation if Copy is pressed again
    item.style.setProperty("--i", String(step));
    item.className += " is-traced";
  };
  // Part by part when the reply is cited: each part lights with the words it answers. Otherwise, the words alone.
  const line = el("customer");
  line.className = "is-tracing";
  window.clearTimeout(tracing);
  // Parts build up and stay lit, then the whole proof lets go together.
  tracing = window.setTimeout(() => {
    line.className = "";
    for (const item of [...parts, ...marks]) item.className = item.className.replace(/ ?is-traced/g, "");
  }, Math.max(parts.length, 1) * 220 + 1600);
  if (parts.length) parts.forEach((part, step) => {
    light(part, step);
    for (const n of (part.dataset.n ?? "").split(" ")) marks.filter(m => m.dataset.n === n).forEach(m => light(m, step));
  });
  else marks.forEach(light);
}
// Pointing at a part of the reply, or at a highlight, shows the other half of the pair.
function linkEvidence(target: EventTarget | null, on: boolean): void {
  const item = (target as HTMLElement | null)?.closest?.("#reply .part, #customer mark") as HTMLElement | null;
  if (!item) return;
  const ns = (item.dataset.n ?? "").split(" ");
  const pair = item.tagName === "MARK"
    ? (Array.from(el("reply").querySelectorAll?.(".part") ?? []) as HTMLElement[]).filter(p => (p.dataset.n ?? "").split(" ").some(n => ns.includes(n)))
    : (Array.from(el("customer").querySelectorAll?.("mark") ?? []) as HTMLElement[]).filter(m => ns.includes(m.dataset.n ?? ""));
  for (const other of [item, ...pair]) {
    other.className = other.className.replace(/ ?is-linked/g, "") + (on ? " is-linked" : "");
  }
}
for (const [type, on] of [["pointerover", true], ["pointerout", false], ["focusin", true], ["focusout", false]] as const) {
  document.addEventListener?.(type, event => linkEvidence(event.target, on));
}
el("to-latest").onclick = () => { shown = undefined; renderCoaching(); renderTranscript(); };
if (session) {
  void poll();
  window.setInterval(() => { if (!document.hidden) void poll(); }, 3000);
} else {
  el("full").hidden = true;
  el("history-title").hidden = true;
  el("panel-status").textContent = "No session";
  el("panel-empty").textContent = "Start capture from the Pitch Lens capture page and this panel follows the call: "
    + "what to say next, the words it rests on, and each line to confirm.";
  el("start-actions").hidden = false;
}
// Opens (or brings forward) this meeting's capture page, the same page the toolbar button opens.
el("open-capture").onclick = async () => {
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  if (!tab?.id || !tab.url?.startsWith("https://meet.google.com/")) {
    el("panel-empty").textContent = "Open this panel from a Google Meet tab, then try again.";
    return;
  }
  const url = chrome.runtime.getURL(`capture.html?tab=${tab.id}&meeting=${encodeURIComponent(new URL(tab.url).pathname)}`);
  const existing = (await chrome.tabs.query({url: chrome.runtime.getURL("capture.html*")})).find(page => page.url === url);
  if (existing?.id) await chrome.tabs.update(existing.id, {active: true});
  else await chrome.tabs.create({url});
};
