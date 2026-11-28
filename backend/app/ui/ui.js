"use strict";
const $ = id => document.getElementById(id);
const nice = value => value.replaceAll("_", " ");
const node = (tag, text) => Object.assign(document.createElement(tag), {textContent:text});
let session = null, selected = null, working = false;
const batch = [];
const notice = message => { $("notice").textContent = message; };
async function request(path, body) {
  const res = await fetch(path, body === undefined ? {} : {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)});
  const data = await res.json();
  if (!res.ok) throw Error(Array.isArray(data.detail) ? data.detail.map(e => e.msg).join(". ") : data.detail || "Request failed");
  return data;
}
function controls() {
  const active = session?.status === "active";
  $("send").disabled = !active;
  $("setup").hidden = !!session;
  $("end").disabled = !active;
  $("refresh").disabled = !session;
  $("new").disabled = !session;
  $("score-batch").disabled = !batch.length;
  $("segment-text").disabled = !active;
  $("segment").querySelector("button").disabled = !active;
  $("load-voice").disabled = !session;
  $("voice-session").textContent = session ? session.product.name+" · "+session.status : "Start a conversation or open a session to review transcripts.";
}
async function task(fn) {
  if (working) return;
  working = true; document.querySelector("main").inert = true; notice("Working…");
  try {await fn(); if ($("notice").textContent === "Working…") notice("");}
  catch(e){notice(e.message);}
  finally{working=false; document.querySelector("main").inert=false; controls();}
}
function on(id, fn, event="click"){ $(id).addEventListener(event,e=>{e.preventDefault();void task(fn);}); }
const endpoint = () => "/api/v1/sessions/"+encodeURIComponent(session.session_id);
const product = () => session?.product ?? {name:$("product").value, facts:$("facts").value.split("\n").map(x=>x.trim()).filter(Boolean)};
function field(container, title, value) {
  container.append(node("dt",title),node("dd",value));
}
function showCoach(analysis, title="Selected turn") {
  const box=$("coach"); box.replaceChildren();
  if(!analysis){box.textContent="Select a turn to inspect its signal and recommendation.";return;}
  box.append(node("small",title+" · "+analysis.engine),node("h3",nice(analysis.buying_signal)));
  const facts=node("dl","");
  field(facts,"Objections",analysis.objections.map(nice).join(", ") || "None detected");
  field(facts,"Evidence",analysis.evidence.join(" · ") || "No text matched a rule.");
  box.append(facts);
  const rec=analysis.recommendation;
  if(!rec){box.append(node("p","No coaching suggestion for this turn."));return;}
  box.append(node("h3",nice(rec.action)),node("blockquote",rec.suggested_response),node("p",rec.rationale));
  if(rec.supporting_facts.length){box.append(node("h3","Supporting facts"));rec.supporting_facts.forEach(f=>box.append(node("p",f)));}
}
function render() {
  controls(); $("history").replaceChildren(); $("sessionId").value=session?.session_id || "";
  $("status").textContent=session ? session.status+" · "+session.total_turns+" turns" : "Ready";
  const notes=$("notes"); notes.replaceChildren();
  if(!session){showCoach(null);notes.textContent="Start a session to track goals, questions and concerns.";return;}
  const lookup=new Map(session.turns.map(t=>[t.turn_id,t.text]));
  for(const t of session.turns){
    const b=node("button",nice(t.speaker)+" · "+nice(t.analysis.buying_signal)+"\n"+t.text);
    b.className="turn";b.setAttribute("aria-pressed",String(t.turn_id===selected));b.onclick=()=>{selected=t.turn_id;render();};$("history").append(b);
  }
  const state=session.state, dl=node("dl","");
  field(dl,"Product",session.product.name);
  field(dl,"Approved facts",session.product.facts.join(" · ") || "None supplied");
  field(dl,"Observed concerns",state.observed_objections.map(nice).join(", ") || "None recorded");
  field(dl,"Customer goals",state.goal_turn_ids.map(id=>lookup.get(id)).join(" · ") || "None recorded");
  field(dl,"Answered questions",state.answered_questions.map(q=>[q.question_turn_id,q.answer_turn_id,q.confirmation_turn_id].map(id=>lookup.get(id)).join(" → ")).join(" · ") || "None confirmed");
  field(dl,"Resolved concerns",state.resolved_concerns.map(r=>nice(r.objection)+": "+lookup.get(r.resolution_turn_id)).join(" · ") || "None confirmed");
  notes.append(dl);showCoach(session.turns.find(t=>t.turn_id===selected)?.analysis);
}
function remember(s){
  session=s;selected=s.turns.at(-1)?.turn_id;history.replaceState(null,"","?session="+encodeURIComponent(s.session_id));render();
}
async function reload(){remember(await request(endpoint()));}
async function start(){remember(await request("/api/v1/sessions",{product:product()}));}
on("setup",start,"submit");
on("demo",async()=>{await start();for(const [speaker,text] of [
  ["customer","My goal is to reduce booking errors."],["customer","How much does it cost?"],["salesperson","The monthly price is $20 per seat."],["customer","That answers my question."],["customer","It's too expensive."]]){
  await request(endpoint()+"/turns",{speaker,text});}await reload();});
