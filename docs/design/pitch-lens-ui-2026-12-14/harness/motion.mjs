// Record the moments that move, so each can be read frame by frame as a contact sheet.
//
//   node motion.mjs --sessions sessions.json --out DIR [--only panel-arrival,capture-check]
//
// Needs the harness servers (see frames.mjs) and a freshly seeded sessions.json: the panel recording confirms the
// "meet" session's pending line, so seed again before reusing it for stills. Writes DIR/<name>.webm and
// DIR/<name>.json (the moment the action starts, in seconds from the start of the video) for sheet.sh/frames.
import {readFileSync, mkdirSync, writeFileSync, renameSync} from "node:fs";
import {join} from "node:path";

const core = process.env.PLAYWRIGHT_CORE || "/usr/lib/node_modules/@playwright/cli/node_modules/playwright-core/index.mjs";
const {chromium} = await import(core);
const arg = (name, fallback) => { const i = process.argv.indexOf("--" + name); return i > 0 ? process.argv[i + 1] : fallback; };
const sessions = JSON.parse(readFileSync(arg("sessions", "sessions.json"), "utf8"));
const out = arg("out", "motion");
const only = arg("only", "")?.split(",").filter(Boolean);
const APP = "http://127.0.0.1:8000", EXT = "http://127.0.0.1:8791";
const shim = session => `window.chrome = {storage: {local: {get: async () => ({}), set: async () => {}},
  session: {get: async key => (${JSON.stringify(session || "")} ? {[key]: ${JSON.stringify(session || "")}} : {}), set: async () => {}, remove: async () => {}}},
  sidePanel: {setOptions: async () => {}, open: async () => {}}, tabs: {getCurrent: async () => ({id: 2})},
  tabCapture: {getMediaStreamId: async () => "stream"}, permissions: {request: async () => true}};`;

const MOMENTS = [
  // The rep confirms a customer line; coaching arrives a moment later and plays its entrance once.
  {name: "panel-arrival", size: {width: 360, height: 780}, theme: "light", session: sessions.meet,
   url: `${EXT}/panel.html?session=${sessions.meet}&backend=${APP}`,
   ready: page => page.waitForFunction(() => !document.getElementById("review")?.hidden, null, {timeout: 15000}),
   act: page => page.click("#as-customer"),
   done: page => page.waitForSelector(".prompter.is-fresh", {timeout: 15000})},
  {name: "panel-arrival-dark", size: {width: 360, height: 780}, theme: "dark", session: sessions.meet2,
   url: `${EXT}/panel.html?session=${sessions.meet2}&backend=${APP}`,
   ready: page => page.waitForFunction(() => !document.getElementById("review")?.hidden, null, {timeout: 15000}),
   act: page => page.click("#as-customer"),
   done: page => page.waitForSelector(".prompter.is-fresh", {timeout: 15000})},
  // Copy: the words the reply rests on light up in the order they were said.
  {name: "panel-copy", size: {width: 360, height: 780}, theme: "light", session: sessions.meet,
   url: `${EXT}/panel.html?session=${sessions.meet}&backend=${APP}`,
   ready: async page => {
     await page.waitForFunction(() => !document.getElementById("copy")?.hidden && document.querySelector("#customer mark"), null, {timeout: 15000});
     await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {value: {writeText: async () => {}}}));
     await page.waitForTimeout(1500);
   },
   act: page => page.evaluate(() => document.getElementById("copy").click()),
   done: page => page.waitForSelector("#customer mark.is-traced", {timeout: 5000})},
  // The call ends: the marked phrases travel into "What they told you".
  {name: "panel-end", size: {width: 360, height: 780}, theme: "light", session: sessions.meet,
   url: `${EXT}/panel.html?session=${sessions.meet}&backend=${APP}`,
   ready: async page => {
     await page.waitForFunction(() => document.querySelector("#customer mark"), null, {timeout: 15000});
     await page.waitForTimeout(1500);
   },
   act: page => page.evaluate(([app, id]) => fetch(`${app}/api/v1/sessions/${id}/end`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({discard_pending_reviews: true})}), [APP, sessions.meet]),
   done: page => page.waitForFunction(() => !document.getElementById("recap")?.hidden, null, {timeout: 15000})},
  // The pre-call check resolves row by row, then the sample line is marked.
  {name: "capture-check", size: {width: 1280, height: 900}, theme: "light",
   url: `${EXT}/capture.html?tab=7&meeting=/abc-defg-hij`,
   ready: page => page.waitForSelector("#precheck"),
   act: async page => {
     await page.fill("#product", "Roomwise"); await page.fill("#facts", "Trials last 14 days.\nRoomwise syncs with Google Calendar.");
     await page.click("#precheck");
   },
   done: page => page.waitForSelector("#row-coaching.is-ok", {timeout: 20000})},
];

mkdirSync(out, {recursive: true});
const browser = await chromium.launch({executablePath: "/usr/bin/google-chrome-stable", headless: true,
  args: ["--disable-web-security", "--font-render-hinting=none", "--hide-scrollbars"]});
for (const moment of MOMENTS) {
  if (only.length && !only.includes(moment.name)) continue;
  const context = await browser.newContext({viewport: moment.size, colorScheme: moment.theme, deviceScaleFactor: 1,
    recordVideo: {dir: out, size: moment.size}});
  await context.addInitScript(shim(moment.session));
  const page = await context.newPage();
  const born = Date.now();
  await page.goto(moment.url, {waitUntil: "networkidle"});
  await moment.ready(page);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(600);
  const start = (Date.now() - born) / 1000;
  await moment.act(page);
  await moment.done(page);
  const end = (Date.now() - born) / 1000;
  await page.waitForTimeout(1600);   // the whole entrance, plus a beat of rest
  const video = page.video();
  await context.close();
  renameSync(await video.path(), join(out, moment.name + ".webm"));
  writeFileSync(join(out, moment.name + ".json"), JSON.stringify({start, end}));
  console.log(`${moment.name}: action at ${start.toFixed(2)} s, result at ${end.toFixed(2)} s`);
}
await browser.close();
