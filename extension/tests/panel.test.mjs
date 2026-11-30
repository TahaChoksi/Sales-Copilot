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
