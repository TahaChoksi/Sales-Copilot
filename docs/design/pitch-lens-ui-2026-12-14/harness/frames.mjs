// Capture every Pitch Lens page and state at every width, in light and dark, and measure what the eye misses.
//
//   node frames.mjs --sessions sessions.json --out DIR [--only coach-setup,ext-panel] [--themes light]
//
// Needs the harness servers from .claude/launch.json (backend on :8000 with the stand-in model, the extension
// folder on :8791) and Google Chrome. Writes DIR/<target>/<theme>-<width>.png, DIR/report.json and
// DIR/console.txt (console errors and warnings, failed requests, and every measured problem).
import {readFileSync, mkdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";

const core = process.env.PLAYWRIGHT_CORE || "/usr/lib/node_modules/@playwright/cli/node_modules/playwright-core/index.mjs";
const {chromium} = await import(core);
const arg = (name, fallback) => { const i = process.argv.indexOf("--" + name); return i > 0 ? process.argv[i + 1] : fallback; };
const sessions = JSON.parse(readFileSync(arg("sessions", "sessions.json"), "utf8"));
const out = arg("out", "frames");
const only = arg("only", "")?.split(",").filter(Boolean);
const themes = arg("themes", "light,dark").split(",");
const APP = "http://127.0.0.1:8000", EXT = "http://127.0.0.1:8791";
const WEB = [360, 390, 768, 1024, 1280, 1440, 1920], CAPTURE = [360, 768, 1024, 1440, 1920], PANEL = [320, 360, 400, 480];

// The extension's Chrome APIs, faked just enough for its pages to run outside an extension.
const shim = (session, backendUrl) => `
  window.chrome = {
    storage: {
      local: {get: async () => (${JSON.stringify(backendUrl || "")} ? {backendUrl: ${JSON.stringify(backendUrl || "")}} : {}),
              set: async () => {}},
      session: {get: async key => (${JSON.stringify(session || "")} ? {[key]: ${JSON.stringify(session || "")}} : {}),
                set: async () => {}, remove: async () => {}},
    },
    sidePanel: {setOptions: async () => {}, open: async () => {}},
    tabs: {getCurrent: async () => ({id: 2})},
    tabCapture: {getMediaStreamId: async () => "stream"},
    permissions: {request: async () => true},
  };`;

const settle = async page => {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
  // Entrances finish; loops (a live dot, a caret, a spinner) never do, so they aren't waited for.
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))));
  await page.waitForTimeout(150);
};
const TARGETS = [
  {name: "coach-setup", url: `${APP}/`, widths: WEB},
  {name: "coach-coached", url: `${APP}/coach?session=${sessions.coached}`, widths: WEB, wait: ".draft, .reply, [data-reply]"},
  {name: "coach-long", url: `${APP}/coach?session=${sessions.long}`, widths: [1280, 1440, 1920]},
  {name: "baseline", url: `${APP}/baseline`, widths: WEB},
  {name: "guide", url: `${APP}/workspace/captured-calls`, widths: WEB},
  {name: "ext-capture", url: `${EXT}/capture.html?tab=7&meeting=/abc-defg-hij`, widths: CAPTURE, ext: true},
  {name: "ext-capture-check", url: `${EXT}/capture.html?tab=7&meeting=/abc-defg-hij`, widths: CAPTURE, ext: true,
   setup: async page => {
     // The rep describes the call first, so the rehearsal runs on their own facts.
     await page.fill("#product", "Roomwise"); await page.fill("#facts", "Trials last 14 days.\nRoomwise syncs with Google Calendar.");
     await page.click("#precheck"); await page.waitForFunction(() =>
     /^(Ready|Not ready)/.test(document.getElementById("check-coaching")?.textContent || ""), null, {timeout: 20000}); }},
  {name: "ext-capture-restored", url: `${EXT}/capture.html?tab=7&meeting=/abc-defg-hij`, widths: CAPTURE, ext: true,
   session: sessions.meet, setup: async page => page.waitForFunction(() =>
     /capture stopped/i.test(document.getElementById("status")?.textContent || ""), null, {timeout: 10000})},
  // A failed check: the hosted address can't be reached, so only the connection row makes a claim.
  {name: "ext-capture-fail", url: `${EXT}/capture.html?tab=7&meeting=/abc-defg-hij`, widths: [360, 1440], ext: true,
   backendUrl: "https://pitchlens.invalid", setup: async page => { await page.click("#precheck");
     await page.waitForSelector("#row-connection.is-fail", {timeout: 20000}); }},
  // Mid-call. Real capture needs Chrome's tab audio, so the live parts are set by hand on the restored call:
  // the phase, the clock, a level on each meter and the words still being heard.
  {name: "ext-capture-live", url: `${EXT}/capture.html?tab=7&meeting=/abc-defg-hij`, widths: CAPTURE, ext: true,
   session: sessions.meet, setup: async page => {
     await page.waitForFunction(() => /capture stopped/i.test(document.getElementById("status")?.textContent || ""), null, {timeout: 10000});
     await page.evaluate(() => {
       const $ = id => document.getElementById(id);
       document.body.dataset.phase = "capturing";
       $("phase-title").textContent = "Capturing";
       $("live").hidden = false; $("clock").textContent = "0:41";
       $("status").textContent = "Capture is running. Keep this tab open while you're in Meet.";
       $("level-tab").textContent = "Listening"; $("meter-tab").style.setProperty("--level", ".62");
       $("level-mic").textContent = "Listening"; $("meter-mic").style.setProperty("--level", ".18");
       $("partial-tab").textContent = "So if we started with the design team on the third floor";
       $("start").disabled = true; $("stop").disabled = false; $("end-session").disabled = true;
     });
   }},
  {name: "ext-panel", url: `${EXT}/panel.html?session=${sessions.meet}&backend=${APP}`, widths: PANEL, ext: true,
   setup: async page => page.waitForFunction(() => document.getElementById("reply")?.textContent, null, {timeout: 15000})},
  {name: "ext-panel-earlier", url: `${EXT}/panel.html?session=${sessions.meet}&backend=${APP}`, widths: PANEL, ext: true,
   setup: async page => { await page.waitForFunction(() => document.getElementById("reply")?.textContent, null, {timeout: 15000});
     await page.getByRole("button", {name: /show coaching/i}).first().click(); }},
  {name: "ext-panel-uncoached", url: `${EXT}/panel.html?session=${sessions.fresh}&backend=${APP}`, widths: [360], ext: true,
   setup: async page => page.waitForFunction(() => document.getElementById("reply")?.textContent, null, {timeout: 15000})},
  {name: "ext-panel-empty", url: `${EXT}/panel.html?session=${sessions.empty}&backend=${APP}`, widths: PANEL, ext: true,
   setup: async page => page.waitForFunction(() => /up to date|to confirm|no lines yet/i.test(document.getElementById("panel-status")?.textContent || ""), null, {timeout: 15000})},
  {name: "ext-panel-nosession", url: `${EXT}/panel.html`, widths: [360], ext: true},
  {name: "ext-panel-ended", url: `${EXT}/panel.html?session=${sessions.ended}&backend=${APP}`, widths: PANEL, ext: true,
   setup: async page => page.waitForFunction(() => /ended/i.test(document.getElementById("panel-status")?.textContent || ""), null, {timeout: 15000})},
];

