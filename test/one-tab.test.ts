import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerTo } from '../web/js/one-tab.js';

const tab = { openedAt: 1_000, hidden: true, lastSeen: 50_100, path: '/', historyLength: 1, busy: false };

test('the tab covered as the new one opened is the one in front', () => {
  assert.equal(answerTo(50_000, tab)?.front, true);
  assert.equal(answerTo(50_000, { ...tab, lastSeen: 20_000 })?.front, false, 'covered long before');
  assert.equal(answerTo(50_000, { ...tab, lastSeen: null })?.front, false, 'never seen');
  assert.equal(answerTo(50_000, { ...tab, hidden: false })?.front, false, 'showing in another window');
});

test('only a profile tab that can close and has nothing open is offered to be closed', () => {
  assert.equal(answerTo(50_000, tab)?.closable, true);
  assert.equal(answerTo(50_000, { ...tab, path: '/scores/5' })?.closable, false);
  assert.equal(answerTo(50_000, { ...tab, historyLength: 2 })?.closable, false);
  assert.equal(answerTo(50_000, { ...tab, busy: true })?.closable, false);
});

test('of two tabs opened together only the older answers, so they never both close', () => {
  assert.equal(answerTo(900, tab), null);
  assert.equal(answerTo(1_000, tab), null);
});
