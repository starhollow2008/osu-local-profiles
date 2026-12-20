import { test } from 'node:test';
import assert from 'node:assert/strict';
import './english.ts';
import { showMore } from '../web/js/sections.js';

test('Recent Plays hides show more when five rows represent all twenty attempts', () => {
  assert.equal(showMore('recent', 5, 5, 20, false, 20), '');
});

test('Recent Plays keeps show more when five rows represent only five of twenty attempts', () => {
  assert.match(showMore('recent', 5, 5, 20, false, 5), /data-show-more="recent"/);
});

test('Recent Plays keeps show more on a short collapsed page while attempts remain', () => {
  assert.match(showMore('recent', 4, 5, 20, false, 8), /data-show-more="recent"/);
});

test('Recent Plays stays expandable past the old 200-attempt source cap', () => {
  assert.match(showMore('recent', 1, 25, 300, false, 200), /data-show-more="recent"/);
  assert.equal(showMore('recent', 1, 50, 300, false, 300), '');
});

test('Recent Plays source window covers the full supported page size', () => {
  assert.match(showMore('recent', 1, 251, 2_001, false, 1_600), /data-show-more="recent"/);
  assert.equal(showMore('recent', 1, 251, 2_001, false, 2_001), '');
});

test('other sections default represented attempts to returned rows', () => {
  assert.equal(showMore('top', 5, 5, 5), '');
  assert.match(showMore('top', 5, 5, 20), /data-show-more="top"/);
});
