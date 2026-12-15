import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const main = fs.readFileSync(path.join(root, 'web/js/main.js'), 'utf8');

test('inactive profile rows expose their keyboard action as a button', () => {
  const row = main.match(/return `<div class="profile-row\$\{p\.active[\s\S]*?`;/)?.[0];
  assert.ok(row, 'profile row template exists');
  assert.match(row, /<button type="button" class="profile-row__name" data-act="switch"[^>]*aria-label=/);
  assert.doesNotMatch(row, /tabindex="0"/);
  assert.match(main, /button\?\.dataset\.act === 'switch' && !profile\.active/);
});
