import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { serializeMedalTable } from '../scripts/medal-table-json.mjs';

test('medal table output is compact JSON with unchanged data semantics', () => {
  const table = {
    builtAt: '2026-12-14',
    source: 'osu.ppy.sh profile page achievements payload',
    rank: [{ slug: 'rank-top', threshold: 50_000, name: 'Top', icon: 'https://example.test/top.png' }],
    modes: { 0: { combo: [{ slug: 'osu-combo-500', threshold: 500 }] }, 1: {} },
    intro: [{ slug: 'all-intro-hidden', rule: { mod: 'HD' } }],
    modTypes: { 0: { conversion: [], fun: ['WU'], ignoredAlone: ['CL'], reduction: ['EZ'] } },
  };

  const output = serializeMedalTable(table);
  assert.equal(output, `${JSON.stringify(table)}\n`);
  assert.equal(output.trimEnd().includes('\n'), false);
  assert.deepEqual(JSON.parse(output), table);
  const generator = fs.readFileSync(new URL('../scripts/build-medal-table.mjs', import.meta.url), 'utf8');
  assert.match(generator, /import \{ serializeMedalTable \} from '\.\/medal-table-json\.mjs'/);
  assert.match(generator, /writeFileSync\(out, serializeMedalTable\(table\)\)/);
});