// Measured in the page: overflow past the viewport, clipped text, small touch targets, and text contrast.
function measure() {
  const problems = [];
  const vw = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth > vw + 1) problems.push(`page scrolls sideways: ${document.documentElement.scrollWidth}px > ${vw}px`);
  const visible = el => { const s = getComputedStyle(el), r = el.getBoundingClientRect();
    // 1px boxes are visually hidden on purpose (still read by screen readers), not clipped by mistake.
    return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none" && +s.opacity !== 0 && !el.closest("[hidden],.visually-hidden"); };
  const label = el => (el.id ? "#" + el.id : el.tagName.toLowerCase() + (el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).join(".") : ""))
    + ` "${(el.innerText || el.value || el.getAttribute("aria-label") || "").trim().slice(0, 40)}"`;
  for (const el of document.querySelectorAll("body *")) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    if (r.right > vw + 1 && s.position !== "fixed") problems.push(`past the right edge by ${Math.round(r.right - vw)}px: ${label(el)}`);
    if (["hidden", "clip"].includes(s.overflowX) && el.scrollWidth > el.clientWidth + 1 && el.innerText?.trim()) problems.push(`clipped text: ${label(el)}`);
  }
  // A target's reach includes an absolutely placed ::before/::after that extends it (the usual hit-area trick).
  const reach = el => {
    const r = el.getBoundingClientRect();
    let {left, top, right, bottom} = r;
    if (getComputedStyle(el).position !== "static") for (const pseudo of ["::before", "::after"]) {
      const p = getComputedStyle(el, pseudo);
      if (p.content === "none" || p.position !== "absolute") continue;
      const [t, rr, b, l] = ["top", "right", "bottom", "left"].map(k => parseFloat(p[k]));
      if (![t, rr, b, l].every(Number.isFinite)) continue;
      left = Math.min(left, r.left + l); top = Math.min(top, r.top + t);
      right = Math.max(right, r.right - rr); bottom = Math.max(bottom, r.bottom - b);
    }
    return {width: right - left, height: bottom - top, offscreen: r.right <= 0 || r.bottom <= 0 || r.left >= vw};
  };
  if (matchMedia("(pointer:coarse)").matches) for (const el of document.querySelectorAll("a[href],button,select,input,textarea,summary,[role=button]")) {
    if (!visible(el) || el.closest("p,li,dd") && el.tagName === "A") continue;
    const r = reach(el);
    if (r.offscreen) continue;   // skip links wait off-screen until focused
    if (r.height < 43.5 || r.width < 43.5) problems.push(`touch target ${Math.round(r.width)}×${Math.round(r.height)}: ${label(el)}`);
  }
  const rgb = c => (c.match(/[\d.]+/g) || []).map(Number);
  const lum = ([r, g, b]) => [r, g, b].map(v => (v /= 255) <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((a, v, i) => a + v * [.2126, .7152, .0722][i], 0);
  const background = el => { for (let e = el; e; e = e.parentElement) { const c = rgb(getComputedStyle(e).backgroundColor); if (c.length >= 3 && (c[3] ?? 1) > .5) return c; } return rgb(getComputedStyle(document.documentElement).backgroundColor); };
  const seen = new Set();
  for (const el of document.querySelectorAll("body *")) {
    if (!visible(el) || ![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue;
    const s = getComputedStyle(el); if (el.closest("button:disabled,[aria-disabled=true]")) continue;
    const fg = rgb(s.color), bg = background(el); const a = fg[3] ?? 1;
    const mixed = fg.slice(0, 3).map((v, i) => v * a + bg[i] * (1 - a));
    const [l1, l2] = [lum(mixed), lum(bg)].sort((x, y) => y - x); const ratio = (l1 + .05) / (l2 + .05);
    const large = parseFloat(s.fontSize) >= 24 || parseFloat(s.fontSize) >= 18.66 && +s.fontWeight >= 700;
    if (ratio < (large ? 3 : 4.5)) { const key = label(el); if (!seen.has(key)) { seen.add(key); problems.push(`contrast ${ratio.toFixed(2)}: ${key}`); } }
  }
  return {problems, height: document.documentElement.scrollHeight};
}

const browser = await chromium.launch({executablePath: "/usr/bin/google-chrome-stable", headless: true,
  args: ["--disable-web-security", "--font-render-hinting=none", "--hide-scrollbars"]});
const report = {}, log = [];
for (const target of TARGETS) {
  if (only.length && !only.includes(target.name)) continue;
  mkdirSync(join(out, target.name), {recursive: true});
  for (const theme of themes) for (const width of target.widths) {
    const phone = width < 600;
    const context = await browser.newContext({viewport: {width, height: phone ? 780 : 900}, colorScheme: theme,
      deviceScaleFactor: 1, isMobile: phone && !target.ext, hasTouch: phone && !target.ext, reducedMotion: "no-preference"});
    if (target.ext) await context.addInitScript(shim(target.session, target.backendUrl));
    const page = await context.newPage();
    const tag = `${target.name} ${theme} ${width}`;
    page.on("console", m => { if (["error", "warning"].includes(m.type())) log.push(`[${tag}] console.${m.type()}: ${m.text()}`); });
    page.on("pageerror", e => log.push(`[${tag}] page error: ${e.message}`));
    page.on("requestfailed", r => log.push(`[${tag}] request failed: ${r.url()} ${r.failure()?.errorText}`));
    page.on("response", r => { if (r.status() >= 400) log.push(`[${tag}] HTTP ${r.status()}: ${r.url()}`); });
    try {
      await page.goto(target.url, {waitUntil: "networkidle"});
      if (target.wait) await page.waitForSelector(target.wait, {timeout: 15000}).catch(() => log.push(`[${tag}] never showed ${target.wait}`));
      if (target.setup) await target.setup(page);
      await settle(page);
      const result = await page.evaluate(measure);
      report[tag] = result;
      for (const p of result.problems) log.push(`[${tag}] ${p}`);
      await page.screenshot({path: join(out, target.name, `${theme}-${width}.png`), fullPage: true});
      // Sticky parts (the panel's confirm dock) only sit where they belong in the real viewport.
      if (target.name.startsWith("ext-panel")) await page.screenshot({path: join(out, target.name, `${theme}-${width}-view.png`)});
    } catch (error) { log.push(`[${tag}] FAILED: ${error.message.split("\n")[0]}`); }
    await context.close();
  }
}
await browser.close();
writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 1));
writeFileSync(join(out, "console.txt"), log.join("\n") + "\n");
console.log(`${Object.keys(report).length} captures, ${log.length} notes → ${out}/console.txt`);
