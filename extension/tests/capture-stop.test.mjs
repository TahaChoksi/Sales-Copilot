import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

const script = readFileSync(new URL('../build/capture.js', import.meta.url), 'utf8');

function capturePage() {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {addEventListener() {}, querySelectorAll: () => []});
    return elements.get(id);
  }
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor() { sockets.push(this); }
    send(message) { this.sent.push(JSON.parse(message)); }
    close() { this.readyState = 3; }
  }
  const context = vm.createContext({
    document: {getElementById: element}, location: {origin: 'local'},
    window: {addEventListener() {}}, WebSocket: Socket, clearTimeout, setTimeout,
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
      port = {postMessage: ({type}) => {
        assert.equal(type, 'flush');
        queueMicrotask(() => this.port.onmessage({data: {type: 'flushed'}}));
      }};
      connect() { return {connect() {}}; }
    },
  });
  vm.runInContext(script, context);
  async function start() {
    const track = {stopped: false, stop() { this.stopped = true; }};
    const ready = context.connectSource({getTracks: () => [track]}, null, 'Meeting tab');
    const socket = sockets.at(-1);
    socket.onmessage({data: JSON.stringify({type: 'audio_ready'})});
    await ready;
    return {socket, track};
  }
  return {start, stop: () => context.stopCapture(), status: () => element('status').textContent,
    tabStatus: () => element('level-tab').textContent};
}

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
  assert.equal(page.tabStatus(), 'Streaming · 1s sent');
  const done = page.stop();
  await new Promise(resolve => setImmediate(resolve));
  first.socket.onmessage({data: '{"type":"audio_stopped"}'});
  await done;
  const second = await page.start();
  first.socket.onclose();
  assert.equal(second.track.stopped, false);
  assert.deepEqual(second.socket.sent, []);
});

test('reopening the same meeting restores pending reviews without capturing audio', async () => {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      children: [], addEventListener() {}, append(...items) { this.children.push(...items); },
    });
    return elements.get(id);
  }
  let configuredPanel;
  const paths = [];
  const segment = {source_id: 'tab', segment_id: 'scribe-1', is_final: true, speaker: null, text: 'Demo'};
  const reviewed = {turn_id: 'reviewed', text: 'Corrected demo', speaker: 'customer'};
  const context = vm.createContext({
    document: {getElementById: element, createElement: tag => element(Symbol(tag))},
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
  assert.match(confirmedTurn.children[0].textContent, /Confirmed/);
  assert.match(automaticTurn.children[0].textContent, /Processed automatically/);
  assert.equal(pendingTurn.children[1].textContent, 'Demo');
  assert.equal(pendingTurn.children[2].children[0].textContent, 'Review turn');
  assert.equal(confirmedTurn.children[1].textContent, 'Corrected demo');
  assert.equal(confirmedTurn.children.length, 2);
  assert.equal(configuredPanel.tabId, 7);
  assert.match(configuredPanel.path, /session=session-demo/);
  assert.match(element('status').textContent, /Previous session restored/);
});

