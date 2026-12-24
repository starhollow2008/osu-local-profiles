import { test } from 'node:test';
import assert from 'node:assert/strict';

/* The beatmap search's list: grouped by beatmapset, and each row still picked by its place in the results. */

(globalThis as { document?: unknown }).document = { documentElement: { dataset: {} }, querySelectorAll: () => [], addEventListener() {}, getElementById: () => null };
const { foundRows, nearEnd } = await import('../web/js/beatmap-pick.js');

const map = (md5: string, beatmapsetId: number | null, version: string) => ({
  md5,
  mode: 0,
  beatmapsetId,
  title: `Artist - Song [${version}]`,
  setTitle: 'Artist - Song',
  version,
  creator: 'Mapper',
});
const indexes = (html: string) => [...html.matchAll(/data-found="(\d+)"/g)].map((m) => Number(m[1])).sort((a, b) => a - b);

test('a set is one header over its difficulties, and every beatmap is still there once', () => {
  const html = foundRows([map('a', 5, 'Easy'), map('b', 6, 'Alone'), map('c', 5, 'Hard')]);
  assert.equal(html.match(/data-set-toggle=/g)?.length, 1);
  assert.deepEqual(indexes(html), [0, 1, 2]);
});

test('a difficulty with brackets in its name keeps all of it', () => {
  const html = foundRows([map('a', 5, "[4K] Bob's [Hard]"), map('b', 5, 'Easy')]);
  assert.ok(html.includes('>[4K] Bob&#39;s [Hard]<'), html);
});

test('beatmaps never uploaded are not made into one set', () => {
  const html = foundRows([map('a', -1, 'One'), map('b', -1, 'Two'), map('c', null, 'Three'), map('d', 0, 'Four')]);
  assert.ok(!html.includes('data-set-toggle'));
  assert.deepEqual(indexes(html), [0, 1, 2, 3]);
});

test('an opened set stays open when the list is drawn again', () => {
  const found = [map('a', 5, 'Easy'), map('b', 5, 'Hard')];
  assert.match(foundRows(found), /aria-expanded="false"[\s\S]*difficulties" hidden/);
  assert.match(foundRows(found, new Set(['5'])), /aria-expanded="true"[\s\S]*difficulties">/);
});

test('the next page is due at the end of the list, and always while it is too short to scroll', () => {
  assert.equal(nearEnd({ clientHeight: 300, scrollTop: 0, scrollHeight: 300 }), true);
  assert.equal(nearEnd({ clientHeight: 300, scrollTop: 0, scrollHeight: 900 }), false);
  assert.equal(nearEnd({ clientHeight: 300, scrollTop: 560, scrollHeight: 900 }), true);
  assert.equal(nearEnd({ clientHeight: 0, scrollTop: 0, scrollHeight: 0 }), false);
});
