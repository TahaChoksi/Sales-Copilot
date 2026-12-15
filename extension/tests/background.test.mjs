import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

const script = readFileSync(new URL('../build/background.js', import.meta.url), 'utf8');

// The service worker with a fake Chrome: the extension's toolbar click and the open capture pages.
function worker(openPages = []) {
  let onClicked;
  const created = [];
  const focused = [];
  const queries = [];
  const chrome = {
    action: {onClicked: {addListener(callback) { onClicked = callback; }}},
    runtime: {getURL: path => 'chrome-extension://demo/' + path},
    tabs: {
      query: async options => { queries.push(JSON.stringify(options)); return openPages; },
      create: async options => { created.push(options.url); },
      update: async (id, options) => { focused.push([id, options.active]); },
    },
  };
  vm.runInContext(script, vm.createContext({chrome, URL, encodeURIComponent}));
  return {click: tab => onClicked(tab), created, focused, queries};
}

test('clicking the toolbar on a Meet call opens a capture page for that tab and meeting', async () => {
  const page = worker();
  await page.click({id: 7, url: 'https://meet.google.com/abc-defg-hij?authuser=0'});
  assert.deepEqual(page.created, ['chrome-extension://demo/capture.html?tab=7&meeting=%2Fabc-defg-hij']);
  assert.deepEqual(page.queries, [JSON.stringify({url: 'chrome-extension://demo/capture.html*'})]);
});

test('clicking again brings back the capture page already open for that meeting', async () => {
  const page = worker([
    {id: 30, url: 'chrome-extension://demo/capture.html?tab=8&meeting=%2Fabc-defg-hij'},
    {id: 31, url: 'chrome-extension://demo/capture.html?tab=7&meeting=%2Fabc-defg-hij'},
  ]);
  await page.click({id: 7, url: 'https://meet.google.com/abc-defg-hij'});
  assert.deepEqual(page.focused, [[31, true]]);
  assert.deepEqual(page.created, []);
});

test('a capture page for another meeting in the same tab is not reused', async () => {
  const page = worker([{id: 31, url: 'chrome-extension://demo/capture.html?tab=7&meeting=%2Fold-call'}]);
  await page.click({id: 7, url: 'https://meet.google.com/new-call'});
  assert.deepEqual(page.focused, []);
  assert.deepEqual(page.created, ['chrome-extension://demo/capture.html?tab=7&meeting=%2Fnew-call']);
});

for (const tab of [{id: 7, url: 'https://example.com/'}, {id: 7, url: 'http://meet.google.com/abc'}, {id: 7},
  {url: 'https://meet.google.com/abc'}]) {
  test(`clicking the toolbar outside a Meet tab does nothing (${tab.url ?? 'no url'}, ${tab.id ?? 'no id'})`, async () => {
    const page = worker();
    await page.click(tab);
    assert.deepEqual(page.created, []);
    assert.deepEqual(page.queries, []);
  });
}
