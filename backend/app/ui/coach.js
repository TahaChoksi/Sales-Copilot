"use strict";
const byId = id => document.getElementById(id);
const node = (tag, text) => Object.assign(document.createElement(tag), {textContent: text});
let session, target, exampleId;
async function api(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw Error(typeof result.detail === "string" ? result.detail : "Check the submitted fields.");
  return result;
}
async function run(action) {
  const main = document.querySelector("main");
  if (main.inert) return;
  main.inert = true;
  byId("message").textContent = "Working…";
  try { byId("message").textContent = await action() || ""; }
  catch (error) { byId("message").textContent = error.message; }
  finally { main.inert = false; }
}
const endpoint = version => "/api/" + version + "/sessions/" + encodeURIComponent(session.session_id);
function render() {
  byId("setup").hidden = true;
  byId("session").hidden = false;
  byId("name").textContent = session.product.name;
  byId("compose").hidden = session.status !== "active";
  const list = byId("turns");
  list.replaceChildren();
  for (const turn of session.turns) {
    const item = node("li", turn.speaker + " · " + turn.text + " ");
    if (turn.speaker === "customer") {
      const button = node("button", "Analyze turn");
      button.onclick = () => run(() => analyze(turn));
      item.append(button);
    }
    list.append(item);
  }
}
async function analyze(turn) {
  byId("feedback").hidden = true;
  const box = byId("result");
  box.replaceChildren();
  const result = await api(endpoint("v2") + "/analysis", {turn_id: turn.turn_id});
  box.append(node("small", result.model), node("blockquote", turn.text));
  for (const finding of result.advice.findings) {
    const number = session.turns.findIndex(t => t.turn_id === finding.turn_id) + 1;
    const time = result.timing[finding.turn_id];
    const position = time ? " · " + (time.start_ms / 1000).toFixed(1) + "s on source " + time.source_id : "";
    box.append(node("h3", finding.kind.replace("_", " ")), node("p", finding.observation),
               node("blockquote", "Turn " + number + position + " · " + finding.quote));
  }
  box.append(node("h3", "Suggested reply"), node("p", result.advice.suggested_reply || "Insufficient evidence for a reply."),
             node("p", "Text sentiment · " + (result.sentiment.label || result.sentiment.status)));
  target = turn;
  exampleId = crypto.randomUUID();
  byId("contribute").reset();
  byId("excerpt").value = result.contribution_preview || "";
  byId("original").value = result.advice.suggested_reply || "";
  byId("feedback").open = false;
  byId("feedback").hidden = false;
}
function submit(id, action) {
  byId(id).onsubmit = event => { event.preventDefault(); void run(action); };
}
submit("setup", async () => {
  session = await api("/api/v1/sessions", {product: {name: byId("product").value,
    facts: byId("facts").value.split("\n").map(s => s.trim()).filter(Boolean)}});
  history.replaceState(null, "", "/coach?session=" + encodeURIComponent(session.session_id));
  render();
});
async function refresh() { session = await api(endpoint("v2")); render(); }
byId("refresh").onclick = () => run(refresh);
submit("compose", async () => {
  await api(endpoint("v1") + "/turns", {speaker: byId("role").value, text: byId("words").value});
  byId("words").value = "";
  await refresh();
});
submit("contribute", async () => {
  await api(endpoint("v2") + "/examples", {example_id: exampleId, turn_id: target.turn_id,
    excerpt: byId("excerpt").value, original_suggestion: byId("original").value,
    correction: byId("correction").value, use_case: byId("use-case").value, training_consent: byId("agree").checked});
  byId("feedback").hidden = true;
  return "Saved the reviewed training example locally.";
});
const id = new URL(location.href).searchParams.get("session");
if (id) void run(async () => {session = await api("/api/v2/sessions/" + encodeURIComponent(id)); render();});

let savedRows = [];
async function loadExamples() {
  savedRows = await api("/api/v2/examples");
  const box = byId("examples");
  box.replaceChildren();
  for (const {example, saved_at} of savedRows) {
    const article = node("article", "");
    const label = node("label", " Include in download");
    const check = node("input", "");
    check.type = "checkbox";
    check.value = example.example_id;
    label.prepend(check);
    article.append(node("h3", example.use_case), node("small", saved_at),
      node("blockquote", example.excerpt), node("p", "Original reply · " + example.original_suggestion),
      node("p", "Correction · " + example.correction), label);
    const remove = node("button", "Withdraw example");
    remove.onclick = () => run(async () => {
      if (!window.confirm("Remove this example from your local training database?")) return;
      const res = await fetch("/api/v2/examples/" + encodeURIComponent(example.example_id), {method: "DELETE"});
      if (!res.ok && res.status !== 404) throw Error("Could not withdraw the example.");
      await loadExamples();
      return "Example removed from the local database.";
    });
    article.append(remove);
    box.append(article);
  }
  byId("export-examples").hidden = !savedRows.length;
  if (!savedRows.length) box.append(node("p", "No saved examples."));
}
byId("load-examples").onclick = () => run(loadExamples);
byId("export-examples").onclick = () => run(async () => {
  const ids = new Set([...byId("examples").querySelectorAll("input:checked")].map(el => el.value));
  if (!ids.size) return "Select an example to download.";
  const current = await api("/api/v2/examples");
  const rows = current.filter(row => ids.has(row.example.example_id) && row.example.training_consent === true);
  if (!rows.length) return "The selected examples are no longer available.";
  const data = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
  const url = URL.createObjectURL(new Blob([data], {type: "application/x-ndjson"}));
  const link = document.createElement("a");
  link.href = url;
  link.download = "reviewed-sales-examples.jsonl";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "Downloaded " + rows.length + " selected example(s).";
});
