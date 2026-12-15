"use strict";
const byId = id => document.getElementById(id);
function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "text") el.textContent = value;
    else if (key === "class") el.className = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : value);
  }
  el.append(...[].concat(children).filter(child => child !== null && child !== undefined && child !== false));
  return el;
}
const pad = n => String(n).padStart(2, "0");
const KIND = {goal: "Goal", concern: "Concern", question: "Question", next_step: "Next step"};
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

let session = null, coached = null, reading = null, failed = null, fresh = false, busy = false, exampleId, target;

async function api(path, body, method) {
  const init = body === undefined ? {method: method || "GET"} : {
    method: method || "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)};
  const response = await fetch(path, init);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(typeof result.detail === "string" ? result.detail : "Check the submitted fields.");
  return result;
}

let toastTimer;
function toast(text, kind = "info") {
  const box = byId("message");
  clearTimeout(toastTimer);
  box.textContent = text || "";
  box.dataset.kind = kind;
  if (text && box.showPopover) { try { box.hidePopover(); } catch { /* not open */ } box.showPopover(); }
  box.classList.toggle("is-visible", !!text);
  if (text && kind !== "error") toastTimer = setTimeout(() => box.classList.remove("is-visible"), 3800);
}

async function run(action) {
  if (busy) return;
  busy = true;
  document.body.classList.add("is-busy");
  try { const done = await action(); if (done) toast(done); }
  catch (error) { toast(error.message, "error"); }
  finally {
    busy = false;
    document.body.classList.remove("is-busy");
    // A turn arrived mid-action: show it once the reply has had a moment to land.
    if (refreshQueued) setTimeout(liveRefresh, 1200);
  }
}

/* Live updates: the server sends the session revision whenever turns, their order or the status change
   (for example a turn confirmed in the Meet extension). Re-read only when it is newer than what is shown. */
let events = null, refreshQueued = false;
function follow() {
  const id = session?.status === "active" ? session.session_id : null;
  if (events && events.sessionId === id) return;
  events?.close();
  events = null;
  if (!id) return;
  events = new EventSource(endpoint("v2") + "/events");
  events.sessionId = id;
  events.addEventListener("revision", event => {
    if (events?.sessionId !== session?.session_id) return;
    const {revision} = JSON.parse(event.data);
    if (!(revision <= session.revision)) void liveRefresh();
  });
  events.addEventListener("gone", () => { events?.close(); events = null; });
}
async function liveRefresh() {
  if (reading || busy) { refreshQueued = true; return; }
  refreshQueued = false;
  const focused = document.activeElement?.closest?.(".turn")?.dataset.id;
  try { await refresh(); } catch { return; }   // the Refresh button stays available as a fallback
  if (focused) document.querySelector('.turn[data-id="' + CSS.escape(focused) + '"]')?.focus({preventScroll: true});
}

const endpoint = version => "/api/" + version + "/sessions/" + encodeURIComponent(session.session_id);
const speakerName = speaker => speaker === "customer" ? "Customer" : "You";

function findingsByTurn() {
  if (!coached) return new Map();
  // The server places each quote (exact, non-overlapping [start, end) spans) and numbers them in reading order.
  const known = new Set(session.turns.map(t => t.turn_id));
  const map = new Map();
  for (const f of [...coached.result.advice.findings].sort((a, b) => a.n - b.n)) {
    if (known.has(f.turn_id)) map.set(f.turn_id, [...(map.get(f.turn_id) || []), f]);
  }
  return map;
}

function markedText(text, findings) {
  const parts = [];
  let cursor = 0;
  for (const f of [...findings].sort((a, b) => a.start - b.start)) {
    if (f.start < cursor || text.slice(f.start, f.end) !== f.quote) continue;
    parts.push(text.slice(cursor, f.start));
    parts.push(h("mark", {style: "--n:" + f.n + ";--len:" + f.quote.length, "data-kind": f.kind, "data-n": f.n, "aria-label": "evidence " + f.n + ": " + f.quote}, f.quote));
    cursor = f.end;
  }
  parts.push(text.slice(cursor));
  return parts;
}

function timeLabel(turnId) {
  const time = coached?.result.timing?.[turnId];
  if (!time) return "";
  const s = Math.floor(time.start_ms / 1000);
  return " · " + Math.floor(s / 60) + ":" + pad(s % 60);
}

function note(f) {
  return h("div", {class: "note", "data-kind": f.kind, "data-n": f.n, style: "--n:" + f.n}, [
    h("p", {class: "note-kind"}, [h("span", {class: "cite", text: f.n, "aria-hidden": "true"}), KIND[f.kind] + timeLabel(f.turn_id)]),
    h("p", {class: "note-quote", text: f.quote}),
    h("p", {class: "note-text", text: f.observation})]);
}

// Show, verbatim, which approved facts the reply quotes. Exact matches only: never claim a paraphrase.
const usedFacts = reply => reply ? session.product.facts.filter(f => f && reply.includes(f)) : [];
function factMarked(reply) {
  const parts = [];
  let rest = reply;
  for (const fact of usedFacts(reply)) {
    const at = rest.indexOf(fact);
    if (at < 0) continue;
    parts.push(rest.slice(0, at), h("span", {class: "fact", title: "Approved fact", text: fact}));
    rest = rest.slice(at + fact.length);
  }
  parts.push(rest);
  return parts;
}
// The reply with each cited part numbered where it ends, matching the numbers on the customer's words.
function citedReply(reply, parts, findings) {
  const byQuote = new Map(findings.map(f => [f.quote, f]));
  const out = [];
  let cursor = 0;
  parts.forEach((part, index) => {
    const cited = part.quotes.map(q => byQuote.get(q)).filter(Boolean);
    if (!cited.length || part.start < cursor) return;
    out.push(...factMarked(reply.slice(cursor, part.start)));
    out.push(h("span", {class: "part", tabindex: "0", "data-n": cited.map(f => f.n).join(" "), style: "--i:" + index}, [
      ...factMarked(reply.slice(part.start, part.end)),
      h("span", {class: "part-cites", "aria-label": "answers " + cited.map(f => "their " + (KIND[f.kind] || "point").toLowerCase()
        + ", “" + (f.quote.length > 48 ? f.quote.slice(0, 46) + "…" : f.quote) + "”").join(" and ")},
        cited.map(f => h("span", {class: "cite", "data-kind": f.kind, text: f.n})))]));
    cursor = part.end;
  });
  out.push(...factMarked(reply.slice(cursor)));
  return out;
}
// Pointing at a part of the reply lights the customer's words it answers, and the other way round.
function linkParts(target, on) {
  const item = target.closest?.("#reply .part, .turn mark[data-n]");
  if (!item) return;
  const ns = String(item.dataset.n).split(" ");
  const pair = item.tagName === "MARK"
    ? [...document.querySelectorAll("#reply .part")].filter(p => p.dataset.n.split(" ").some(n => ns.includes(n)))
    : [...document.querySelectorAll(".turn mark[data-n]")].filter(m => ns.includes(m.dataset.n));
  for (const other of [item, ...pair]) other.classList.toggle("is-linked", on);
}
for (const [type, on] of [["pointerover", true], ["pointerout", false], ["focusin", true], ["focusout", false]]) {
  document.addEventListener(type, event => linkParts(event.target, on));
}
function draft(result, findings) {
  const reply = result.advice.suggested_reply;
  const tone = result.sentiment.label ? " Tone of the customer’s line: " + result.sentiment.label + "." : "";
  const cites = findings.map((f, i) => h("button", {type: "button", class: flyNext ? "cite is-pending" : "cite", "data-kind": f.kind, "data-n": f.n, style: "--after:" + (findings.length - i - 1),
    "data-quote": "“" + (f.quote.length > 64 ? f.quote.slice(0, 62) + "…" : f.quote) + "”",
    "aria-label": "Show evidence " + f.n + ", " + KIND[f.kind].toLowerCase() + ": " + f.quote, text: f.n,
    onclick: event => { delete event.currentTarget.dataset.away; showEvidence(f.n); }}));
  return h("li", {class: "turn draft" + (reply ? "" : " is-empty"), "data-speaker": "salesperson"}, [
    h("div", {class: "who"}, [h("span", {class: "role", text: "You"}), h("span", {class: "num", text: "draft"})]),
    h("div", {class: "draft-body"}, [h("div", {class: "draft-card"}, [
      h("p", {class: "draft-kind"}, reply ? ["Say next", cites.length && h("span", {class: "rests"}, [h("span", {class: "rests-label", text: "Based on"}), ...cites])] : ["No reply suggested"]),
      h("p", {class: "reply", id: "reply"}, reply ? citedReply(reply, result.advice.reply_parts || [], findings) : ["Not enough evidence for a reply yet. Ask a question rather than guess."]),
      usedFacts(reply).length > 0 && h("p", {class: "fact-note"}, [h("span", {class: "fact-mark", "aria-hidden": "true"}), "Approved fact"]),
      result.reply_check?.status === "replaced" && h("p", {class: "fact-note", role: "note",
        text: "The model’s reply promised “" + result.reply_check.unsupported_claims.join("”, “") +
          "”, which isn’t in your approved facts, so a safe reply is shown instead. Add the fact if it’s true."}),
      h("div", {class: "draft-actions"}, [
        reply && h("button", {type: "button", class: "primary", id: "copy-reply", onclick: copyReply}, [h("span", {class: "icon-copy", "aria-hidden": "true"}), h("span", {class: "copy-label", text: "Copy reply"})]),
        h("button", {type: "button", class: "needs-examples", onclick: openFeedback, text: "Correct this reply"})]),
      h("details", {class: "about", ontoggle: event => { if (event.target.open) event.target.scrollIntoView({block: "nearest", behavior: reduceMotion.matches ? "auto" : "smooth"}); }}, [h("summary", {text: "About this reply"}),
        h("p", {text: "Drafted only from the lines you reviewed and your approved facts." + tone}),
        h("p", {class: "model-id", title: result.model, text: result.provider === "claude"
          ? "Written by Claude through Anthropic’s API, so these lines were sent to Anthropic."
          : "Runs on the Ollama model set up for this app."})])])])]);
}

function showEvidence(n) {
  const mark = document.querySelector('mark[data-n="' + n + '"]');
  if (!mark) return;
  holdUntil = performance.now() + 1400;
  mark.scrollIntoView({block: "center", behavior: reduceMotion.matches ? "auto" : "smooth"});
  link(n, true);
  for (const el of [mark, document.querySelector('.note[data-n="' + n + '"]')].filter(Boolean)) {
    el.classList.remove("is-flash");
    void el.offsetWidth;
    el.classList.add("is-flash");
  }
}

let holdUntil = 0;
function link(n, force) {
  if (!force && performance.now() < holdUntil) return;
  const list = byId("turns");
  list.classList.toggle("is-linking", n != null);
  for (const el of list.querySelectorAll("[data-n]")) el.classList.toggle("is-linked", n != null && el.dataset.n === String(n));
}

let lastCount = 0, flyNext = false, usingKeyboard = false;
addEventListener("keydown", () => { usingKeyboard = true; }, true);
addEventListener("pointerdown", () => { usingKeyboard = false; }, true);
const settled = () => new Promise(resolve => {
  const done = () => { removeEventListener("scrollend", done); clearTimeout(timer); resolve(); };
  const timer = setTimeout(done, 800);
  addEventListener("scrollend", done);
});
function render() {
  clearThread();
  byId("setup").hidden = true;
  byId("session").hidden = false;
  document.title = session.product.name + " · Pitch Lens";
  const customers = session.turns.filter(t => t.speaker === "customer").length;
  byId("eyebrow").textContent = (session.status === "active" ? "Open session" : "Ended session") + " · " +
    session.turns.length + (session.turns.length === 1 ? " reviewed turn" : " reviewed turns");
  byId("name").textContent = session.product.name;
  const facts = session.product.facts;
  byId("facts-count").textContent = facts.length ? facts.length + (facts.length === 1 ? " approved fact" : " approved facts") : "No approved facts";
  byId("facts-list").replaceChildren(...facts.map(f => h("li", {text: f})));
  byId("facts-view").classList.toggle("is-empty", !facts.length);
  byId("compose").hidden = session.status !== "active";
  byId("disclosure").hidden = !customers;

  const marks = findingsByTurn();
  const list = byId("turns");
  const items = [];
  const readingIndex = reading ? session.turns.findIndex(t => t.turn_id === reading) : -1;
  session.turns.forEach((turn, i) => {
    const mine = marks.get(turn.turn_id) || [];
    const isTarget = coached?.turnId === turn.turn_id;
    const customer = turn.speaker === "customer";
    const li = h("li", {class: "turn", "data-speaker": turn.speaker, "data-id": turn.turn_id}, [
      h("div", {class: "who"}, [h("span", {class: "role", text: speakerName(turn.speaker)}), h("span", {class: "num", text: pad(i + 1)}),
        mine.length > 0 && h("span", {class: "pins", "aria-hidden": "true"}, mine.map(f => h("span", {class: "cite", "data-kind": f.kind, "data-n": f.n, text: f.n}))),
        customer && h("button", {type: "button", class: "coach-btn", "aria-label": "Coach turn " + (i + 1),
          "aria-pressed": String(isTarget), onclick: () => run(() => analyze(turn))}, isTarget ? ["Coach", h("span", {class: "again", text: "again"})] : ["Coach"])]),
      h("div", {class: "line"}, [h("p", {class: "said"}, markedText(turn.text, mine))]),
      h("div", {class: "aside"}, [h("div", {class: "aside-inner"}, mine.map(note))])]);
    if (customer) {
      li.tabIndex = -1;
      li.setAttribute("aria-label", "Customer, turn " + (i + 1) + ": " + turn.text);
      li.addEventListener("keydown", event => { if (event.key === "Enter" && event.target === li) { event.preventDefault(); void run(() => analyze(turn)); } });
    }
    if (customer) li.addEventListener("click", event => {
      if (event.target.closest("button, a") || !getSelection().isCollapsed) return;
      void run(() => analyze(turn));
    });
    li.classList.toggle("is-target", isTarget || reading === turn.turn_id);
    if (customer && turn === session.turns.findLast(x => x.speaker === "customer")) li.classList.add("is-latest");
    if (i >= lastCount && lastCount && !fresh) li.classList.add("is-new");
    if (readingIndex >= 0 && i <= readingIndex && i >= readingIndex - 11) li.classList.add("in-context");
    if (reading === turn.turn_id) {
      li.classList.add("is-reading");
      li.querySelector(".line").append(h("p", {class: "reading", role: "status"}, [h("span", {class: "dots", "aria-hidden": "true"}),
        "Reading " + (Math.min(readingIndex, 11) + 1) + " lines and " + facts.length + (facts.length === 1 ? " fact" : " facts")]));
    }
    if (isTarget && !mine.length) li.querySelector(".aside-inner").append(h("div", {class: "note is-quiet is-landed"}, [
      h("p", {class: "note-kind", text: "Nothing to mark"}),
      h("p", {class: "note-text", text: "No goal, concern, question or next step in this line. The reply draws on the lines before it."})]));
    items.push(li);
    if (failed?.turnId === turn.turn_id) items.push(h("li", {class: "turn failure", "data-speaker": "salesperson"}, [
      h("div", {class: "who"}, [h("span", {class: "role", text: "Coach"}), h("span", {class: "num", text: "error"})]),
      h("div", {class: "draft-body"}, [h("div", {class: "draft-card", role: "alert"}, [
        h("p", {class: "draft-kind", text: "No coaching this time"}),
        h("p", {class: "reply", text: failed.message}),
        h("div", {class: "draft-actions"}, [h("button", {type: "button", class: "primary", onclick: () => run(() => analyze(turn)), text: "Try again"})])])])]));
    if (isTarget) items.push(draft(coached.result, [...marks.values()].flat()));
  });
  lastCount = session.turns.length;
  byId("composer-num").textContent = pad(session.turns.length + 1);
  if (!session.turns.length) items.push(h("li", {class: "empty"}, [h("p", {class: "said", text: "No turns yet."}),
    h("p", {class: "hint", text: "Confirm turns in the Meet extension and refresh, or type the first one below."})]));
  list.classList.toggle("is-fresh", fresh && !reduceMotion.matches);
  list.classList.toggle("is-flying", fresh && flyNext);
  list.classList.remove("is-linking");
  list.replaceChildren(...items);
  for (const who of list.querySelectorAll('.turn[data-speaker="customer"] .who')) who.style.setProperty("--role-w", who.querySelector(".role").offsetWidth + "px");
  clearNotes();
  layoutNotes();
  drawMap();
  follow();
  if (fresh) { fresh = false; setTimeout(() => list.classList.remove("is-fresh"), 2400); }
}

/* Evidence map: the whole call drawn to scale beside the transcript — every turn, every numbered piece of
   evidence (each dot arrives with its note), and a bracket for the part you are reading. Click to jump. */
const evmap = h("nav", {class: "evmap", "aria-label": "Evidence map", hidden: true});
document.body.append(evmap);
function drawMap() {
  const script = byId("turns");
  const rows = [...script.querySelectorAll(":scope > li.turn:not(.draft):not(.failure)")];
  // Only on calls long enough to need an overview (taller than one and a half screens).
  // The transcript alone decides (not the draft or composer), so coaching never changes whether the map shows.
  const span = rows.length ? rows.at(-1).getBoundingClientRect().bottom - rows[0].getBoundingClientRect().top : 0;
  if (!session || byId("session").hidden || innerWidth < 1280 || span < innerHeight * 1.5) { evmap.hidden = true; return; }
  evmap.hidden = false;
  const box = script.getBoundingClientRect(), top = box.top + scrollY, height = box.height, H = evmap.clientHeight;
  const flying = script.classList.contains("is-flying");
  const parts = rows.map(li => {
    const r = li.getBoundingClientRect();
    return h("button", {type: "button", tabindex: "-1", "aria-hidden": "true",
      class: "evmap-turn" + (li.dataset.speaker === "customer" ? " is-customer" : "") + (li.classList.contains("is-target") ? " is-target" : ""),
      style: `top:${(r.top + scrollY - top) / height * 100}%;height:${Math.max(3, r.height / height * H - 4)}px`,
      onclick: () => li.scrollIntoView({block: "center", behavior: reduceMotion.matches ? "auto" : "smooth"})});
  });
  for (const mk of script.querySelectorAll("mark[data-n]")) {
    const r = mk.getBoundingClientRect(), note = document.querySelector('.note[data-n="' + mk.dataset.n + '"]');
    parts.push(h("button", {type: "button", class: "evmap-dot cite" + (flying && note && !note.classList.contains("is-landed") ? " is-waiting" : ""),
      "data-kind": mk.dataset.kind, "data-n": mk.dataset.n, "aria-label": "Jump to evidence " + mk.dataset.n,
      style: `top:${(r.top + r.height / 2 + scrollY - top) / height * 100}%`,
      onclick: () => showEvidence(Number(mk.dataset.n))}));
  }
  parts.push(h("span", {class: "evmap-view", "aria-hidden": "true"}));
  evmap.replaceChildren(...parts);
  syncMap();
}
function syncMap() {
  const view = evmap.querySelector(".evmap-view");
  if (!view || evmap.hidden) return;
  const r = byId("turns").getBoundingClientRect();
  const from = Math.max(0, (64 - r.top) / r.height), to = Math.min(1, (innerHeight - r.top) / r.height);
  view.style.top = from * 100 + "%";
  view.style.height = Math.max(0, to - from) * 100 + "%";
  view.hidden = from <= 0 && to >= 1;
}
function mapArrive(n) {
  const dot = evmap.querySelector('.evmap-dot[data-n="' + n + '"]');
  if (!dot?.classList.contains("is-waiting")) return;
  dot.classList.remove("is-waiting");
  dot.animate([{transform: "translate(-50%,-50%) scale(1)"}, {transform: "translate(-50%,-50%) scale(1.25)", offset: .45}, {transform: "translate(-50%,-50%) scale(1)"}], {duration: 380, easing: "cubic-bezier(.22,1,.36,1)"});
}
addEventListener("scroll", () => requestAnimationFrame(syncMap), {passive: true});
addEventListener("resize", drawMap);
document.fonts?.ready.then(() => session && drawMap());

// Margin notes hang from the line they cite; push any that would collide with the note above.
const wide = matchMedia("(min-width:1100px)");
function layoutNotes() {
  let floor = -Infinity;
  for (const box of document.querySelectorAll(".script .aside-inner")) {
    box.style.translate = "";
    if (!wide.matches || !box.children.length) continue;
    const top = box.getBoundingClientRect().top + scrollY;
    const shift = Math.max(0, floor + 16 - top);
    if (shift) box.style.translate = "0 " + shift + "px";
    floor = top + shift + box.getBoundingClientRect().height;
  }
}
addEventListener("resize", layoutNotes);

const canHover = matchMedia("(hover:hover)");
/* Second signature: pointing at a badge in "uses ①②③" draws a hairline from the reply to the note it rests on. */
let thread;
function drawThread(badge) {
  thread?.remove();
  thread = null;
  badge.classList.remove("show-tip");
  const note = document.querySelector('.note[data-n="' + badge.dataset.n + '"]');
  const pin = note?.querySelector(".note-kind .cite");
  const p = pin?.getBoundingClientRect();
  // No visible note to point at: fall back to the quote tooltip.
  if (!pin || innerWidth < 700 || getComputedStyle(note).opacity === "0" || p.bottom < 64 || p.top > innerHeight) {
    badge.dataset.tip = p && (p.bottom < 64 || p.top > innerHeight) ? "Note " + badge.dataset.n + " is " + (p.bottom < 64 ? "above" : "below") : badge.dataset.quote;
    badge.classList.add("show-tip");
    return;
  }
  const a = badge.getBoundingClientRect(), card = badge.closest(".draft-card").getBoundingClientRect();
  const bx = a.left + a.width / 2, y2 = p.top + p.height / 2, r = 8;
  let d;
  if (p.left > card.right) {
    // Margin note: up out of the badge into the card's top padding, right to the channel between the columns,
    // up (or down) the channel, then into the circle's left side. Crosses no text and no other badge.
    const lane = card.top - 10, cx = p.left - 14, x2 = p.left - 1, up = y2 < lane ? -1 : 1;
    d = `M${bx},${a.top - 1} V${lane + r} Q${bx},${lane} ${bx + r},${lane} H${cx - r} Q${cx},${lane} ${cx},${lane + up * r} V${y2 - up * r} Q${cx},${y2} ${cx + r},${y2} H${x2}`;
  } else {
    // Inline note above the draft: up out of the badge, through the gap above the card, left to the gutter, up, in.
    const lane = card.top - 10, cx = Math.min(p.left - 14, card.left - 12), x2 = p.left - 1;
    d = `M${bx},${a.top - 1} V${lane + r} Q${bx},${lane} ${bx - r},${lane} H${cx + r} Q${cx},${lane} ${cx},${lane - r} V${y2 + r} Q${cx},${y2} ${cx + r},${y2} H${x2}`;
  }
  const ns = "http://www.w3.org/2000/svg";
  thread = document.createElementNS(ns, "svg");
  thread.setAttribute("class", "thread");
  thread.setAttribute("aria-hidden", "true");
  Object.assign(thread.style, {left: scrollX + "px", top: scrollY + "px", width: innerWidth + "px", height: innerHeight + "px", color: getComputedStyle(badge).backgroundColor});
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", d);
  thread.append(path);
  document.body.append(thread);
  note.classList.add("is-threaded");
  evmap.querySelector('.evmap-dot[data-n="' + badge.dataset.n + '"]')?.classList.add("is-linked");
  const length = path.getTotalLength();
  path.style.strokeDasharray = length;
  if (!reduceMotion.matches) path.animate([{strokeDashoffset: length}, {strokeDashoffset: 0}], {duration: 320, easing: "cubic-bezier(.22,1,.36,1)"});
}
function clearThread() {
  thread?.remove();
  thread = null;
  for (const el of document.querySelectorAll(".show-tip, .is-threaded, .evmap .is-linked")) el.classList.remove("show-tip", "is-threaded", "is-linked");
}
document.addEventListener("pointerover", event => { const badge = event.target.closest?.(".rests .cite"); if (badge) drawThread(badge); });
document.addEventListener("pointerout", event => { if (event.target.closest?.(".rests .cite")) clearThread(); });
document.addEventListener("focusin", event => { const badge = event.target.closest?.(".rests .cite"); clearThread(); if (badge) drawThread(badge); });
addEventListener("scroll", clearThread, {passive: true});

for (const type of ["mouseover", "focusin"]) byId("turns").addEventListener(type, event => {
  if (type === "mouseover" && !canHover.matches) return;
  if (event.target.closest(".rests")) return;
  const el = event.target.closest("[data-n]");
  link(el ? el.dataset.n : null);
});
byId("turns").addEventListener("mouseleave", () => link(null));

async function analyze(turn) {
  coached = null;
  failed = null;
  reading = turn.turn_id;
  render();
  // Keep the chosen line and its "Reading…" chip on screen while the model works.
  const chip = document.querySelector(".turn.is-reading .reading");
  const lineTop = chip ? chip.closest(".turn").getBoundingClientRect().top : 0;
  const over = chip ? Math.min(chip.getBoundingClientRect().bottom + 40 - innerHeight, lineTop - 96) : 0;
  if (over > 0) scrollBy({top: over, behavior: reduceMotion.matches ? "auto" : "smooth"});
  try {
    const result = await api(endpoint("v2") + "/analysis", {turn_id: turn.turn_id});
    coached = {turnId: turn.turn_id, result};
    fresh = true;
    flyNext = !reduceMotion.matches && wide.matches && result.advice.findings.length > 0;
  } catch (error) {
    const message = /unavailable|invalid evidence/i.test(error.message)
      ? "Couldn’t reach the model, or it quoted words that aren’t in this call. Nothing was changed."
      : error.message;
    failed = {turnId: turn.turn_id, message};
  } finally {
    reading = null;
    render();
  }
  // Land on the answer: bring the chosen line and the whole reply into view, keeping the line on screen.
  // Below 1100px the notes unfold inline, so measure only once they have their final height.
  if (!wide.matches) await Promise.all(document.getAnimations()
    .filter(anim => anim.animationName === "unfold").map(anim => anim.finished.catch(() => {})));
  const line = document.querySelector(".turn.is-target");
  const anchor = document.querySelector(".draft .draft-card, .failure .draft-card") || line;
  const top = line.getBoundingClientRect().top, bottom = anchor.getBoundingClientRect().bottom;
  const maxDelta = document.documentElement.scrollHeight - innerHeight - scrollY;
  let delta = Math.max(0, Math.min(bottom + 32 - innerHeight, top - 88, maxDelta));
  // Never leave a margin note half hidden under the sticky bar: scroll past it, or back to show it whole.
  for (const box of wide.matches ? document.querySelectorAll(".script .aside-inner") : []) {
    const r = box.getBoundingClientRect(), edge = scrollY + delta + 64;
    const boxTop = r.top + scrollY, boxBottom = boxTop + r.height;
    if (!r.height || boxTop >= edge || boxBottom <= edge) continue;
    const past = delta + boxBottom - edge + 12, back = boxTop - 72 - scrollY;
    if (past <= Math.min(top - 72, maxDelta)) delta = past;
    else if (bottom - back <= innerHeight - 8) delta = back;
  }
  // Let the top edge fall between rows, never through a sentence: pull back to the row's top if the card still fits.
  const bar = document.querySelector(".bar").getBoundingClientRect().bottom;
  const edgeAt = scrollY + delta + bar + 4;
  for (const row of document.querySelectorAll(".doc-head, .disclosure, .script > li")) {
    const r = row.getBoundingClientRect(), rowTop = r.top + scrollY, rowBottom = rowTop + r.height;
    if (rowTop >= edgeAt || rowBottom <= edgeAt + 2) continue;
    const back = rowTop - bar - scrollY, past = rowBottom - bar - scrollY;
    if (bottom - back <= innerHeight - 8) delta = back;
    else if (past <= Math.min(top - bar - 8, maxDelta)) delta = past;
    else delta = back;   // show the whole row; the reply card may continue below the fold
    break;
  }
  if (Math.abs(delta) > 1) {
    scrollBy({top: delta, behavior: reduceMotion.matches ? "auto" : "smooth"});
    await settled();
  }
  drawMap();
  if (flyNext) { flyNext = false; fly(); }
  else if (coached) for (const badge of document.querySelectorAll(".rests .cite")) {
    const note = document.querySelector('.note[data-n="' + badge.dataset.n + '"]')?.getBoundingClientRect();
    if (note && (note.bottom < 64 || note.top > innerHeight)) markAway(badge, note.bottom < 64 ? "above" : "below");
  }
  const focusTarget = byId("copy-reply") || document.querySelector(".failure .primary, .draft .draft-actions button") || line.querySelector(".coach-btn");
  focusTarget?.focus({preventScroll: true, focusVisible: usingKeyboard});
  if (coached) {
    const count = coached.result.advice.findings.length;
    byId("announce").textContent = (count ? count + (count === 1 ? " piece" : " pieces") + " of evidence marked. " : "No evidence marked. ") +
      (coached.result.advice.suggested_reply ? "Reply ready." : "No reply suggested.");
  }
}

async function copyReply() {
  const text = coached?.result.advice.suggested_reply;
  if (!text) return;
  const button = byId("copy-reply");
  try {
    await navigator.clipboard.writeText(text);
    button.classList.add("is-done");
    button.querySelector(".copy-label").textContent = "Copied";
    setTimeout(() => { button.classList.remove("is-done"); button.querySelector(".copy-label").textContent = "Copy reply"; }, 1800);
  } catch { getSelection().selectAllChildren(byId("reply")); toast("Reply selected. Press Ctrl+C to copy it."); }
}

function openFeedback() {
  target = session.turns.find(t => t.turn_id === coached.turnId);
  exampleId = crypto.randomUUID();
  byId("contribute").reset();
  byId("excerpt").value = coached.result.contribution_preview || "";
  byId("original").value = coached.result.advice.suggested_reply || "";
  byId("feedback").showModal();
  byId("correction").focus({focusVisible: usingKeyboard});
}

function submit(id, action) {
  byId(id).addEventListener("submit", event => { event.preventDefault(); void run(action); });
}

// First run: the example reply quotes the first approved fact you type, the way a real reply would.
const specFact = byId("spec-fact");
const syncSpecimen = () => {
  const fact = byId("facts").value.split("\n").map(x => x.trim()).find(Boolean);
  // Quote the fact as written; if it is long, stop at a word boundary and put the ellipsis outside the mark.
  const text = fact ? (/[.!?]$/.test(fact) ? fact : fact + ".") : "The monthly price is $20 per seat.";
  const cut = text.length > 90 ? text.slice(0, text.lastIndexOf(" ", 88)) : text;
  specFact.textContent = cut;
  byId("spec-more").textContent = cut === text ? "" : "…";
  specFact.classList.toggle("is-sample", !fact);
};
byId("facts").addEventListener("input", syncSpecimen);
const startButton = byId("setup").querySelector("button.primary");
const syncStart = () => { startButton.disabled = !byId("product").value.trim(); byId("start-hint").hidden = !startButton.disabled; };
byId("product").addEventListener("input", syncStart);
syncStart();
submit("setup", async () => {
  session = await api("/api/v1/sessions", {product: {name: byId("product").value,
    facts: byId("facts").value.split("\n").map(s => s.trim()).filter(Boolean)}});
  history.replaceState(null, "", "/coach?session=" + encodeURIComponent(session.session_id));
  coached = failed = null;
  render();
  byId("words").focus();
});

// The server keeps the latest coaching with the session and drops it once later reviews change its context.
const restoreCoaching = () => { coached = session.coaching ? {turnId: session.coaching.turn_id, result: session.coaching} : null; };
async function refresh() {
  session = await api(endpoint("v2"));
  if (!failed) restoreCoaching();   // keep a failed attempt on screen rather than an older result
  render();
}
byId("refresh").addEventListener("click", () => run(async () => { await refresh(); return "Conversation is up to date."; }));

submit("compose", async () => {
  const role = new FormData(byId("compose")).get("role");
  await api(endpoint("v1") + "/turns", {speaker: role, text: byId("words").value});
  byId("words").value = "";
  setSpeaker(role === "customer" ? "salesperson" : "customer");
  await refresh();
  byId("turns").lastElementChild?.scrollIntoView({block: "nearest"});
});
function setSpeaker(role) {
  byId("compose").querySelector('input[value="' + role + '"]').checked = true;
  byId("composer-role").textContent = speakerName(role);
  byId("words").dataset.speaker = role;
  byId("words").placeholder = role === "customer" ? "What did the customer say?" : "What did you say?";
}
byId("compose").addEventListener("change", event => { if (event.target.name === "role") setSpeaker(event.target.value); });
byId("words").addEventListener("keydown", event => {
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) byId("compose").requestSubmit();
});

