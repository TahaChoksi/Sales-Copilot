import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';
import {fakeDocument} from './fake-dom.mjs';

const script = readFileSync(new URL('../build/capture.js', import.meta.url), 'utf8');

// The capture page with fake sockets and audio. Timers are manual: `timers` lists every one set, and a test fires one
// by calling its `fn`, so reconnect delays are checked without waiting for them.
function capturePage({chrome, api} = {}) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {addEventListener() {}, querySelectorAll: () => []});
    return elements.get(id);
  }
  const sockets = [];
  class Socket {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    send(message) { this.sent.push(typeof message === 'string' ? JSON.parse(message) : message); }
    close() { this.readyState = 3; }
    // The connection drops or the server closes it.
    drop(code, reason = '') { this.readyState = 3; this.onclose?.({code, reason}); }
    ready() { this.onmessage({data: JSON.stringify({type: 'audio_ready'})}); }
  }
  const timers = [];
  const worklets = [];
  const context = vm.createContext({
    document: {getElementById: element}, location: {origin: 'local'}, URL, crypto,
    window: {addEventListener() {}}, WebSocket: Socket,
    setTimeout: (fn, ms) => { const timer = {fn, ms, cleared: false}; timers.push(timer); return timer; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
    ...(chrome ? {chrome} : {}),
    AudioContext: class {
      state = 'running';
      sampleRate = 16000;
      audioWorklet = {addModule: async () => {}};
      createMediaStreamSource() { return {connect() {}}; }
      createGain() { return {gain: {}}; }
      resume() {}
      close() {}
    },
    AudioWorkletNode: class {
      constructor() { worklets.push(this); }
      port = {postMessage: ({type}) => {
        assert.equal(type, 'flush');
        queueMicrotask(() => this.port.onmessage({data: {type: 'flushed'}}));
      }};
      connect() { return {connect() {}}; }
    },
  });
  vm.runInContext(script, context);
  if (api) vm.runInContext(`useBackend(${JSON.stringify(api)})`, context);
  async function start() {
    const track = {stopped: false, stop() { this.stopped = true; }};
    const ready = context.connectSource({getTracks: () => [track]}, null, 'Meeting tab');
    const socket = sockets.at(-1);
    socket.ready();
    await ready;
    return {socket, track};
  }
  // A 100 ms frame from the worklet, made in the page's realm so it passes its ArrayBuffer check.
  const frame = () => worklets.at(-1).port.onmessage({data: vm.runInContext('new ArrayBuffer(3200)', context)});
  // Reconnect timers still waiting: the ones that open a new socket, neither fired nor cleared.
  const pending = () => timers.filter(timer => !timer.cleared && !timer.fired && /new WebSocket/.test(String(timer.fn)));
  const fire = timer => { timer.fired = true; timer.fn(); };
  return {start, stop: () => context.stopCapture(), status: () => element('status').textContent,
    tabStatus: () => element('level-tab').textContent, sockets, timers, pending, fire, frame, context};
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

for (const confirmed of [true, false]) {
  test('capture stop with final acknowledgement ' + confirmed, async () => {
    const page = capturePage();
    const {socket, track} = await page.start();
    const done = page.stop();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(track.stopped, true);
    assert.deepEqual(socket.sent, [{type: 'stop'}]);
    if (confirmed) socket.onmessage({data: '{"type":"audio_stopped"}'});
    socket.close();
    socket.onclose();
    await done;
    assert.match(page.status(), confirmed ? /Audio stopped\. Review/ : /not confirmed/);
  });
}

test('late close from a stopped socket leaves restarted capture running', async () => {
  const page = capturePage();
  const first = await page.start();
  first.socket.onmessage({data: '{"type":"audio_ack","received_ms":1000}'});
  assert.equal(page.tabStatus(), 'Listening');
  const done = page.stop();
  await new Promise(resolve => setImmediate(resolve));
  first.socket.onmessage({data: '{"type":"audio_stopped"}'});
  await done;
  const second = await page.start();
  first.socket.onclose();
  assert.equal(second.track.stopped, false);
  assert.deepEqual(second.socket.sent, []);
});

test('a dropped capture socket reconnects to the same session with backoff and a fresh source', async () => {
  const page = capturePage();
  const {socket: first} = await page.start();
  first.onopen();
  first.drop(1006);
  // Nothing was queued: audio while disconnected is counted and dropped.
  for (let i = 0; i < 12; i++) page.frame();
  assert.equal(page.tabStatus(), 'Reconnecting · try 1 of 5');
  assert.match(page.status(), /^Lost the connection to Pitch Lens\. Reconnecting in 1 s/);
  assert.deepEqual(page.pending().map(timer => timer.ms), [1000]);
  page.fire(page.pending()[0]);
  const second = page.sockets.at(-1);
  assert.notEqual(second, first);
  assert.equal(second.url, first.url);
  // A try that fails before it is ready waits twice as long for the next one.
  second.drop(1006);
  assert.deepEqual(page.pending().map(timer => timer.ms), [2000]);
  page.fire(page.pending()[0]);
  const third = page.sockets.at(-1);
  third.onopen();
  // The backend wants a new source ID for each continuous stream.
  assert.notEqual(third.sent[0].source_id, first.sent[0].source_id);
  assert.equal(third.sent[0].type, 'start');
  third.ready();
  assert.equal(page.tabStatus(), 'Listening');
  assert.equal(page.status(), 'Reconnected. About 1 s of meeting tab audio was missed while disconnected.');
  assert.deepEqual(page.pending(), []);
  page.frame();
  assert.equal(third.sent.filter(message => message.byteLength === 3200).length, 1);
  assert.equal(first.sent.length, 1);
  // A later drop starts the backoff again from 1 s, and messages from replaced sockets are ignored.
  first.onmessage({data: JSON.stringify({type: 'audio_stopped'})});
  third.drop(1001);
  assert.deepEqual(page.pending().map(timer => timer.ms), [1000]);
});

test('a reconnect try that never becomes ready is abandoned for the next one', async () => {
  const page = capturePage();
  const {socket} = await page.start();
  socket.drop(1006);
  page.fire(page.pending()[0]);
  const stuck = page.sockets.at(-1);
  const readyTimeout = page.timers.filter(timer => timer.ms === 15000 && !timer.cleared).at(-1);
  page.fire(readyTimeout);
  assert.equal(stuck.readyState, 3);
  assert.deepEqual(page.pending().map(timer => timer.ms), [2000]);
  assert.equal(page.tabStatus(), 'Reconnecting · try 2 of 5');
});

test('reconnecting gives up after five tries with a clear reason', async () => {
  const page = capturePage();
  const {socket, track} = await page.start();
  socket.drop(1006);
  const delays = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const [timer] = page.pending();
    delays.push(timer.ms);
    page.fire(timer);
    page.sockets.at(-1).drop(1006);
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 15000]);
  await settle();
  assert.deepEqual(page.pending(), []);
  assert.equal(page.sockets.length, 6);
  assert.equal(track.stopped, true);
  assert.match(page.status(), /^Lost the connection to Pitch Lens and couldn't reconnect, so capture stopped\. Check that it's still running/);
});

