import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, localDateTimeInput } from '../web/js/format.js';

test('HTML text is escaped before it is inserted as markup', () => {
  assert.equal(escapeHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
});

test('datetime-local values use local time and discard seconds', () => {
  const ms = new Date(2026, 11, 14, 3, 52, 47, 123).getTime();
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  assert.equal(
    localDateTimeInput(ms),
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`,
  );
});