submit("contribute", async () => {
  await api(endpoint("v2") + "/examples", {example_id: exampleId, turn_id: target.turn_id,
    excerpt: byId("excerpt").value, original_suggestion: byId("original").value,
    correction: byId("correction").value, use_case: byId("use-case").value, training_consent: byId("agree").checked});
  byId("feedback").close();
  return "Saved the reviewed training example locally.";
});

const contribute = byId("contribute");
contribute.addEventListener("input", () => {
  const ok = contribute.checkValidity();
  byId("save-example").disabled = !ok;
  byId("save-hint").hidden = ok;
});
contribute.addEventListener("reset", () => setTimeout(() => contribute.dispatchEvent(new Event("input"))));
const factsView = byId("facts-view");
document.addEventListener("click", event => { if (factsView.open && !factsView.contains(event.target)) factsView.open = false; });
factsView.addEventListener("focusout", event => { if (!factsView.contains(event.relatedTarget)) factsView.open = false; });
factsView.addEventListener("keydown", event => { if (event.key === "Escape") { factsView.open = false; factsView.querySelector("summary").focus(); } });

/* Signature: each quoted phrase lifts off the transcript and becomes the quote in its margin note.
   Measured in document coordinates, so scrolling during the flight can't knock it off course. */
function markAway(badge, where) {
  badge.dataset.away = where;
  badge.setAttribute("aria-label", badge.getAttribute("aria-label").replace(/ \(note (above|below)\)$/, "") + " (note " + where + ")");
}
function reveal(note, firstLine = 0, landed = false) {
  note.classList.add("is-landed");
  const quote = note.querySelector(".note-quote");
  // The first line is already in place; the rest of the quote unrolls beneath it, and the quote marks settle in.
  if (firstLine && quote) quote.animate([{clipPath: `inset(0 0 calc(100% - ${firstLine}px) 0)`}, {clipPath: "inset(0 0 0 0)"}], {duration: 260, easing: "cubic-bezier(.22,1,.36,1)"});
  if (!landed) for (const pseudo of ["::before", "::after"]) quote?.animate([{opacity: 0}, {opacity: 1}], {duration: 200, pseudoElement: pseudo});
  for (const part of note.querySelectorAll(".note-kind, .note-text")) part.animate([{opacity: 0, transform: "translateY(2px)"}, {opacity: 1, transform: "none"}], {duration: 280, easing: "cubic-bezier(.22,1,.36,1)"});
}
try { CSS.registerProperty({name: "--fade", syntax: "<length>", inherits: false, initialValue: "0px"}); } catch { /* already registered */ }
function fly() {
  const list = byId("turns");
  let last = 0, nextLaunch = 40;
  const lineRects = el => { const r = document.createRange(); r.selectNodeContents(el.firstChild); return [...r.getClientRects()]; };
  for (const mark of document.querySelectorAll(".script mark[data-n]")) {
    const note = document.querySelector('.note[data-n="' + mark.dataset.n + '"]');
    const target = note?.querySelector(".note-quote");
    if (!target) continue;
    const src = lineRects(mark), dst = lineRects(target);
    const from = src[0], to = dst[0];
    const onScreen = r => r.top >= 64 && r.bottom <= innerHeight - 8;
    if (!from || !to || !onScreen(from) || !onScreen(target.getBoundingClientRect())) {
      reveal(note);
      document.querySelector('.rests .cite[data-n="' + mark.dataset.n + '"]')?.classList.remove("is-pending");
      const badge = document.querySelector('.rests .cite[data-n="' + mark.dataset.n + '"]');
      if (badge) markAway(badge, target.getBoundingClientRect().top < 64 ? "above" : "below");
      continue;
    }
    const m = getComputedStyle(mark), t = getComputedStyle(target), said = getComputedStyle(mark.closest(".said"));
    const fs = parseFloat(m.fontSize), ft = parseFloat(t.fontSize), lhS = parseFloat(said.lineHeight);
    const box = target.getBoundingClientRect();
    // One continuous element. It travels on the compositor (transform: scale) for most of the path, switches to the
    // note's real type size for the last few frames, and folds into the note's own wrap (quote marks included) just
    // before it lands, so the landed frame is the note itself: nothing reflows afterwards.
    const ghost = h("span", {class: "ghost", "data-kind": mark.dataset.kind, "aria-hidden": "true", text: mark.textContent});
    const yc = from.top + from.height / 2, cEnd = box.top + parseFloat(t.lineHeight) / 2, top0 = yc - fs * .7;
    Object.assign(ghost.style, {left: from.left + scrollX + "px", top: top0 + scrollY + "px", fontSize: fs + "px", letterSpacing: m.letterSpacing});
    document.body.append(ghost);
    const em = px => px / fs + "em", full = ghost.scrollWidth + 2;
    const dx = box.left - from.left, dyEnd = cEnd - yc;
    // Rise into the gap above the line, never into the row above it.
    const above = mark.closest("li").previousElementSibling?.querySelector(".said, .line") || document.querySelector(".doc-head");
    const aboveBottom = above ? [...above.getClientRects()].at(-1).bottom : 0;
    const rise = Math.max(0, Math.min(lhS * 1.15, from.top - aboveBottom - 6, from.top - 64 - lhS * .5));
    const P = [0, .1, .4, .7, .85, .851, .859, .86, 1];
    const v = [fs, fs * 1.02, fs - (fs - ft) * .3, fs - (fs - ft) * .75, ft * 1.06, ft * 1.06, ft * 1.05, ft * 1.05, ft];
    const font = v.map((size, i) => i < 5 ? fs : ft);
    const c = [0, -rise, -rise, dyEnd * .3 - rise * .8, dyEnd * .86, dyEnd * .86, dyEnd * .88, dyEnd * .88, dyEnd];
    const x = [0, 0, dx * .55, dx * .94, dx, dx, dx, dx, dx];
    const wrapped = i => i >= 7;
    const noteWidth = box.width / ft + "em";
    const frames = P.map((offset, i) => ({offset,
      transform: `translate(${x[i]}px,${yc + c[i] - v[i] * .7 - top0}px) scale(${v[i] / font[i]})`,
      fontSize: font[i] + "px", letterSpacing: i < 2 ? m.letterSpacing : t.letterSpacing,
      whiteSpace: wrapped(i) ? "normal" : "nowrap", overflow: wrapped(i) ? "visible" : "hidden",
      clipPath: wrapped(i) ? (i === 7 ? "inset(0 0 calc(100% - 1.4em) -1em)" : "inset(0 0 0 -1em)") : "inset(-2em -2em -2em -2em)",
      color: i < 2 ? m.color : t.color}));
    // The visible width only moves while the trailing edge is fully soft, so no glyph is ever cut by a hard edge.
    // Clamped to the margin column while travelling; narrows to the note's first line (a word boundary) before the fold.
    const open = em(from.width + .5), firstLine = to.width / ft + "em";
    // Sample the real path densely so the visible line never passes the column edge between keyframes.
    const at = (arr, q) => { for (let i = 1; i < P.length; i++) if (q <= P[i]) { const k = (q - P[i - 1]) / (P[i] - P[i - 1]); return arr[i - 1] + (arr[i] - arr[i - 1]) * k; } return arr.at(-1); };
    const clampAt = q => em(Math.min(full, Math.max(fs * 2, (box.right - 6 - (from.left + at(x, q))) * fs / at(v, q))));
    const widths = [[0, open, 0], [.1, open, 0], [.16, open, 28], ...[.22, .28, .34, .4, .46, .52, .58, .64, .7, .76].map(q => [q, clampAt(q), 28]),
      [.8, firstLine, 28], [.84, firstLine, 0], [.859, firstLine, 0], [.86, noteWidth, 0], [1, noteWidth, 0]]
      .map(([offset, width, fade]) => ({offset, width, "--fade": fade + "px"}));
    const sweep = mark.getAnimations().find(anim => /sweep/.test(anim.animationName));
    const wait = sweep ? Math.max(0, sweep.effect.getComputedTiming().endTime - sweep.currentTime) : 0;
    const delay = Math.max(wait + 40, nextLaunch), duration = 520;
    nextLaunch = delay + duration + 90;
    const timing = {duration, delay, easing: "cubic-bezier(.45,0,.25,1)", fill: "forwards"};
    const flight = ghost.animate(frames, timing);
    ghost.animate(widths, timing);
    for (const pseudo of ["::before", "::after"]) ghost.animate([{opacity: 0}, {opacity: 0, offset: .86}, {opacity: 1, offset: .96}, {opacity: 1}], {...timing, pseudoElement: pseudo});
    ghost.style.opacity = "0";
    ghost.animate([{opacity: 1}, {opacity: 1}], timing);
    const faint = m.color.replace(/^rgb\((.*)\)$/, "rgb($1 / .12)").replace(/, /g, " ");
    // The source dims a frame before the copy lifts, so the line never shows twice at full strength.
    const lead = 60;
    mark.animate([{color: m.color}, {color: faint, offset: 30 / (duration + lead)}, {color: faint, offset: (duration * .2 + lead) / (duration + lead)},
      {color: m.color, offset: (duration * .42 + lead) / (duration + lead)}, {color: m.color}], {duration: duration + lead, delay: delay - lead});
    note.classList.add("is-arriving");
    note.animate([{opacity: 0}, {opacity: 0, offset: .66}, {opacity: 1}], {duration, delay, fill: "both"});
    const badge = document.querySelector('.rests .cite[data-n="' + mark.dataset.n + '"]');
    badge?.classList.add("is-pending");
    const land = () => {
      if (!ghost.isConnected) return;
      ghost.remove();
      note.classList.remove("is-arriving");
      note.classList.add("is-landed");
      mapArrive(mark.dataset.n);
      // Arrival: the reply's badge for this evidence fills the moment its quote lands.
      if (badge) {
        badge.classList.remove("is-pending");
        badge.animate([{transform: "scale(1)"}, {transform: "scale(1.16)", offset: .45}, {transform: "scale(1)"}], {duration: 380, easing: "cubic-bezier(.22,1,.36,1)"});
      }
    };
    flight.onfinish = land;
    flight.finished.then(land, land);
    setTimeout(land, delay + duration + 600);
    last = Math.max(last, delay + duration);
  }
  setTimeout(() => { list.classList.remove("is-flying"); for (const b of document.querySelectorAll(".rests .is-pending")) b.classList.remove("is-pending"); for (const d of evmap.querySelectorAll(".is-waiting")) d.classList.remove("is-waiting"); }, last + 900);
}

