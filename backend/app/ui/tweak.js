// Iteration slider: swaps the page stylesheet between every saved design iteration.
// Lives in a shadow root so its own look never changes with the iteration being viewed.
const KEY = "salesCopilot.iteration";
const BASE = "/workspace/assets/iterations/";
const store = {
  get() { try { return localStorage.getItem(KEY); } catch { return null; } },
  set(v) { try { v === null ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, v); } catch { /* private mode */ } },
};

const sheet = document.querySelector('link[rel=stylesheet][href^="/workspace/assets/"]');
const response = sheet && await fetch(BASE + "manifest.json", {cache: "no-store"}).catch(() => null);
const iterations = response?.ok ? await response.json() : [];

// A design tool, not part of the product: shown only when the address has ?tweak.
const wanted = new URLSearchParams(location.search).has("tweak");
if (sheet && iterations.length > 1 && wanted) {
  const latest = iterations.length - 1;
  const original = sheet.getAttribute("href");
  let current = sheet;
  const saved = store.get();
  let shown = saved === null ? latest : Number(saved);
  if (!Number.isInteger(shown) || shown < 0 || shown > latest) shown = latest;

  const host = document.createElement("div");
  host.setAttribute("data-tweak", "");
  const root = host.attachShadow({mode: "open"});
  root.innerHTML = `<style>
    :host{all:initial;position:fixed;left:16px;bottom:16px;z-index:40;font:500 12px/1.4 ui-sans-serif,system-ui,sans-serif;color:#eef6f1}
    *{box-sizing:border-box}
    .pill,.panel{background:rgb(16 34 30/.94);backdrop-filter:blur(14px) saturate(1.3);border:1px solid rgb(255 255 255/.1);box-shadow:0 10px 30px -10px rgb(0 0 0/.5)}
    .pill{display:flex;align-items:center;gap:8px;height:34px;padding:0 12px 0 10px;border-radius:999px;color:inherit;font:inherit;cursor:pointer;transition:transform .14s cubic-bezier(.22,1,.36,1)}
    .pill:active{transform:scale(.96)}
    .pill b{font:500 11px/1 "DM Mono",ui-monospace,monospace;color:#cdee93}
    .glyph{display:grid;gap:3px}.glyph i{display:block;width:12px;height:1.5px;border-radius:1px;background:currentColor;position:relative}
    .glyph i::after{content:"";position:absolute;top:-2px;width:5px;height:5px;border-radius:50%;background:#cdee93}
    .glyph i:nth-child(1)::after{left:6px}.glyph i:nth-child(2)::after{left:1px}.glyph i:nth-child(3)::after{left:8px}
    .panel{width:min(320px,calc(100vw - 32px));border-radius:16px;padding:14px 16px 16px;transform-origin:0 100%;animation:in .28s cubic-bezier(.22,1,.36,1)}
    @keyframes in{from{opacity:0;transform:translateY(6px) scale(.97)}}
    @media (prefers-reduced-motion:reduce){.panel{animation:none}}
    .head{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}
    .title{font:500 10.5px/1 "DM Mono",ui-monospace,monospace;letter-spacing:.1em;text-transform:uppercase;color:#9fb8ad}
    button.x{all:unset;cursor:pointer;width:24px;height:24px;display:grid;place-items:center;border-radius:6px;color:#9fb8ad;font-size:16px}
    button.x:hover{background:rgb(255 255 255/.08);color:#fff}
    .now{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
    .now strong{font-size:15px;font-weight:650;letter-spacing:-.01em}
    .score{font:500 13px/1 "DM Mono",ui-monospace,monospace;color:#cdee93;white-space:nowrap}
    .note{margin:4px 0 12px;color:#b8cbc2;min-height:2.8em}
    input{width:100%;margin:0;accent-color:#cdee93;height:22px;cursor:pointer}
    .ticks{display:flex;justify-content:space-between;padding:2px 6px 0;font:400 10px/1 "DM Mono",ui-monospace,monospace;color:#7f978c}
    .ticks span.on{color:#cdee93}
    .foot{display:flex;justify-content:space-between;align-items:center;margin-top:12px}
    .foot button{all:unset;cursor:pointer;font-weight:600;color:#cdee93;padding:4px 6px;margin:-4px -6px;border-radius:6px}
    .foot button:hover{background:rgb(255 255 255/.08)}
    .foot button[disabled]{color:#6c8479;cursor:default;background:none}
    :focus-visible{outline:2px solid #cdee93;outline-offset:2px}
    @media print{:host{display:none}}
    @media (max-width:1279px){.pill-label{display:none}}
    @media (max-width:820px){:host{left:auto;right:0;bottom:calc(140px + env(safe-area-inset-bottom))}.pill{width:24px;height:44px;padding:0 4px 0 0;border-radius:22px 0 0 22px;justify-content:center;opacity:.55;transition:opacity .2s}.pill .glyph{transform:scale(.8)}.pill:hover,.pill:focus-visible{opacity:1}.pill-label,.pill-score{display:none}}
  </style><button class="pill" type="button" aria-expanded="false" aria-controls="panel"><span class="glyph" aria-hidden="true"><i></i><i></i><i></i></span><span class="pill-label"></span><b class="pill-score"></b></button>
  <section class="panel" id="panel" hidden aria-label="Design iterations">
    <div class="head"><span class="title">Design iterations</span><button class="x" type="button" aria-label="Collapse">×</button></div>
    <div class="now"><strong></strong><span class="score"></span></div>
    <p class="note"></p>
    <input type="range" min="0" step="1" aria-label="Design iteration">
    <div class="ticks" aria-hidden="true"></div>
    <div class="foot"><span class="title">Critic score / 10</span><button type="button" class="latest">Show latest</button></div>
  </section>`;
  const $ = s => root.querySelector(s);
  const pill = $(".pill"), panel = $(".panel"), range = $("input");
  range.max = latest;
  $(".ticks").append(...iterations.map(it => Object.assign(document.createElement("span"), {textContent: it.id})));

  const scoreText = it => it.score == null ? "unscored" : it.score.toFixed(1);
  function apply(index, persist = true) {
    shown = index;
    const it = iterations[index];
    const href = index === latest ? original : BASE + it.file;
    if (current.getAttribute("href") !== href) {
      const next = current.cloneNode();
      next.setAttribute("href", href);
      next.addEventListener("load", () => { const old = current; current = next; if (old !== next) old.remove(); }, {once: true});
      current.after(next);
    }
    range.value = index;
    range.setAttribute("aria-valuetext", "Iteration " + it.id + ", " + it.label + ", " + scoreText(it));
    $(".now strong").textContent = it.id + " · " + it.label;
    $(".score").textContent = scoreText(it);
    $(".note").textContent = it.note || "";
    $(".pill-label").textContent = "Iteration " + it.id + " of " + latest;
    $(".pill-score").textContent = it.score == null ? "–" : it.score.toFixed(1);
    root.querySelectorAll(".ticks span").forEach((t, i) => t.classList.toggle("on", i === index));
    $(".latest").disabled = index === latest;
    if (persist) store.set(index === latest ? null : String(index));
  }
  function toggle(open) {
    panel.hidden = !open;
    pill.hidden = open;
    pill.setAttribute("aria-expanded", String(open));
    (open ? range : pill).focus();
  }
  pill.addEventListener("click", () => toggle(true));
  $(".x").addEventListener("click", () => toggle(false));
  panel.addEventListener("keydown", e => { if (e.key === "Escape") toggle(false); });
  range.addEventListener("input", () => apply(Number(range.value)));
  $(".latest").addEventListener("click", () => apply(latest));
  apply(shown, false);
  document.body.append(host);
}
