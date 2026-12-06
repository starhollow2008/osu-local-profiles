import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { canBuildApp, devApp } from '../scripts/dev-app.mjs';

/*
 * The app builds its own rank curves from data.ppy.sh's dumps (docs/rank-self-update.md) with a
 * port of scripts/build-rank-table.mjs, which the maintenance job still uses. Both must build the
 * same curve from the same tables. Checked on December 2026's real dump when the port was made;
 * here on made-up tables shaped like it, so a change to either side that parts them fails.
 */

/** A seeded generator, so the tables are the same every run. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** A stats table as mysqldump writes it: the columns, then the rows in a few INSERTs. */
function statsSql(table: string, rows: [number, number, number][]): string {
  const create = [
    `CREATE TABLE \`${table}\` (`,
    '  `user_id` int unsigned NOT NULL,',
    '  `username` varchar(32) NOT NULL,',
    '  `rank_score` float unsigned NOT NULL,',
    '  `rank_score_index` int unsigned NOT NULL,',
    '  PRIMARY KEY (`user_id`)',
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb3;',
  ].join('\n');
  const inserts: string[] = [];
  for (let i = 0; i < rows.length; i += 500) {
    const values = rows
      .slice(i, i + 500)
      // Names with a quote, a comma and a bracket, as real ones have.
      .map(([id, pp, rank]) => `(${id},'pl\\'ayer, (${id})',${pp},${rank})`)
      .join(',');
    inserts.push(`INSERT INTO \`${table}\` VALUES ${values};`);
  }
  return `${create}\n\n${inserts.join('\n')}\n`;
}

/** A ladder of `count` players from `best` rank down, pp falling as rank does, some inactive. */
function ladder(next: () => number, count: number, best: number, spread: number): [number, number, number][] {
  const rows: [number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    const rank = best + Math.floor(i * spread + next() * spread);
    const pp = Math.round(20000 / Math.pow(rank, 0.35) * 1000 + next() * 3) / 1000;
    // Every fortieth is inactive: no rank, and left out of the curve.
    rows.push([i + 1, pp, i % 40 === 39 ? 0 : rank]);
  }
  return rows;
}

test('the app and scripts/build-rank-table.mjs build the same curve from the same tables', { skip: !canBuildApp() && 'needs the .NET SDK', timeout: 600_000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'olp-rank-curve-'));
  try {
    const next = random(20261206);
    // The random sample spans the ladder; the top dump is its best 10,000, in pp order.
    const randomSql = path.join(dir, 'random.sql');
    const topSql = path.join(dir, 'top.sql');
    fs.writeFileSync(randomSql, statsSql('osu_user_stats_taiko', ladder(next, 4000, 400, 150)));
    // The top dump: ranks 1 to 10,000 with pp falling, a few neighbours' stored ranks swapped, as a
    // dump taken between two of osu!'s rank recomputes has, and some pp tied.
    const top: [number, number, number][] = [];
    let previousPp = 0;
    for (let i = 0; i < 10000; i++) {
      const pp = i % 97 === 0 && i > 0 ? previousPp : Math.round((30000 - i * 2.5 - next() * 2) * 100) / 100;
      // Every ninth-and-a-bit of the best 1,000 has its stored rank swapped with the next player's.
      const swapped = i >= 10 && i < 1000 && (i - 10) % 113 <= 1 ? (i - 10) % 113 === 0 ? i + 2 : i : i + 1;
      top.push([100000 + i, pp, swapped]);
      previousPp = pp;
    }
    fs.writeFileSync(topSql, statsSql('osu_user_stats_taiko', top));

    const script = spawnSync(process.execPath, [
      'scripts/build-rank-table.mjs', 'taiko', '--dump', '2026_12_01', '--from', randomSql, '--from-top', topSql, '--out', dir,
    ], { encoding: 'utf8' });
    assert.equal(script.status, 0, `${script.stdout}${script.stderr}`);
    const fromScript = JSON.parse(fs.readFileSync(path.join(dir, 'taiko.json'), 'utf8'));
    const [fromApp] = devApp('rank-build', 'taiko', '2026_12_01', randomSql, topSql) as typeof fromScript[];

    assert.ok(fromScript.points.length > 300, `a curve of ${fromScript.points.length} points is too small to compare`);
    assert.deepEqual(fromApp.points, fromScript.points);
    for (const key of ['mode', 'dump', 'source', 'topSource', 'sampled', 'exact']) assert.equal(fromApp[key], fromScript[key], key);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