for (const finishWithout of [false, true]) {
  test('ending with unreviewed segments asks first; finish without them ' + finishWithout, async () => {
    const elements = new Map();
    function element(id) {
      if (!elements.has(id)) elements.set(id, {
        children: [], addEventListener() {}, append(...items) { this.children.push(...items); },
      });
      return elements.get(id);
    }
    const ends = [];
    const prompts = [];
    const context = vm.createContext({
      document: {getElementById: element, createElement: tag => element(Symbol(tag)), querySelectorAll: () => []},
      location: {search: '?tab=7&meeting=%2Fdemo', origin: 'chrome-extension://demo'},
      URLSearchParams, AbortSignal, window: {addEventListener() {}},
      confirm: message => { prompts.push(message); return finishWithout; },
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
    assert.match(prompts[0], /^2 final segments still need review/);
    assert.deepEqual(ends, finishWithout ? [false, true] : [false]);
    assert.match(element('status').textContent,
      finishWithout ? /Session ended/ : /2 final segments still need review\. Confirm them/);
    // Kept open: the rep can end again after reviewing. Ended: nothing left to end.
    assert.equal(element('end-session').disabled, finishWithout);
  });
}

for (const coachingReady of [true, false]) {
  test('pre-call check reports transcription and coaching separately; coaching ready ' + coachingReady, async () => {
    const elements = new Map();
    const element = id => {
      if (!elements.has(id)) elements.set(id, {addEventListener() {}, querySelectorAll: () => []});
      return elements.get(id);
    };
    element('provider').value = 'scribe';
    const calls = [];
    const context = vm.createContext({
      document: {getElementById: element}, location: {origin: 'chrome-extension://demo'},
      window: {addEventListener() {}}, URLSearchParams, AbortSignal,
      fetch: async (url, options) => {
        calls.push(url);
        const data = url.includes('/readiness') ? {
          transcription: {ready: false, problems: ['Set ELEVENLABS_API_KEY and restart the backend.']},
          coaching: coachingReady ? {ready: true, problems: []}
            : {ready: false, problems: ['To enable coaching: Set ANTHROPIC_API_KEY to coach with Claude.']},
          data_flow: {audio: 'ElevenLabs Scribe (redacted text comes back)',
            reviewed_text_and_facts: ['Ollama (qwen2.5:7b) at coach.example.com', 'Claude (claude-opus-5-5) at Anthropic']},
        } : {provider: 'ollama', model: 'qwen2.5:7b', seconds: 1.4, customer: 'Is there a trial?',
          suggested_reply: 'Trials last 14 days.', reply_replaced: false};
        assert.equal(options?.method, url.includes('/check') ? 'POST' : undefined);
        return {ok: true, json: async () => data};
      },
    });
    vm.runInContext(script, context);
    await context.preCallCheck();
    assert.match(element('check-transcription').textContent, /^Not ready\. Set ELEVENLABS_API_KEY/);
    assert.equal(element('flow-text').textContent,
      'Ollama (qwen2.5:7b) at coach.example.com, or if unavailable, Claude (claude-opus-5-5) at Anthropic');
    if (coachingReady) {
      assert.match(element('check-coaching').textContent, /^Ready\. Ollama \(qwen2\.5:7b\) answered in 1\.4 s\..*“Trials last 14 days\.”/);
    } else {
      assert.match(element('check-coaching').textContent, /^Not ready\. To enable coaching/);
      assert.equal(calls.some(url => url.includes('/coaching/check')), false);
    }
    assert.equal(element('precheck').disabled, false);
  });
}

test('a saved hosted backend is used for every request, with the Access login cookie', async () => {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {addEventListener() {}, querySelectorAll: () => []});
    return elements.get(id);
  };
  element('provider').value = 'scribe';
  const calls = [];
  const context = vm.createContext({
    document: {getElementById: element}, location: {origin: 'chrome-extension://demo'}, URL,
    window: {addEventListener() {}}, URLSearchParams, AbortSignal,
    chrome: {storage: {local: {get: async () => ({backendUrl: 'https://copilot.example.com'})}}},
    fetch: async (url, options) => {
      calls.push([url, options.credentials]);
      return {ok: false, status: 403, json: async () => ({})};
    },
  });
  vm.runInContext(script, context);
  await context.preCallCheck();
  assert.deepEqual(calls[0], ['https://copilot.example.com/api/v2/capture/readiness?provider=scribe&extension_origin=chrome-extension%3A%2F%2Fdemo', 'include']);
  // A 403 from Cloudflare Access points the rep at signing in, not at starting a local backend.
  assert.match(element('check-transcription').textContent, /Can't reach https:\/\/copilot\.example\.com\. .*sign in/);
  assert.equal(element('backend-signin').hidden, false);
  assert.equal(element('backend-signin').href, 'https://copilot.example.com/');
});