for (const [code, reason, expected] of [
  [1008, 'Session ended', /^This session ended on the server/],
  [1008, 'Unapproved capture origin', /SALES_COPILOT_EXTENSION_ORIGIN to local/],
  [1008, '', /refused the audio stream/],
  [1009, '', /refused the audio stream/],
  [1000, '', /closed unexpectedly/],
]) {
  test(`a ${code} close${reason ? ' (' + reason + ')' : ''} stops capture instead of reconnecting`, async () => {
    const page = capturePage();
    const {socket, track} = await page.start();
    socket.drop(code, reason);
    await settle();
    assert.deepEqual(page.pending(), []);
    assert.equal(page.sockets.length, 1);
    assert.equal(track.stopped, true);
    assert.match(page.status(), expected);
  });
}

test('"try again later" (1013) reconnects after at least 5 s', async () => {
  const page = capturePage();
  const {socket} = await page.start();
  socket.drop(1013);
  assert.deepEqual(page.pending().map(timer => timer.ms), [5000]);
  assert.match(page.status(), /Reconnecting in 5 s/);
});

test('a passing Scribe failure reconnects instead of stopping capture', async () => {
  const page = capturePage();
  const {socket, track} = await page.start();
  socket.onmessage({data: JSON.stringify({type: 'error', code: 'scribe_unavailable'})});
  socket.drop(1011);
  await settle();
  assert.equal(track.stopped, false);
  assert.deepEqual(page.pending().map(timer => timer.ms), [1000]);
});

