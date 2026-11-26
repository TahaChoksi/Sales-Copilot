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
    const ready = context.connectSource({getTracks: () => [track]}, null, 'Synthetic');
    const socket = sockets.at(-1);
    socket.onmessage({data: JSON.stringify({type: 'audio_ready'})});
    await ready;
    return {socket, track};
  }
  return {start, stop: () => context.stopCapture(), status: () => element('status').textContent};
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
  const done = page.stop();
  await new Promise(resolve => setImmediate(resolve));
  first.socket.onmessage({data: '{"type":"audio_stopped"}'});
  await done;
  const second = await page.start();
  first.socket.onclose();
  assert.equal(second.track.stopped, false);
  assert.deepEqual(second.socket.sent, []);
});
