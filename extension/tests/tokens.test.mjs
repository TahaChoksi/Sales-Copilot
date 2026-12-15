import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

// The extension can't load the web app's stylesheet, so capture.css carries a copy of its tokens. This keeps the
// copy honest: every token the web app defines must have the same value here, in light and in dark.
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
function tokens(css) {
  const block = (start, label) => {
    const at = css.indexOf(start);
    assert.ok(at >= 0, 'missing ' + label);
    const body = css.slice(at + start.length, css.indexOf('}', at));
    return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)].map(([, name, value]) => [name, value.trim()]));
  };
  return {light: block(':root{', 'light tokens'), dark: block('@media (prefers-color-scheme:dark){:root{', 'dark tokens')};
}

test('the extension uses the web app tokens unchanged, light and dark', () => {
  const web = tokens(read('../../backend/app/ui/style.css'));
  const extension = tokens(read('../capture.css'));
  for (const theme of ['light', 'dark']) {
    assert.ok(Object.keys(web[theme]).length > 20, 'parsed the web app ' + theme + ' tokens');
    for (const [name, value] of Object.entries(web[theme])) assert.equal(extension[theme][name], value, theme + ' ' + name);
  }
});