for (const button of document.querySelectorAll("[data-close]")) {
  button.addEventListener("click", () => button.closest("dialog").close());
}
let lockedAt = 0;
function lockScroll(on) {
  const root = document.documentElement;
  if (on) lockedAt = scrollY;
  const gutter = on ? innerWidth - document.body.getBoundingClientRect().width : 0;
  root.classList.toggle("is-locked", on);
  document.body.style.paddingRight = on && gutter > 0 ? gutter + "px" : "";
  if (!on) scrollTo({top: lockedAt, behavior: "instant"});
}
for (const dialog of document.querySelectorAll("dialog")) {
  new MutationObserver(() => lockScroll(dialog.open)).observe(dialog, {attributes: true, attributeFilter: ["open"]});
  dialog.addEventListener("click", event => { if (event.target === dialog) dialog.close(); });
}

let savedRows = [];
async function loadExamples() {
  const box = byId("examples");
  try { savedRows = await api("/api/v2/examples"); }
  catch (error) {
    // Saving is off (or the database is unreachable): say so in the panel instead of leaving it loading.
    savedRows = [];
    box.replaceChildren(h("div", {class: "empty-note"}, [h("p", {class: "said", text: "Saved examples aren’t available."}),
      h("p", {class: "hint", text: error.message})]));
    byId("export-examples").hidden = true;
    byId("saved-hint").hidden = true;
    return;
  }
  box.replaceChildren(...savedRows.map(({example, saved_at}) => {
    let armed;
    const remove = h("button", {type: "button", class: "quiet danger", text: "Withdraw"});
    remove.addEventListener("click", () => {
      if (!armed) {
        remove.textContent = "Confirm withdrawal";
        remove.classList.add("is-armed");
        armed = setTimeout(() => { armed = null; remove.textContent = "Withdraw"; remove.classList.remove("is-armed"); }, 4000);
        return;
      }
      clearTimeout(armed);
      void run(async () => {
        const res = await fetch("/api/v2/examples/" + encodeURIComponent(example.example_id), {method: "DELETE"});
        if (!res.ok && res.status !== 404) throw Error("Could not withdraw the example.");
        await loadExamples();
        return "Example removed from the local database.";
      });
    });
    const saved = new Date(saved_at);
    return h("article", {class: "example"}, [
      h("header", {class: "example-head"}, [
        h("label", {class: "check"}, [h("input", {type: "checkbox", value: example.example_id}), h("span", {text: example.use_case})]),
        h("time", {datetime: saved_at, text: isNaN(saved) ? saved_at : saved.toLocaleString(undefined, {dateStyle: "medium", timeStyle: "short"})})]),
      h("blockquote", {class: "said", text: example.excerpt}),
      h("dl", {}, [h("dt", {text: "Coach said"}), h("dd", {class: "was", text: example.original_suggestion || "No reply"}),
        h("dt", {text: "Better reply"}), h("dd", {class: "better", text: example.correction})]),
      remove]);
  }));
  byId("export-examples").hidden = !savedRows.length;
  byId("export-examples").disabled = true;
  box.addEventListener("change", () => { byId("export-examples").disabled = !box.querySelector("input:checked"); });
  byId("saved-hint").hidden = !savedRows.length;
  if (!savedRows.length) box.append(h("div", {class: "empty-note"}, [h("p", {class: "said", text: "Nothing saved yet."}),
    h("p", {class: "hint", text: "After coaching a turn, choose “Correct this reply” to save a redacted example here."}),
    h("article", {class: "example is-sample", "aria-label": "What a saved example looks like"}, [
      h("p", {class: "eyebrow", text: "What a saved example looks like"}),
      h("blockquote", {text: "“That feels expensive for a team our size.”"}),
      h("dl", {}, [h("dt", {text: "Correction"}), h("dd", {text: "Ask what one double-booking costs them before defending the price."})])])]));
}
byId("open-saved").addEventListener("click", () => {
  byId("examples").replaceChildren(h("p", {class: "empty-note", text: "Loading…"}));
  byId("saved").showModal();
  byId("saved-title").focus({focusVisible: false});
  void run(async () => { await loadExamples(); byId("examples").querySelector("input")?.focus({focusVisible: usingKeyboard}); });
});
byId("export-examples").addEventListener("click", () => run(async () => {
  const ids = new Set([...byId("examples").querySelectorAll("input:checked")].map(el => el.value));
  if (!ids.size) return "Select an example to download.";
  const current = await api("/api/v2/examples");
  const rows = current.filter(row => ids.has(row.example.example_id) && row.example.training_consent === true);
  if (!rows.length) return "The selected examples are no longer available.";
  const data = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
  const url = URL.createObjectURL(new Blob([data], {type: "application/x-ndjson"}));
  const link = h("a", {href: url, download: "reviewed-sales-examples.jsonl"});
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "Downloaded " + rows.length + " selected example" + (rows.length === 1 ? "." : "s.");
}));

