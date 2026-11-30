import { test } from 'node:test';
import assert from 'node:assert/strict';

/*
 * The one-time Torus check (#55). Every font list used to begin with Torus, so a player with it
 * installed saw it whatever they chose. The first time the page meets a config that has not been
 * checked, an installed Torus becomes the choice; after that the choice is the player's.
 */

// font.js marks <html> with the font as it loads, so it gets just enough of a page to do that.
(globalThis as { document?: unknown }).document = { documentElement: { dataset: {} } };
const { torusCheck } = await import('../web/js/font.js');

const installed = () => true;
const missing = () => false;

test('an installed Torus becomes the font, whichever font was chosen before', () => {
  for (const font of ['nunito', 'system']) {
    assert.deepEqual(torusCheck({ font, fontTorusChecked: false }, installed), { fontTorusChecked: true, font: 'torus' });
  }
});

test('without Torus the font stays, and the check is still recorded', () => {
  assert.deepEqual(torusCheck({ font: 'nunito', fontTorusChecked: false }, missing), { fontTorusChecked: true });
  assert.deepEqual(torusCheck({ font: 'torus', fontTorusChecked: false }, installed), { fontTorusChecked: true });
});

test('a config already checked is left alone, so Nunito can be chosen with Torus installed', () => {
  let asked = false;
  const spy = () => ((asked = true), true);
  assert.equal(torusCheck({ font: 'nunito', fontTorusChecked: true }, spy), null);
  assert.equal(asked, false);
});

test('no config, or one from an app that does not know the check, does nothing', () => {
  assert.equal(torusCheck(null, installed), null);
  assert.equal(torusCheck({ font: 'nunito' }, installed), null);
});
