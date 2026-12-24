import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cssColour, hueOfRgb } from '../web/js/colour-code.js';

test('a colour gives the hue the profile colour is kept as, 1 to 360', () => {
  assert.equal(hueOfRgb(0x33, 0x66, 0xff), 225);
  assert.equal(hueOfRgb(255, 0, 0), 360);
  assert.equal(hueOfRgb(255, 0, 1), 360);
  assert.equal(hueOfRgb(0, 255, 0), 120);
  assert.equal(hueOfRgb(255, 0, 255), 300);
  assert.equal(hueOfRgb(128, 128, 128), null, 'a grey has no hue');
});

test('codes as other programs copy them are read too', () => {
  assert.equal(cssColour(' 3366ff '), '#3366ff');
  assert.equal(cssColour('36f'), '#36f');
  assert.equal(cssColour('51, 102, 255'), 'rgb(51, 102, 255)');
  assert.equal(cssColour('51 102 255'), 'rgb(51, 102, 255)');
  assert.equal(cssColour('#3366ff'), '#3366ff');
  assert.equal(cssColour('hsl(225 100% 60%)'), 'hsl(225 100% 60%)');
});
