import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';
import {fakeDocument} from './fake-dom.mjs';

test('Meet panel preserves edits during polling and coaches only the confirmed turn', async () => {
  const {el, document} = fakeDocument();
  const input = {source_id: 'mic', segment_id: '1', is_final: true, text: 'Try it', speaker: null,
    start_ms: 59800, end_ms: 61400};
  let turn, poll;
  const context = vm.createContext({
    URLSearchParams, AbortSignal, location: {search: '?session=demo'}, document,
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
  // The line being checked sits in the dock, not twice in the call so far.
  assert.equal(el('panel-transcript').children.length, 1);
  assert.equal(el('panel-transcript').children[0].children[0].textContent, 'You · 0:59 · Auto');
  el('edit').value = 'Can I try it?';
  el('speaker').value = 'customer';
  poll();
  await settle();
  assert.equal(el('edit').value, 'Can I try it?');
  el('review-form').onsubmit({preventDefault() {}});
  await settle();
  assert.equal(el('review').hidden, true);
  // Confirmed, the line moves up beside its coaching and isn't listed twice.
  assert.equal(el('panel-transcript').children.some(item => item.children[1]?.textContent === 'Can I try it?'), false);
  assert.equal(el('reply').textContent, 'What would you like to try?');
  // The quote is highlighted where it was said, numbered to match its note.
  const mark = el('customer').children.find(child => typeof child !== 'string');
  assert.equal(mark.textContent, 'Can I try it?');
  assert.equal(mark.dataset.n, '1');
  assert.equal(el('quotes').children[0].children[0].textContent, '1');
});

function panelPage(backend) {
  const {el, document} = fakeDocument();
  let poll;
  const context = vm.createContext({
    URLSearchParams, AbortSignal, location: {search: '?session=demo'}, document,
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
  assert.equal(el('coaching-for').textContent, 'Earlier turn');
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
  assert.equal(page.el('reply').textContent, 'Not coached yet.');
  assert.equal(page.el('analyze').hidden, false);
});

test('the panel uses the backend the capture page passed, sending the Access login cookie', async () => {
  for (const [backend, expected] of [['https://copilot.example.com', 'https://copilot.example.com'],
    ['javascript:alert(1)', 'http://127.0.0.1:8000'], [null, 'http://127.0.0.1:8000']]) {
    const calls = [];
    const {el, document} = fakeDocument();
    const context = vm.createContext({
      URLSearchParams, AbortSignal, URL, document,
      location: {search: '?session=demo' + (backend ? '&backend=' + encodeURIComponent(backend) : '')},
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

test('after the session ends, lines nobody reviewed stop asking for review', async () => {
  const segment = {source_id: 'tab', segment_id: '1', is_final: true, text: 'Send me the deck?', speaker: null,
    start_ms: 37000, end_ms: 41000};
  const page = panelPage(url => url.endsWith('/transcripts') ? {segments: [{segment, turn: null, reviewed_text: null}]}
    : {status: 'ended', turns: [], coaching_by_turn: {}});
  await settle();
  assert.equal(page.el('panel-status').textContent, 'Session ended');
  assert.equal(page.el('review').hidden, true);
  const [line] = page.el('panel-transcript').children;
  assert.equal(line.children[0].textContent, 'Unknown speaker · 0:37 · Not confirmed');
  assert.doesNotMatch(line.className, /is-waiting/);
});

test('a panel opened without a session says so and links nowhere', async () => {
  const {el, document} = fakeDocument();
  const context = vm.createContext({URLSearchParams, AbortSignal, URL, document, location: {search: ''},
    window: {setInterval() { throw Error('a panel without a session must not poll'); }},
    fetch: async () => { throw Error('a panel without a session must not call the backend'); }});
  vm.runInContext(readFileSync(new URL('../build/panel.js', import.meta.url), 'utf8').replace(/^export \{\};?$/m, ''), context);
  await settle();
  assert.equal(el('panel-status').textContent, 'No session');
  assert.equal(el('full').hidden, true);
});

test('newer words waiting in the dock mark the reply out of date, and one tap confirms them', async () => {
  const coached = {turn_id: 'turn-1', text: 'Is there a trial?', speaker: 'customer'};
  const waiting = {source_id: 'tab', segment_id: '2', is_final: true, text: 'Can you send pricing?', speaker: null,
    start_ms: 37000, end_ms: 39000};
  const reviews = [];
  let confirmed = null;
  const page = panelPage((url, body) => {
    if (url.endsWith('/transcripts')) return {segments: [
      {segment: {source_id: 'tab', segment_id: '1', is_final: true, text: coached.text, speaker: 'customer', start_ms: 24000, end_ms: 25000},
        turn: coached, reviewed_text: coached.text},
      {segment: waiting, turn: confirmed, reviewed_text: confirmed?.text ?? null}]};
    if (url.endsWith('/transcripts/review')) {
      reviews.push(body);
      confirmed = {turn_id: 'turn-2', text: body.text, speaker: body.speaker};
      return {turn: confirmed};
    }
    if (url.endsWith('/analysis')) return result(confirmed, 'I can send it today.');
    return {status: 'active', turns: [coached, ...confirmed ? [confirmed] : []],
      coaching_by_turn: {'turn-1': result(coached, 'Trials last 14 days.')}};
  });
  await settle();
  assert.equal(page.el('say-label').textContent, 'Say next');
  assert.equal(page.el('stale').hidden, false);
  assert.equal(page.el('stale').textContent, 'They said more at 0:37. Confirm it below to update.');
  assert.match(page.el('prompter').className, /is-stale/);
  assert.equal(page.el('edit-view').textContent, 'Can you send pricing?');
  page.el('as-customer').onclick();
  await settle(); await settle();
  assert.deepEqual(reviews, [{source_id: 'tab', segment_id: '2', speaker: 'customer', text: 'Can you send pricing?'}]);
  assert.equal(page.el('stale').hidden, true);
  assert.equal(page.el('reply').textContent, 'I can send it today.');
});

test('the latest customer line is coached on its own, and the ended call gets a recap by kind', async () => {
  const turn = {turn_id: 'turn-1', text: 'We need it live before the March board meeting.', speaker: 'customer'};
  let status = 'active', asked = 0;
  const coaching = {turn_id: 'turn-1', advice: {suggested_reply: 'Which teams go first?',
    findings: [{kind: 'goal', quote: 'live before the March board meeting', observation: 'A deadline.'}]}};
  const page = panelPage(url => {
    if (url.endsWith('/transcripts')) return {segments: [{segment: {source_id: 'tab', segment_id: '1', is_final: true,
      text: turn.text, speaker: null, start_ms: 65000, end_ms: 68000}, turn, reviewed_text: null}]};
    if (url.endsWith('/analysis')) { asked += 1; return coaching; }
    return {status, turns: [turn], coaching_by_turn: asked ? {'turn-1': coaching} : {}};
  });
  await settle(); await settle();
  assert.equal(asked, 1);
  assert.equal(page.el('reply').textContent, 'Which teams go first?');
  assert.equal(page.el('recap').hidden, true);
  status = 'ended';
  page.poll();
  await settle();
  assert.equal(asked, 1);
  assert.equal(page.el('say-label').textContent, 'Suggested reply');
  assert.equal(page.el('recap').hidden, false);
  const goal = page.el('recap-groups').children[0];
  assert.equal(goal.dataset.kind, 'goal');
  assert.equal(goal.textContent, 'Goal' + 'live before the March board meeting' + '1:05');
});

for (const [audio, segmentId, expected] of [['scribe', null, /ElevenLabs/], ['local', null, /on this computer/],
  ['local', 'scribe-1', /ElevenLabs/]]) {
  test(`the live panel says everyone agreed and where the audio goes (${audio}, ${segmentId ?? 'no lines'})`, async () => {
    const {el, document} = fakeDocument();
    const segments = segmentId ? [{segment: {source_id: 'tab', segment_id: segmentId, is_final: true, text: 'Hi', speaker: null,
      start_ms: 0, end_ms: 900}, turn: null, reviewed_text: null}] : [];
    const context = vm.createContext({URLSearchParams, AbortSignal, URL, document, location: {search: '?session=demo&audio=' + audio},
      window: {setInterval() {}},
      fetch: async url => ({ok: true, json: async () => url.endsWith('/transcripts') ? {segments} : {status: 'active', turns: []}})});
    vm.runInContext(readFileSync(new URL('../build/panel.js', import.meta.url), 'utf8').replace(/^export \{\};?$/m, ''), context);
    await settle();
    assert.equal(el('privacy').hidden, false);
    assert.match(el('privacy').textContent, /^Everyone agreed to this recording\./);
    assert.match(el('privacy').textContent, expected);
  });
}

for (const [name, response, allowed, expected] of [
  ['an expired Access login', {ok: false, status: 401, json: async () => ({})}, true,
    /^Your Cloudflare Access sign-in for copilot\.example\.com is missing or has expired\. Open https:\/\/copilot\.example\.com\/ in a Chrome tab, sign in, then reopen this panel\.$/],
  ['a redirect to the Access login page', {type: 'opaqueredirect', ok: false, status: 0}, true, /Access sign-in .* has expired/],
  ['a missing host permission', null, false, /^Chrome hasn't allowed this extension to reach copilot\.example\.com\. On the capture page, open Change address/],
]) {
  test(`a hosted panel says what to do about ${name}`, async () => {
    const {el, document} = fakeDocument();
    const calls = [];
    const context = vm.createContext({
      URLSearchParams, AbortSignal, URL, document, window: {setInterval() {}},
      location: {search: '?session=demo&backend=' + encodeURIComponent('https://copilot.example.com')},
      chrome: {permissions: {contains: async ({origins}) => allowed && origins.join() === 'https://copilot.example.com/*'}},
      fetch: async (url, options) => { calls.push(options.redirect); return response; },
    });
    vm.runInContext(readFileSync(new URL('../build/panel.js', import.meta.url), 'utf8').replace(/^export \{\};?$/m, ''), context);
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    assert.match(el('panel-error').textContent, expected);
    assert.equal(el('panel-error').hidden, false);
    // Access redirects are not followed, so they show; without the permission nothing is requested.
    assert.deepEqual(calls, allowed ? ['manual', 'manual'] : []);
  });
}