function streamTurn(turn) {
  return new Promise((resolve,reject)=>{
    const url=new URL(endpoint()+"/stream",location.href);url.protocol=location.protocol==="https:"?"wss:":"ws:";
    const ws=new WebSocket(url);
    const timer=setTimeout(()=>{ws.close();reject(Error("Stream timed out. Refresh history before retrying."));},10000);
    ws.onopen=()=>ws.send(JSON.stringify(turn));
    ws.onmessage=e=>{clearTimeout(timer);ws.close();const event=JSON.parse(e.data);
      if(event.type==="turn_processed")resolve();else reject(Error(event.message||"Turn rejected."));};
    ws.onclose=ws.onerror=()=>{clearTimeout(timer);reject(Error("Stream closed. Refresh history before retrying."));};
  });
}
on("compose",async()=>{const turn={speaker:$("speaker").value,text:$("utterance").value};
  if($("transport").value==="ws")await streamTurn(turn);else await request(endpoint()+"/turns",turn);$("utterance").value="";await reload();},"submit");
on("quick",async()=>{if(!$("utterance").reportValidity())return;showCoach(await request("/api/v1/analyse",{speaker:$("speaker").value,text:$("utterance").value,product:product()}),"Unsaved analysis");});
on("refresh",reload);on("open",async()=>remember(await request("/api/v1/sessions/"+encodeURIComponent($("sessionId").value.trim()))));
on("end",async()=>remember(await request(endpoint()+"/end",{})));
on("new",()=>{session=null;selected=null;history.replaceState(null,"","/baseline");$("utterance").value="";render();});
async function transcripts(){
  $("records").replaceChildren();$("pauses").replaceChildren();
  if(!session) return;
  const history=await request(endpoint()+"/transcripts");
  if(!history.segments.length)$("records").append(node("p","No transcripts yet. Add a fictional turn or open a capture session."));
  const timing=[...history.audio_pauses.map(p=>p.source_id+" · quiet interval "+p.duration_ms+" ms")];
  for(const record of history.segments){
    const s=record.segment,box=node("div","");box.className="record";
    box.append(node("small",s.source_id+" · "+s.start_ms+"–"+s.end_ms+" ms · "+(s.is_final?"final":"partial")),node("p",s.text));
    record.gaps.forEach(g=>timing.push(g.source_id+" · estimated word gap "+g.duration_ms+" ms"));
    if(record.turn)box.append(node("p",record.turn.speaker+" · "+nice(record.turn.analysis.buying_signal)),node("p",record.reviewed_text??""));
    if(s.is_final&&!record.turn&&session.status==="active"){
      const form=node("form",""), edit=node("textarea",""), speaker=node("select","");
      edit.value=s.text;edit.required=true;edit.maxLength=2000;
      for(const [value,label] of [["","Choose speaker"],["customer","Customer"],["salesperson","Salesperson"]]){
        const opt=node("option",label);opt.value=value;speaker.append(opt);}
      speaker.value=s.speaker??"";speaker.required=true;
      for(const [title,input] of [["Corrected words",edit],["Confirmed speaker",speaker]]){const l=node("label",title);l.append(input);form.append(l);}
      form.append(node("button","Confirm and analyze"));form.onsubmit=e=>{e.preventDefault();void task(async()=>{
        await request(endpoint()+"/transcripts/review",{source_id:s.source_id,segment_id:s.segment_id,speaker:speaker.value,text:edit.value});
        await reload();await transcripts();notice("Review saved. Open Conversation for coaching.");});};
      box.append(form);
    }
    $("records").append(box);
  }
  $("pauses").textContent=timing.join(" · ") || "No timing observations recorded.";
}
on("load-voice",transcripts);
on("segment",async()=>{await request(endpoint()+"/transcripts",{source_id:"synthetic-"+crypto.randomUUID(),segment_id:"1",text:$("segment-text").value,start_ms:0,end_ms:1000,is_final:true,review_required:true});
  $("segment-text").value="";await transcripts();},"submit");
