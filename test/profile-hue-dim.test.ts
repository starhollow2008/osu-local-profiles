import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const main = fs.readFileSync(path.join(root, 'web/js/main.js'), 'utf8');
const start = main.indexOf('function profileRowHoverGray(hue) {');
const closing = main.indexOf('\n}', start);
const end = closing < 0 ? -1 : closing + 2;
assert.ok(start >= 0 && end > start, 'profile row dim function exists');
const code = main.slice(start, end);

function dimForHue(hue: number) {
  const properties = new Map<string, string>();
  const context = {
    document: {
      documentElement: {
        style: { setProperty: (name: string, value: string) => properties.set(name, value) },
      },
    },
  };
  vm.runInNewContext(`${code}\nprofileRowHoverGray(${hue});`, context);
  return {
    hover: properties.get('--profile-row-hover-gray')!,
    active: properties.get('--profile-row-active-gray')!,
  };
}

test('profile hue changes the dim gray without adding hue tint', () => {
  const blue = dimForHue(240);
  const green = dimForHue(120);
  assert.notEqual(blue.hover, green.hover);
  assert.match(blue.hover, /^hsl\(0deg 0% \d+\.\d{2}%\)$/);
  assert.match(green.hover, /^hsl\(0deg 0% \d+\.\d{2}%\)$/);
  assert.ok(Number.parseFloat(blue.hover.match(/\d+\.\d{2}%/)![0]) < Number.parseFloat(green.hover.match(/\d+\.\d{2}%/)![0]));
  assert.ok(Number.parseFloat(blue.hover.match(/\d+\.\d{2}%/)![0]) >= 10);
  assert.ok(Number.parseFloat(green.hover.match(/\d+\.\d{2}%/)![0]) <= 24);
});

test('pressed row dim is darker than hover and follows the same hue', () => {
  for (const hue of [0, 60, 120, 180, 240, 300, 360]) {
    const { hover, active } = dimForHue(hue);
    assert.ok(Number.parseFloat(active.match(/\d+\.\d{2}%/)![0]) < Number.parseFloat(hover.match(/\d+\.\d{2}%/)![0]));
    assert.match(active, /^hsl\(0deg 0% \d+\.\d{2}%\)$/);
  }
});
