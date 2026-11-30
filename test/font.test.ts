import { test } from 'node:test';
import assert from 'node:assert/strict';

/*
 * The one-time Torus check (#55). Every font list used to begin with Torus, so a player with it
 * installed saw it whatever they chose. The first time the page meets a config that has not been
 * checked, an installed Torus becomes the choice; after that the choice is the player's.
 */

// font.js marks <html> with the font as it loads, so it gets just enough of a page to do that.
(globalThis as { document?: unknown }).document = { documentElement: { dataset: {} } };
const { torusCheck, customFaceCss, CUSTOM_FAMILY } = await import('../web/js/font.js');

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

/*
 * Settings -> Appearance -> Font -> Custom: the file the app serves, loaded as one family. A
 * stylesheet is only ever written with the app's own address for it.
 */

test('a custom font file is declared at its address, every weight when it is variable', () => {
  const url = '/api/custom-font/0123456789abcdef.ttf';
  assert.equal(customFaceCss({ url }), `@font-face { font-family: "${CUSTOM_FAMILY}"; src: url("${url}"); font-display: block; }`);
  assert.match(customFaceCss({ url: '/api/custom-font/0123456789abcdef.woff2', variable: true }), /font-weight: 1 1000;/);
});

test('anything but the app address for a font file declares nothing', () => {
  for (const url of [
    'https://example.com/a.woff2',
    '/api/custom-font/0123456789abcdef.ttf"); } body { color: red',
    '/api/custom-font/0123456789abcdef.svg',
    '/api/custom-font/../config.json',
    42,
  ]) {
    assert.equal(customFaceCss({ url }), '');
  }
  assert.equal(customFaceCss(null), '');
});
