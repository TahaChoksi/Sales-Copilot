import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

test('Meet panel preserves edits during polling and coaches only the confirmed turn', async () => {
  const elements = new Map();
  function el(id) {
    if (!elements.has(id)) elements.set(id, {
      children: [], replaceChildren(...items) {this.children = items;}, append(item) {this.children.push(item);},
    });
    return elements.get(id);
  }
  const input = {source_id: 'mic', segment_id: '1', is_final: true, text: 'Try it', speaker: null,
    start_ms: 59800, end_ms: 61400};
  let turn, poll;
  const context = vm.createContext({
    URLSearchParams, AbortSignal, location: {search: '?session=demo'},
    document: {getElementById: el, querySelectorAll: () => [],
      createElement: () => ({children: [], append(...items) {this.children.push(...items);}})},
    window: {setInterval(fn) {poll = fn;}},
    fetch: async (url, options) => {
      let result;
      if (url.endsWith('/transcripts')) result = {segments: [
        {segment: {...input, segment_id: 'automatic'}, turn: {speaker: 'salesperson', text: 'Hello'}, reviewed_text: null},
        {segment: input, turn, reviewed_text: turn?.text ?? null},
      ]};
      else if (url.endsWith('/transcripts/review')) {
        const data = JSON.parse(options.body);
        assert.equal(data.text, 'Can I try it?');
        turn = {turn_id: 'customer-turn', text: data.text, speaker: data.speaker};
        result = {turn};
      } else if (url.endsWith('/analysis')) {
        assert.equal(JSON.parse(options.body).turn_id, turn.turn_id);
        result = {advice: {suggested_reply: 'What would you like to try?', findings: [{quote: turn.text}]}};
      } else result = {status: 'active', turns: turn ? [turn] : []};
      return {ok: true, json: async () => result};
    },
  });
  const script = readFileSync(new URL('../build/panel.js', import.meta.url), 'utf8');
  vm.runInContext(script.replace(/^export \{\};?$/m, ''), context);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  assert.equal(el('edit').value, 'Try it');
  assert.match(el('panel-transcript').children[1].children[0].textContent, /Processed automatically/);
  assert.equal(el('panel-transcript').children[0].children[1].textContent, 'Try it');
  el('edit').value = 'Can I try it?';
  el('speaker').value = 'customer';
  poll();
  await settle();
  assert.equal(el('edit').value, 'Can I try it?');
  el('review-form').onsubmit({preventDefault() {}});
  await settle();
  assert.equal(el('review').hidden, true);
  assert.match(el('panel-transcript').children[0].children[0].textContent, /Confirmed · Source time 0:59\.8–1:01\.4/);
  assert.equal(el('panel-transcript').children[0].children[1].textContent, 'Can I try it?');
  assert.equal(el('reply').textContent, 'What would you like to try?');
  assert.equal(el('quotes').children[0].textContent, 'Can I try it?');
});

