"use strict";
const $ = id => document.getElementById(id);
const nice = value => { const text = value.replaceAll("_", " "); return text.charAt(0).toUpperCase() + text.slice(1); };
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
  $("load-voice").disabled = !session; $("load-voice").hidden = !session;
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
const headline = a => a.objections.length ? nice(a.objections.map(o => o.replaceAll("_", " ")).join(" and ")) + " objection" : a.buying_signal === "neutral" ? "No buying signal" : nice(a.buying_signal);
const who = s => s === "salesperson" ? "You" : "Customer";
function showCoach(analysis, title="Selected turn") {
  wsLink(null);const box=$("coach"); box.replaceChildren();
  if(!analysis){box.textContent="Select a turn to inspect its signal and recommendation.";return;}
  box.append(node("small",title+" · "+analysis.engine),node("h3",headline(analysis)));
  const facts=node("dl","");
  const ruleLine=node("p",analysis.buying_signal === "neutral" ? "No buying signal matched." : nice(analysis.buying_signal) + " matched a buying-signal rule.");ruleLine.className="rule-line";box.append(ruleLine);
  box.append(facts);
  // The words the rule matched, numbered like the highlight they point to in the transcript.
  const kind=analysis.objections.length?"concern":"question";
  analysis.evidence.filter(Boolean).forEach((w,i)=>{
    const p=node("p","");p.className="from";p.tabIndex=0;p.dataset.n=i+1;p.dataset.kind=kind;
    const pin=node("span",String(i+1));pin.className="cite";
    const m=node("mark",w);m.dataset.kind=kind;
    const q=node("span","");q.append("from “",m,"”");p.append(pin,q);box.insertBefore(p,facts);
  });
  if(!analysis.evidence.length)box.insertBefore(Object.assign(node("p","No text matched a rule."),{className:"hint"}),facts);
  const rec=analysis.recommendation;
  if(!rec){box.append(node("p","No coaching suggestion for this turn."));return;}
  box.append(node("h3",nice(rec.action)),node("blockquote",rec.suggested_response),node("p",rec.rationale));
  if(rec.supporting_facts.length){box.append(node("h3","Supporting facts"));rec.supporting_facts.forEach(f=>box.append(node("p",f)));}
}
// The rule's evidence, marked in the turn the way the coach page marks a model's quotes.
function marked(text, analysis){
  const words=analysis.evidence.filter(Boolean).sort((a,b)=>b.length-a.length);
  const kind=analysis.objections.length?"concern":analysis.buying_signal==="neutral"?"":"question";
  const out=[];let rest=text;
  for(const w of words){const at=rest.toLowerCase().indexOf(w.toLowerCase());if(at<0||!kind)continue;
    const mk=Object.assign(document.createElement("mark"),{textContent:rest.slice(at,at+w.length)});mk.dataset.kind=kind;mk.dataset.n=analysis.evidence.indexOf(w)+1;
    out.push(rest.slice(0,at),mk);rest=rest.slice(at+w.length);}
  out.push(rest);return out;
}
function render() {
  controls(); $("history").replaceChildren(); $("sessionId").value=session?.session_id || "";
  $("status").textContent=session ? session.status+" · "+session.total_turns+" turns" : "Ready";
  const notes=$("notes"); notes.replaceChildren();
  if(!session){showCoach(null);notes.textContent="Start a session to track goals, questions and concerns.";return;}
  const lookup=new Map(session.turns.map(t=>[t.turn_id,t.text]));
  for(const t of session.turns){
    const tag=headline(t.analysis);const b=node("button","");
    const label=Object.assign(document.createElement("span"),{className:"label",textContent:who(t.speaker)+(tag==="No buying signal"?"":" · "+tag)});
    const body=marked(t.text,t.analysis);
    body.filter(x=>x.dataset).forEach(mk=>{const pin=node("span",mk.dataset.n);pin.className="cite";pin.dataset.kind=mk.dataset.kind;label.append(" ",pin);});
    b.append(label,...body);
    b.className="turn";b.dataset.speaker=t.speaker;b.setAttribute("aria-pressed",String(t.turn_id===selected));b.onclick=()=>{selected=t.turn_id;render();};$("history").append(b);
  }
  // Session notes as short prose, in the same voice as the coaching panel.
  const state=session.state, facts=session.product.facts;
  const line=text=>{const p=node("p",text);p.className="rule-line";notes.append(p);};
  line("Selling "+session.product.name+(facts.length?", with "+(facts.length===1?"one approved fact":facts.length+" approved facts")+".":", with no approved facts yet."));
  const goals=state.goal_turn_ids.map(id=>lookup.get(id)).filter(Boolean);
  line(goals.length?"Goal: "+goals.join(" ").replace(/^my goal is to /i,"").replace(/^./,c=>c.toLowerCase()):"No goal stated yet.");
  const concerns=state.observed_objections.map(o=>o.replaceAll("_"," "));
  line(concerns.length?"Concerns raised so far: "+concerns.join(", ")+".":"No concerns raised yet.");
  const answered=state.answered_questions.map(q=>lookup.get(q.question_turn_id)).filter(Boolean);
  line(answered.length?"Answered: "+answered.join(" "):"No questions answered yet.");
  const resolved=state.resolved_concerns.map(r=>r.objection.replaceAll("_"," "));
  line(resolved.length?"Resolved: "+resolved.join(", ")+".":"No concerns resolved yet.");
  showCoach(session.turns.find(t=>t.turn_id===selected)?.analysis);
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
  $("pauses").textContent=timing.join(" · ") || "No timing observations yet.";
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
    const active=tab===b;tab.setAttribute("aria-selected",String(active));$(tab.dataset.view).hidden=!active;
  }
  if(b.dataset.view==="voice")await transcripts();
  if(b.dataset.view==="evaluation"&&!$("scores").children.length)scores(await request("/workspace/benchmarks"));
});
render();
const initial=new URL(location.href).searchParams.get("session");
if(initial)void task(async()=>remember(await request("/api/v1/sessions/"+encodeURIComponent(initial))));

