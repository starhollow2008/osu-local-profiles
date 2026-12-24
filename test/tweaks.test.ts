import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TWEAKS, tweaksOn, tweaksWith } from '../web/js/tweaks.js';

/* Tangy's tweaks: what is on, what is kept, and that each has its checkbox and its rules. */

const web = path.join(import.meta.dirname, '..', 'web');
const read = (file: string) => fs.readFileSync(path.join(web, file), 'utf8');
const [first] = TWEAKS as [string];

test("osu!'s look has none on, and Tangy's all of them, with one added later too", () => {
  assert.deepEqual(tweaksOn(null), []);
  assert.deepEqual(tweaksOn({ look: 'osu', changed: [] }), []);
  assert.deepEqual(tweaksOn({ look: 'tangy', changed: [] }), TWEAKS);
  assert.deepEqual(tweaksOn({ look: 'osu', changed: [first] }), [first]);
  assert.deepEqual(tweaksOn({ look: 'tangy', changed: [first] }), TWEAKS.filter((id) => id !== first));
  assert.deepEqual(tweaksOn({ look: 'osu', changed: ['goneSince'] }), []);
});

test('ticking them all by hand is the whole look, and one unticked stays in it', () => {
  assert.deepEqual(tweaksWith({ look: 'osu', changed: [first] }, TWEAKS), { look: 'tangy', changed: [] });
  assert.deepEqual(tweaksWith({ look: 'tangy', changed: [] }, []), { look: 'osu', changed: [] });
  const without = TWEAKS.filter((id) => id !== first);
  assert.deepEqual(tweaksWith({ look: 'tangy', changed: [] }, without), { look: 'tangy', changed: [first] });
  assert.deepEqual(tweaksOn(tweaksWith({ look: 'tangy', changed: [] }, without)), without);
  assert.deepEqual(tweaksWith(null, [first]), { look: 'osu', changed: [first] });
});

test('every tweak has a checkbox and rules, and the sheet has no others', () => {
  const boxes = [...read('index.html').matchAll(/data-tweak="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(boxes, TWEAKS);
  const styled = new Set([...read('css/tweaks.css').matchAll(/data-tweaks~="(\w+)"/g)].map((m) => m[1]));
  assert.deepEqual([...styled].sort(), [...TWEAKS].sort());
});

test('custom CSS is loaded after the tweaks, which add no weight to a selector', () => {
  const html = read('index.html');
  assert.ok(html.indexOf('/css/tweaks.css') > html.indexOf('/css/profile.css'));
  assert.ok(html.indexOf('/css/tweaks.css') < html.indexOf('href="/custom.css"'));
  assert.ok(!/(?<!:where\()\[data-tweaks/.test(read('css/tweaks.css')));
});