for (const code of ['scribe_disconnected', 'scribe_timeout', 'scribe_rate_limited']) {
  test(`a ${code} error followed by 1013 reconnects`, async () => {
    const page = capturePage();
    const {socket, track} = await page.start();
    socket.onmessage({data: JSON.stringify({type: 'error', code})});
    socket.drop(1013);
    await settle();
    assert.equal(track.stopped, false);
    assert.deepEqual(page.pending().map(timer => timer.ms), [5000]);
  });
}

test('no reconnect after the rep stops capture', async () => {
  const page = capturePage();
  const {socket} = await page.start();
  const done = page.stop();
  await settle();
  socket.onmessage({data: JSON.stringify({type: 'audio_stopped'})});
  socket.drop(1006);
  await done;
  assert.deepEqual(page.pending(), []);
  assert.equal(page.sockets.length, 1);
  assert.match(page.status(), /^Audio stopped\. Review/);
});

test('stopping while a reconnect waits cancels it', async () => {
  const page = capturePage();
  const {socket, track} = await page.start();
  socket.drop(1006);
  const [timer] = page.pending();
  await page.stop();
  assert.equal(timer.cleared, true);
  // Even a timer that already fired starts no new connection.
  timer.fn();
  assert.equal(page.sockets.length, 1);
  assert.equal(track.stopped, true);
  assert.match(page.status(), /^Capture stopped while reconnecting/);
  assert.match(page.tabStatus(), /^Stopped · /);
});

test('stopping while a reconnect try is connecting closes it and tries no more', async () => {
  const page = capturePage();
  const {socket} = await page.start();
  socket.drop(1006);
  page.fire(page.pending()[0]);
  const trying = page.sockets.at(-1);
  trying.readyState = 0;
  await page.stop();
  assert.equal(trying.readyState, 3);
  assert.deepEqual(trying.sent, []);
  trying.drop(1006);
  await settle();
  assert.deepEqual(page.pending(), []);
  assert.equal(page.sockets.length, 2);
  assert.match(page.status(), /^Capture stopped while reconnecting/);
});