import("/workspace/assets/tweak.js").catch(()=>{});

// Signature, as on the coach page: point at evidence in the panel or the transcript and a hairline joins the two.
var wsThread;
function wsLink(n){
  wsThread?.remove();wsThread=null;
  if(n==null)return;
  // From the ① pin on the turn's label line (empty space), along it, through the channel, into the panel's ①.
  const from=document.querySelector('#coach .from[data-n="'+n+'"] .cite'),mark=document.querySelector('#history .turn[aria-pressed="true"] .label .cite:nth-of-type('+n+')');
  if(!from||!mark||innerWidth<761)return;
  const a=from.getBoundingClientRect(),b2=mark.getBoundingClientRect(),cx=document.querySelector("#coach").closest("aside").getBoundingClientRect().left-24,r=8;
  const y1=a.top+a.height/2,y2=b2.top+b2.height/2,up=y2<y1?-1:1,x1=a.left-1,x2=b2.right+3;
  const ns="http://www.w3.org/2000/svg",svg=document.createElementNS(ns,"svg"),path=document.createElementNS(ns,"path");
  svg.setAttribute("class","thread");svg.setAttribute("aria-hidden","true");
  Object.assign(svg.style,{left:scrollX+"px",top:scrollY+"px",width:innerWidth+"px",height:innerHeight+"px",color:getComputedStyle(from).backgroundColor});
  path.setAttribute("d",`M${x1},${y1} H${cx+r} Q${cx},${y1} ${cx},${y1+up*r} V${y2-up*r} Q${cx},${y2} ${cx-r},${y2} H${x2}`);
  svg.append(path);document.body.append(svg);wsThread=svg;
  const len=path.getTotalLength();path.style.strokeDasharray=len;
  if(!matchMedia("(prefers-reduced-motion: reduce)").matches)path.animate([{strokeDashoffset:len},{strokeDashoffset:0}],{duration:320,easing:"cubic-bezier(.22,1,.36,1)"});
}
for(const type of ["pointerover","focusin"])document.addEventListener(type,e=>{
  const el=e.target.closest?.("#coach .from, #history .turn[aria-pressed=\"true\"] mark, #history .turn[aria-pressed=\"true\"] .label .cite");
  if(el)wsLink(el.dataset.n);
});
for(const type of ["pointerout","focusout"])document.addEventListener(type,e=>{if(e.target.closest?.("#coach .from, #history mark"))wsLink(null);});
addEventListener("scroll",()=>wsLink(null),{passive:true});