function panelPage(backend) {
  const elements = new Map();
  function el(id) {
    if (!elements.has(id)) elements.set(id, {
      children: [], replaceChildren(...items) {this.children = items;}, append(...items) {this.children.push(...items);},
    });
    return elements.get(id);
  }
  let poll;
  const context = vm.createContext({
    URLSearchParams, AbortSignal, location: {search: '?session=demo'},
    document: {getElementById: el, querySelectorAll: () => [],
      createElement: () => ({children: [], append(...items) {this.children.push(...items);}})},
    window: {setInterval(fn) {poll = fn;}},
    fetch: async (url, options) => ({ok: true, json: async () => backend(url, options?.body ? JSON.parse(options.body) : undefined)}),
  });
  const script = readFileSync(new URL('../build/panel.js', import.meta.url), 'utf8');
  vm.runInContext(script.replace(/^export \{\};?$/m, ''), context);
  return {el, poll: () => poll()};
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const result = (turn, reply) => ({turn_id: turn.turn_id, advice: {suggested_reply: reply, findings: [{quote: turn.text}]}});

test('a slow coaching reply never blocks review and stays with the turn that asked for it', async () => {
  const segments = [
    {source_id: 'tab', segment_id: '1', is_final: true, text: 'Is there a trial?', speaker: null, start_ms: 0, end_ms: 900},
    {source_id: 'tab', segment_id: '2', is_final: true, text: 'Do exports work?', speaker: null, start_ms: 2000, end_ms: 2900},
  ];
  const turns = new Map(), stored = {};
  let releaseFirst;
  const page = panelPage((url, body) => {
    if (url.endsWith('/transcripts')) return {segments: segments.map(segment => ({segment, turn: turns.get(segment.segment_id) ?? null,
      reviewed_text: turns.get(segment.segment_id)?.text ?? null}))};
    if (url.endsWith('/transcripts/review')) {
      const turn = {turn_id: 'turn-' + body.segment_id, text: body.text, speaker: body.speaker};
      turns.set(body.segment_id, turn);
      return {turn};
    }
    if (url.endsWith('/analysis')) {
      const turn = [...turns.values()].find(t => t.turn_id === body.turn_id);
      const done = () => (stored[turn.turn_id] = result(turn, 'Reply to ' + turn.text));
      return turn.turn_id === 'turn-1' ? new Promise(resolve => { releaseFirst = () => resolve(done()); }) : done();
    }
    return {status: 'active', turns: [...turns.values()], coaching_by_turn: {...stored}};
  });
  const {el} = page;
  await settle();
  el('speaker').value = 'customer';
  el('review-form').onsubmit({preventDefault() {}});
  await settle();
  // The first reply is still generating, and the second turn is already up for review.
  assert.equal(el('reply').textContent, 'Getting coaching…');
  assert.equal(el('review').hidden, false);
  assert.equal(el('edit').value, 'Do exports work?');
  el('speaker').value = 'customer';
  el('review-form').onsubmit({preventDefault() {}});
  await settle();
  assert.equal(el('customer').textContent, 'Do exports work?');
  assert.equal(el('reply').textContent, 'Reply to Do exports work?');
  releaseFirst();
  await settle();
  page.poll();
  await settle();
  assert.equal(el('reply').textContent, 'Reply to Do exports work?');
  const earlier = el('panel-transcript').children.find(item => item.children[2]?.textContent === 'Show coaching');
  assert.equal(earlier.children[1].textContent, 'Is there a trial?');
  earlier.children[2].onclick();
  assert.equal(el('coaching-for').textContent, 'Earlier customer turn');
  assert.equal(el('reply').textContent, 'Reply to Is there a trial?');
  el('to-latest').onclick();
  assert.equal(el('reply').textContent, 'Reply to Do exports work?');
});

test('reopening the panel restores coaching without asking again, until its context changes', async () => {
  const turn = {turn_id: 'turn-1', text: 'Is there a trial?', speaker: 'customer'};
  let stored = {[turn.turn_id]: {...result(turn, 'Trials last 14 days.'),
    reply_check: {status: 'ok'}}};
  const page = panelPage(url => {
    assert.ok(!url.endsWith('/analysis'), 'restoring must not call the model');
    if (url.endsWith('/transcripts')) return {segments: []};
    return {status: 'active', turns: [turn], coaching_by_turn: stored};
  });
  await settle();
  assert.equal(page.el('reply').textContent, 'Trials last 14 days.');
  assert.equal(page.el('analyze').hidden, true);
  stored = {};   // an earlier review changed this turn's context
  page.poll();
  await settle();
  assert.equal(page.el('reply').textContent, '');
  assert.equal(page.el('analyze').hidden, false);
});

test('the panel uses the backend the capture page passed, sending the Access login cookie', async () => {
  for (const [backend, expected] of [['https://copilot.example.com', 'https://copilot.example.com'],
    ['javascript:alert(1)', 'http://127.0.0.1:8000'], [null, 'http://127.0.0.1:8000']]) {
    const calls = [];
    const elements = new Map();
    const el = id => elements.get(id) ?? elements.set(id, {children: [], replaceChildren() {}, append() {}}).get(id);
    const context = vm.createContext({
      URLSearchParams, AbortSignal, URL,
      location: {search: '?session=demo' + (backend ? '&backend=' + encodeURIComponent(backend) : '')},
      document: {getElementById: el, querySelectorAll: () => [], createElement: () => ({append() {}})},
      window: {setInterval() {}},
      fetch: async (url, options) => {
        calls.push([url, options.credentials]);
        return {ok: true, json: async () => url.endsWith('/transcripts') ? {segments: []} : {status: 'active', turns: []}};
      },
    });
    vm.runInContext(readFileSync(new URL('../build/panel.js', import.meta.url), 'utf8').replace(/^export \{\};?$/m, ''), context);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(calls.length > 0 && calls.every(([url, credentials]) => url.startsWith(expected + '/') && credentials === 'include'));
    assert.equal(el('full').href, expected + '/coach?session=demo');
  }
});