test('a hosted backend that drops for good points the rep at the Access sign-in', async () => {
  const page = capturePage({api: 'https://copilot.example.com'});
  const {socket} = await page.start();
  assert.match(socket.url, /^wss:\/\/copilot\.example\.com\/api\/v1\/sessions\//);
  socket.drop(1006);
  for (let attempt = 0; attempt < 5; attempt++) { page.fire(page.pending()[0]); page.sockets.at(-1).drop(1006); }
  await settle();
  assert.match(page.status(), /couldn't reconnect.*Cloudflare Access sign-in expired, open https:\/\/copilot\.example\.com\/ in a Chrome tab/);
});

test('a hosted audio connection refused at the start says to sign in again', async () => {
  const page = capturePage({api: 'https://copilot.example.com'});
  const connecting = page.context.connectSource({getTracks: () => []}, null, 'Meeting tab');
  // The Access check refuses the WebSocket upgrade, which the browser reports as an error, then a close.
  page.sockets[0].onerror();
  await assert.rejects(connecting, /Cannot open the audio connection to copilot\.example\.com\. If your Cloudflare Access sign-in expired/);
  page.sockets[0].drop(1006);
  assert.deepEqual(page.pending(), []);
});

test('reopening the same meeting restores pending reviews without capturing audio', async () => {
  const {el: element, document} = fakeDocument();
  let configuredPanel;
  const paths = [];
  const segment = {source_id: 'tab', segment_id: 'scribe-1', is_final: true, speaker: null, text: 'Demo', start_ms: 18000};
  const reviewed = {turn_id: 'reviewed', text: 'Corrected demo', speaker: 'customer'};
  const context = vm.createContext({
    document, clearTimeout, setTimeout,
    location: {search: '?tab=7&meeting=%2Fdemo', origin: 'chrome-extension://demo'},
    URLSearchParams, AbortSignal, window: {addEventListener() {}},
    chrome: {
      storage: {session: {async get(key) {
        assert.equal(key, 'meeting:7:/demo');
        return {[key]: 'session-demo'};
      }}},
      sidePanel: {async setOptions(options) { configuredPanel = options; }},
    },
    fetch: async path => {
      paths.push(path);
      const data = path.endsWith('/transcripts')
        ? {segments: [{segment, gaps: [], turn: null},
          {segment: {...segment, segment_id: 'scribe-2'}, gaps: [], turn: reviewed, reviewed_text: reviewed.text},
          {segment: {...segment, segment_id: 'audio-1'}, gaps: [], turn: reviewed, reviewed_text: null}]}
        : {status: 'active', product: {name: 'Demo', facts: []}};
      return {ok: true, status: 200, json: async () => data};
    },
  });
  vm.runInContext(script, context);
  await context.restoreSession();
  assert.equal(paths.length, 2);
  const [pendingTurn, confirmedTurn, automaticTurn] = element('transcripts').children;
  // Tagged only when the line is an exception: waiting for review, or added without one.
  assert.equal(pendingTurn.children[0].textContent, 'Unknown speaker · 0:18 · To confirm');
  assert.equal(confirmedTurn.children[0].textContent, 'Customer · 0:18');
  assert.equal(automaticTurn.children[0].textContent, 'Customer · 0:18 · Auto');
  assert.equal(pendingTurn.children[1].textContent, 'Demo');
  // Who said it is asked inline, with the panel's two answers.
  assert.equal(pendingTurn.children[2].children[0].children[0].textContent, 'Who said this?');
  assert.deepEqual(pendingTurn.children[2].children[0].children.slice(1).map(c => c.textContent), ['Customer', 'Me', 'Edit words']);
  assert.equal(confirmedTurn.children[1].textContent, 'Corrected demo');
  assert.equal(confirmedTurn.children.length, 2);
  assert.equal(configuredPanel.tabId, 7);
  assert.match(configuredPanel.path, /session=session-demo/);
  assert.equal(element('status').textContent, 'Capture stopped · 1 line to confirm, then end the session.');
});

for (const finishWithout of [false, true]) {
  test('ending with unreviewed segments asks first; finish without them ' + finishWithout, async () => {
    const {el: element, document} = fakeDocument();
    const ends = [];
    const context = vm.createContext({
      document, clearTimeout, setTimeout,
      location: {search: '?tab=7&meeting=%2Fdemo', origin: 'chrome-extension://demo'},
      URLSearchParams, AbortSignal, window: {addEventListener() {}},
      chrome: {
        storage: {session: {get: async key => ({[key]: 'session-demo'}), remove: async () => {}}},
        sidePanel: {async setOptions() {}},
      },
      fetch: async (path, options) => {
        if (path.endsWith('/end')) {
          const discard = JSON.parse(options.body).discard_pending_reviews;
          ends.push(discard);
          return discard
            ? {ok: true, status: 200, json: async () => ({status: 'ended'})}
            : {ok: false, status: 409, json: async () => ({detail: {code: 'pending_reviews', pending: 2}})};
        }
        const data = path.endsWith('/transcripts') ? {segments: []} : {status: 'active', product: {name: 'Demo', facts: []}};
        return {ok: true, status: 200, json: async () => data};
      },
    });
    vm.runInContext(script, context);
    await context.restoreSession();
    await context.endSession(false);
    // Asked on the page, not in a browser dialog.
    assert.equal(element('end-confirm').hidden, false);
    assert.match(element('end-confirm-text').textContent, /^2 lines still need checking\. .*can't be checked\.$/);
    if (finishWithout) await context.endSession(true);
    assert.deepEqual(ends, finishWithout ? [false, true] : [false]);
    if (finishWithout) assert.match(element('status').textContent, /Session ended/);
    // Kept open: the rep can end again after reviewing. Ended: nothing left to end.
    assert.equal(element('end-session').disabled, finishWithout);
  });
}

for (const coachingReady of [true, false]) {
  test('pre-call check reports transcription and coaching separately; coaching ready ' + coachingReady, async () => {
    const {el: element, document} = fakeDocument();
    element('provider').value = 'scribe';
    const calls = [];
    const context = vm.createContext({
      document, location: {origin: 'chrome-extension://demo'}, URL,
      window: {addEventListener() {}}, URLSearchParams, AbortSignal,
      fetch: async (url, options) => {
        calls.push(url);
        const data = url.includes('/readiness') ? {
          transcription: {ready: false, problems: ['Set ELEVENLABS_API_KEY and restart the backend.']},
          coaching: coachingReady ? {ready: true, problems: []}
            : {ready: false, problems: ['To enable coaching: Set ANTHROPIC_API_KEY to coach with Claude.']},
          data_flow: {audio: 'ElevenLabs Scribe (redacted text comes back)',
            reviewed_text_and_facts: ['Ollama (qwen2.5:7b) at coach.example.com', 'Claude (claude-opus-5-5) at Anthropic']},
        } : {provider: 'ollama', model: 'qwen2.5:7b', seconds: 1.4, customer: 'Is there a trial? We start Monday.',
          suggested_reply: 'Trials last 14 days.', reply_replaced: false,
          findings: [{kind: 'question', quote: 'Is there a trial?'}]};
        assert.equal(options?.method, url.includes('/check') ? 'POST' : undefined);
        return {ok: true, json: async () => data};
      },
    });
    vm.runInContext(script, context);
    await context.preCallCheck();
    assert.equal(element('row-connection').className, 'is-ok');
    assert.equal(element('row-transcription').className, 'is-fail');
    assert.match(element('check-transcription').textContent, /^Not ready\. Set ELEVENLABS_API_KEY/);
    assert.equal(element('flow-text').textContent, 'Checked lines and your facts go to '
      + 'Ollama at coach.example.com, or if unavailable, Claude at Anthropic.');
    if (coachingReady) {
      assert.equal(element('row-coaching').className, 'is-ok');
      assert.equal(element('check-coaching').textContent, 'Ready. Ollama answered in 1.4 s.');
      // The proof is a real suggestion: the made-up line marked the way the panel marks one, and the reply.
      const [mark, rest] = element('sample-line').children.filter(child => child !== '');
      assert.deepEqual([mark.textContent, mark.dataset.kind, rest], ['Is there a trial?', 'question', ' We start Monday.']);
      assert.equal(element('sample-reply').textContent, 'Trials last 14 days.');
      assert.equal(element('check-sample').hidden, false);
    } else {
      assert.equal(element('row-coaching').className, 'is-fail');
      assert.match(element('check-coaching').textContent, /^Not ready\. To enable coaching/);
      assert.equal(calls.some(url => url.includes('/coaching/check')), false);
      assert.equal(element('check-sample').hidden, true);
    }
    assert.equal(element('precheck').disabled, false);
  });
}

// The capture page on a saved hosted backend, with the given Chrome host permission and fetch.
function hostedPage(fetch, allowed = true) {
  const {el: element, document} = fakeDocument();
  element('provider').value = 'scribe';
  const context = vm.createContext({
    document, location: {origin: 'chrome-extension://demo'}, URL,
    window: {addEventListener() {}}, URLSearchParams, AbortSignal, fetch,
    chrome: {storage: {local: {get: async () => ({backendUrl: 'https://copilot.example.com'})}},
      permissions: {contains: async ({origins}) => allowed && origins.join() === 'https://copilot.example.com/*'}},
  });
  vm.runInContext(script, context);
  return {element, context};
}
const SIGN_IN = /^Your Cloudflare Access sign-in for copilot\.example\.com is missing or has expired\. Select Sign in to Pitch Lens under Change address .*sign in, then try again\.$/;

test('a saved hosted backend is used for every request, with the Access login cookie', async () => {
  const calls = [];
  const {element, context} = hostedPage(async (url, options) => {
    calls.push([url, options.credentials, options.redirect]);
    return {ok: false, status: 403, json: async () => ({})};
  });
  await context.preCallCheck();
  assert.deepEqual(calls[0], ['https://copilot.example.com/api/v2/capture/readiness?provider=scribe&extension_origin=chrome-extension%3A%2F%2Fdemo',
    'include', 'manual']);
  // A 403 from Cloudflare Access points the rep at signing in, not at starting a local backend.
  assert.equal(element('row-connection').className, 'is-fail');
  assert.match(element('check-connection').textContent, SIGN_IN);
  // Nothing past the connection was checked, so those rows make no claim either way.
  assert.equal(element('row-coaching').className, '');
  assert.equal(element('backend-signin').hidden, false);
  assert.equal(element('backend-signin').href, 'https://copilot.example.com/');
});

const html = {get: name => name.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null};
for (const [name, response] of [
  ['a redirect to the Access login page', {type: 'opaqueredirect', ok: false, status: 0}],
  ['a 401', {ok: false, status: 401}],
  ['the login page HTML instead of JSON', {ok: true, status: 200, headers: html}],
  ['a followed redirect to another site', {ok: true, status: 200, redirected: true,
    url: 'https://team.cloudflareaccess.com/cdn-cgi/access/login'}],
]) {
  test(`${name} from a hosted backend asks the rep to sign in to Access`, async () => {
    const {element, context} = hostedPage(async () => ({json: async () => { throw SyntaxError('not JSON'); }, ...response}));
    await context.preCallCheck();
    assert.equal(element('row-connection').className, 'is-fail');
    assert.match(element('check-connection').textContent, SIGN_IN);
  });
}

test('a hosted backend whose host permission is missing says how to grant it, without a request', async () => {
  const {element, context} = hostedPage(async () => { throw Error('no request may be made without the permission'); }, false);
  await context.preCallCheck();
  assert.equal(element('check-connection').textContent, "Chrome hasn't allowed this extension to reach copilot.example.com. "
    + 'Open Change address, select Save address and choose Allow when Chrome asks.');
  // Starting capture and ending the session say the same.
  await assert.rejects(context.checkReadiness(), /Chrome hasn't allowed this extension to reach copilot\.example\.com/);
});

test('a hosted backend that is down still names signing in as a possible cause', async () => {
  const {element, context} = hostedPage(async () => { throw TypeError('Failed to fetch'); });
  await context.preCallCheck();
  assert.match(element('check-connection').textContent, /^Can't reach https:\/\/copilot\.example\.com\. If it's running, .*sign in/);
});

test('one tap confirms a line on the capture page, which then shows its evidence and pins the reply', async () => {
  const {el: element, document} = fakeDocument();
  element('facts').value = 'Trials last 14 days.';
  const segment = {source_id: 'tab', segment_id: 'scribe-1', is_final: true, speaker: null, text: 'Is there a trial?', start_ms: 18000};
  const reviews = [];
  const context = vm.createContext({
    document, clearTimeout, setTimeout,
    location: {search: '?tab=7&meeting=%2Fdemo', origin: 'chrome-extension://demo'},
    URLSearchParams, AbortSignal, window: {addEventListener() {}},
    chrome: {storage: {session: {get: async key => ({[key]: 'session-demo'})}}, sidePanel: {async setOptions() {}}},
    fetch: async (path, options) => {
      let data;
      if (path.endsWith('/transcripts/review')) {
        const body = JSON.parse(options.body);
        reviews.push(body);
        data = {segment, gaps: [], turn: {turn_id: 't1', text: body.text, speaker: body.speaker}, reviewed_text: body.text};
      } else if (path.endsWith('/analysis')) {
        data = {advice: {suggested_reply: 'Trials last 14 days. Which team would start?',
          findings: [{kind: 'question', quote: 'Is there a trial?'}]}};
      } else if (path.endsWith('/transcripts')) data = {segments: [{segment, gaps: [], turn: null}]};
      else data = {status: 'active', product: {name: 'Demo', facts: ['Trials last 14 days.']}};
      return {ok: true, status: 200, json: async () => data};
    },
  });
  vm.runInContext(script, context);
  await context.restoreSession();
  const line = element('transcripts').children[0];
  const customer = line.children[2].children[0].children[1];
  customer.onclick();
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reviews, [{source_id: 'tab', segment_id: 'scribe-1', text: 'Is there a trial?', speaker: 'customer'}]);
  assert.equal(line.children[2].hidden, true);
  const mark = line.children[1].children.find(child => typeof child !== 'string');
  assert.equal(mark.dataset.kind, 'question');
  assert.equal(element('live-card').hidden, false);
  assert.equal(element('live-reply').textContent, 'Trials last 14 days. Which team would start?');
  assert.equal(element('live-fact').hidden, false);
});

test('a reopened capture page pins the coached reply and marks it out of date while newer words wait', async () => {
  const {el: element, document} = fakeDocument();
  const coachedTurn = {turn_id: 't1', text: 'Is there a trial?', speaker: 'customer'};
  document.body = {dataset: {}};
  const context = vm.createContext({
    document, clearTimeout, setTimeout,
    location: {search: '?tab=7&meeting=%2Fdemo', origin: 'chrome-extension://demo'},
    URLSearchParams, AbortSignal, window: {addEventListener() {}},
    chrome: {storage: {session: {get: async key => ({[key]: 'session-demo'})}}, sidePanel: {async setOptions() {}}},
    fetch: async path => {
      const data = path.endsWith('/transcripts') ? {segments: [
        {segment: {source_id: 'tab', segment_id: 'scribe-1', is_final: true, speaker: 'customer', text: coachedTurn.text, start_ms: 24000},
          gaps: [], turn: coachedTurn, reviewed_text: coachedTurn.text},
        {segment: {source_id: 'tab', segment_id: 'scribe-2', is_final: true, speaker: null, text: 'Can you send pricing?', start_ms: 37000},
          gaps: [], turn: null}]}
        : {status: 'active', product: {name: 'Demo', facts: []}, coaching_by_turn: {t1: {advice: {
          suggested_reply: 'Trials last 14 days.', findings: [{kind: 'question', quote: 'Is there a trial?'}]}}}};
      return {ok: true, status: 200, json: async () => data};
    },
  });
  vm.runInContext(script, context);
  await context.restoreSession();
  assert.equal(element('live-card').hidden, false);
  assert.equal(element('live-reply').textContent, 'Trials last 14 days.');
  // Capture has stopped, so this is a record of the call, not a line to say now.
  assert.equal(element('live-label').textContent, 'Suggested reply');
  document.body.dataset.phase = 'capturing';
  context.updateLiveCard();
  assert.equal(element('live-label').textContent, 'Say next');
  assert.equal(element('live-stale').textContent, 'They said more at 0:37. Confirm it below to update.');
  assert.equal(element('live-copy').textContent, 'Copy anyway');
});

test('each cited part of the pinned reply carries the number of the words it answers', async () => {
  const {el: element, document} = fakeDocument();
  const coachedTurn = {turn_id: 't1', text: 'Is there a trial?', speaker: 'customer'};
  document.body = {dataset: {}};
  const context = vm.createContext({
    document, clearTimeout, setTimeout,
    location: {search: '?tab=7&meeting=%2Fdemo', origin: 'chrome-extension://demo'},
    URLSearchParams, AbortSignal, window: {addEventListener() {}},
    chrome: {storage: {session: {get: async key => ({[key]: 'session-demo'})}}, sidePanel: {async setOptions() {}}},
    fetch: async path => {
      const data = path.endsWith('/transcripts') ? {segments: [
        {segment: {source_id: 'tab', segment_id: 'scribe-1', is_final: true, speaker: 'customer', text: coachedTurn.text, start_ms: 24000},
          gaps: [], turn: coachedTurn, reviewed_text: coachedTurn.text},
        {segment: {source_id: 'tab', segment_id: 'scribe-2', is_final: true, speaker: null, text: 'Can you send pricing?', start_ms: 37000},
          gaps: [], turn: null}]}
        : {status: 'active', product: {name: 'Demo', facts: []}, coaching_by_turn: {t1: {advice: {
          suggested_reply: 'Trials last 14 days. Which team first?', findings: [{kind: 'question', quote: 'Is there a trial?'}],
          reply_parts: [{start: 0, end: 20, quotes: ['Is there a trial?']}, {start: 21, end: 38, quotes: ['not a finding']}]}}}};
      return {ok: true, status: 200, json: async () => data};
    },
  });
  vm.runInContext(script, context);
  await context.restoreSession();
  const reply = element('live-reply').children;
  const part = reply.find(child => typeof child !== 'string' && child.className === 'part');
  assert.equal(part.dataset.n, '1');
  assert.equal(part.children.at(-1).children[0].textContent, '1');
  // A part citing nothing the coach marked is shown as plain words, never with a number.
  assert.equal(reply.filter(child => typeof child !== 'string' && child.className === 'part').length, 1);
});

test('marks are numbered across the call, so a second coached line continues from the first', async () => {
  const {el: element, document} = fakeDocument();
  document.body = {dataset: {}};
  const first = {turn_id: 't1', text: 'Is there a trial? We need it by January.', speaker: 'customer'};
  const second = {turn_id: 't2', text: 'Who would set it up?', speaker: 'customer'};
  const record = (turn, id, start) => ({segment: {source_id: 'tab', segment_id: id, is_final: true, speaker: 'customer',
    text: turn.text, start_ms: start}, gaps: [], turn, reviewed_text: turn.text});
  const context = vm.createContext({
    document, clearTimeout, setTimeout,
    location: {search: '?tab=7&meeting=%2Fdemo', origin: 'chrome-extension://demo'},
    URLSearchParams, AbortSignal, window: {addEventListener() {}},
    chrome: {storage: {session: {get: async key => ({[key]: 'session-demo'})}}, sidePanel: {async setOptions() {}}},
    fetch: async path => {
      const data = path.endsWith('/transcripts') ? {segments: [record(first, 'scribe-1', 18000), record(second, 'scribe-2', 30000)]}
        : {status: 'active', product: {name: 'Demo', facts: []}, coaching_by_turn: {
          t1: {advice: {suggested_reply: 'Trials last 14 days.', findings: [
            {kind: 'question', quote: 'Is there a trial?'}, {kind: 'goal', quote: 'by January'}]}},
          t2: {advice: {suggested_reply: 'Your admin can.', findings: [{kind: 'question', quote: 'Who would set it up?'}],
            reply_parts: [{start: 0, end: 15, quotes: ['Who would set it up?']}]}}}};
      return {ok: true, status: 200, json: async () => data};
    },
  });
  vm.runInContext(script, context);
  await context.restoreSession();
  const marks = line => element('transcripts').children[line].children[1].children
    .filter(child => typeof child !== 'string').map(mark => mark.dataset.n);
  assert.deepEqual(marks(0), ['1', '2']);
  assert.deepEqual(marks(1), ['3']);
  // The pinned reply answers the second line, so its cite uses that line's number.
  const part = element('live-reply').children.find(child => typeof child !== 'string' && child.className === 'part');
  assert.equal(part.dataset.n, '3');
  assert.equal(part.children.at(-1).children[0].textContent, '3');
});

test('while recording, the call says who agreed and where the audio and words go', () => {
  const {document} = fakeDocument();
  const context = vm.createContext({document, location: {origin: 'chrome-extension://demo'}, window: {addEventListener() {}},
    clearTimeout, setTimeout});
  vm.runInContext(script, context);
  assert.equal(context.consentFlow('scribe', ['Claude (claude-opus-5-5)', 'Ollama (llama3)']),
    'Meeting audio goes to ElevenLabs Scribe. Final lines and your facts go to Claude, or if unavailable, Ollama for coaching.');
  assert.equal(context.consentFlow('local', ['Nowhere: coaching is not configured']), 'Audio stays on this computer.');
});
