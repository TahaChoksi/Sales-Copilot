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