const signals=["neutral","refusal","conditional_interest","purchase_intent","deferral","positive_interest","information_request"];
for(const value of signals){const opt=node("option",nice(value));opt.value=value;$("gold").append(opt);}
function drawBatch(){
  $("batch").replaceChildren();$("misses").replaceChildren();
  batch.forEach((item,i)=>{const li=node("li",item.text+" · "+nice(item.buying_signal)+" ");const b=node("button","Remove");b.onclick=()=>{batch.splice(i,1);drawBatch();controls();};li.append(b);$("batch").append(li);});
}
on("label-form",()=>{if(batch.length>=100)throw Error("Compare up to 100 turns at a time.");
  const item={speaker:$("review-speaker").value,text:$("review-text").value.trim(),buying_signal:$("gold").value};
  if(!item.text)throw Error("Enter a fictional turn.");
  if(item.speaker==="salesperson"&&item.buying_signal!=="neutral")throw Error("Salesperson turns use the neutral label.");
  batch.push(item);$("review-text").value="";drawBatch();},"submit");
function scores(report){
  const table=node("table",""),header=table.createTHead().insertRow();
  for(const title of ["Dataset","Live rules","Classifier"])header.append(node("th",title));
  const body=table.createTBody(), names={decision_timing_v1:"Decision timing",sales_signals_v1_1:"Sales signals",synthetic_validation:"Validation",external_review:"Your review"};
  for(const [name,s] of Object.entries(report.scores)){
    const tr=body.insertRow();for(const text of [names[name]||name,s["rules-v0.2"].correct+"/"+s.count,s.tfidf_logistic.correct+"/"+s.count])tr.insertCell().textContent=text;
  }
  $("scores").replaceChildren(node("small","Correct buying signals"),table);
  const extra=report.scores.external_review;
  if(extra){$("misses").replaceChildren(node("h3","Your review"));if(!extra.misses.length)$("misses").append(node("p","Both predictors matched every label."));
    extra.misses.forEach(m=>$("misses").append(node("p","Turn "+m.turn+" · Expected "+nice(m.expected)+" · Rules "+nice(m["rules-v0.2"])+" · Classifier "+nice(m.tfidf_logistic))));}
}
on("score-batch",async()=>scores(await request("/workspace/evaluate",{turns:batch})));
on("rerun",async()=>{$("misses").replaceChildren();scores(await request("/workspace/evaluate",{turns:[]}));});
for(const b of document.querySelectorAll("[data-view]")) b.onclick=()=>task(async()=>{
  for(const tab of document.querySelectorAll("[data-view]")){
    const active=tab===b;tab.setAttribute("aria-pressed",String(active));$(tab.dataset.view).hidden=!active;
  }
  if(b.dataset.view==="voice")await transcripts();
  if(b.dataset.view==="evaluation"&&!$("scores").children.length)scores(await request("/workspace/benchmarks"));
});
render();
const initial=new URL(location.href).searchParams.get("session");
if(initial)void task(async()=>remember(await request("/api/v1/sessions/"+encodeURIComponent(initial))));