document.addEventListener("keydown", event => {
  if (event.target.closest("input, textarea, select, dialog") || event.metaKey || event.ctrlKey || event.altKey) return;
  const buttons = [...document.querySelectorAll('.script .turn[data-speaker="customer"]')];
  if (!buttons.length) return;
  const at = buttons.indexOf(document.activeElement.closest?.(".turn"));
  if (event.key === "j" || event.key === "k") {
    const next = event.key === "j" ? Math.min(at + 1, buttons.length - 1) : Math.max(at < 0 ? buttons.length - 1 : at - 1, 0);
    buttons[next].focus({preventScroll: true});
    buttons[next].scrollIntoView({block: "nearest", behavior: reduceMotion.matches ? "auto" : "smooth"});
    event.preventDefault();
  } else if (event.key === "c" && coached?.result.advice.suggested_reply) {
    void copyReply();
  }
});

const params = new URL(location.href).searchParams;
if (params.has("examples")) queueMicrotask(() => byId("open-saved").click());
const id = params.get("session");
if (id) void run(async () => {
  try { session = await api("/api/v2/sessions/" + encodeURIComponent(id)); }
  catch (error) {
    const notice = byId("notice");
    notice.replaceChildren(...(error.message === "Session not found"
      ? [h("strong", {text: "We couldn’t find that session."}), " Sessions close when the app restarts."]
      : [error.message]));
    notice.hidden = false;
    history.replaceState(null, "", "/");
    byId("product").focus();
    return;
  }
  restoreCoaching();
  render();
});
else byId("product").focus();
import("/workspace/assets/tweak.js").catch(() => {});

// Margin notes hang beside their turn and may run past it. The composer below never sits under one: it moves down
// just far enough to clear the longest note.
function clearNotes() {
  const composer = document.querySelector(".composer");
  if (!composer) return;
  composer.style.marginTop = "";
  const inners = [...document.querySelectorAll(".aside-inner")].filter(n => n.childElementCount);
  if (!inners.length || getComputedStyle(inners[0]).position !== "absolute") return;
  const bottom = Math.max(...inners.map(n => n.getBoundingClientRect().bottom));
  const overlap = bottom + 24 - composer.getBoundingClientRect().top;
  if (overlap > 0) composer.style.marginTop = parseFloat(getComputedStyle(composer).marginTop) + overlap + "px";
}
window.addEventListener("resize", () => clearNotes());
