import './english.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_VIEW,
  SORTS,
  activeFilters,
  addSortLevel,
  normaliseView,
  resetView,
  rowsHtml,
  scoreListUrl,
  sortLevels,
  sortedBy,
  tableHtml,
  leaderboardHtml,
  viewChanged,
  withOwners,
  withSortLevels,
  withoutFilter,
} from '../web/js/score-list.js';
import type { ScoreListView } from '../web/js/score-list.js';

/*
 * The Scores view (roadmap 5.86): what counts as off its default, the chips that undo one filter
 * each, Reset, sorting from a column's head, and the table and rows it draws. What it lists is
 * the server's (ScoreListTests).
 */

const play = {
  kind: 'score', id: 7, beatmapMd5: 'abc', beatmapId: 1, beatmapsetId: 2, artist: 'Artist <b>', title: 'Title',
  version: 'Insane', creator: 'Blue Dragon', mods: [{ acronym: 'HD' }, { acronym: 'DT' }], accuracy: 0.9876,
  maxCombo: 1234, grade: 'SH', stars: 6.12, pp: 345.6, counted: true, playedAt: Date.now() - 3600_000,
  playcount: 4, hasReplay: true,
};

test('the default view is Best Performance without its cap, and how it is looked at never counts as a change', () => {
  assert.equal(viewChanged(null), false);
  assert.equal(viewChanged({ layout: 'table' }), false);
  // osu!'s rows unless the table was picked.
  assert.equal(DEFAULT_VIEW.layout, 'rows');
  assert.equal(viewChanged({ pageSize: 1000 }), false);
  // 100 at a time unless picked otherwise.
  assert.equal(DEFAULT_VIEW.pageSize, 100);
  const changes: Partial<ScoreListView>[] = [{ show: 'every' }, { uncounted: true }, { sort: 'date' }, { order: 'asc' }, { search: 'x' },
    { mods: ['HD'] }, { grades: ['S'] }, { clients: ['lazer'] }, { starsMin: 5 }, { to: 1 }];
  for (const change of changes) {
    assert.equal(viewChanged(change), true, JSON.stringify(change));
  }
});

test('Reset puts back everything but the layout and how many at a time', () => {
  const reset = resetView({ show: 'every', sort: 'accuracy', mods: ['HD'], search: 'x', layout: 'table', pageSize: 250 });
  assert.deepEqual(reset, { ...DEFAULT_VIEW, layout: 'table', pageSize: 250 });
  assert.equal(viewChanged(reset), false);
});

test('each filter in force is a chip, and its x takes away that one only', () => {
  const view = normaliseView({ show: 'every', search: 'blue', mods: ['HD', 'NM'], grades: ['XH'], clients: ['stable'], starsMin: 5, from: 0, to: 86_400_000 });
  const chips = activeFilters(view);
  assert.deepEqual(chips.map((c) => c.key), ['show', 'search', 'mods', 'mods', 'grades', 'clients', 'stars', 'played']);
  assert.ok(chips.find((c) => c.key === 'grades')?.label.includes('silver'));
  assert.equal(chips.find((c) => c.key === 'clients')?.label, 'osu!stable');
  assert.equal(chips.find((c) => c.key === 'stars')?.label, 'Stars: ≥ 5.00');

  const fewer = withoutFilter(view, 'mods', 'HD');
  assert.deepEqual(fewer.mods, ['NM']);
  assert.equal(fewer.search, 'blue');
  assert.equal(withoutFilter(view, 'played').from, null);
  assert.equal(withoutFilter(view, 'show').show, 'best');
  // Sort is in the toolbar, not a chip.
  assert.deepEqual(activeFilters({ sort: 'date' }), []);
});

test('a column sorts by itself, then the other way round', () => {
  const byAccuracy = sortedBy(DEFAULT_VIEW, 'accuracy');
  assert.deepEqual([byAccuracy.sort, byAccuracy.order], ['accuracy', 'desc']);
  assert.equal(sortedBy(byAccuracy, 'accuracy').order, 'asc');
  // Fewest misses and A to Z read first.
  assert.equal(sortedBy(DEFAULT_VIEW, 'misses').order, 'asc');
  assert.equal(sortedBy(DEFAULT_VIEW, 'beatmap').order, 'asc');
  // No mod first.
  assert.equal(sortedBy(DEFAULT_VIEW, 'mods').order, 'asc');
});

test('a custom sort is levels, each sort once, and a column or Reset puts it back to one', () => {
  const custom = withSortLevels(DEFAULT_VIEW, [
    { sort: 'grade', order: 'desc' },
    { sort: 'accuracy', order: 'asc' },
    { sort: 'grade', order: 'asc' },
  ]);
  assert.deepEqual([custom.sort, custom.order, custom.then], ['grade', 'desc', [{ sort: 'accuracy', order: 'asc' }]]);
  assert.deepEqual(sortLevels(custom), [{ sort: 'grade', order: 'desc' }, { sort: 'accuracy', order: 'asc' }]);
  assert.equal(viewChanged(withSortLevels(DEFAULT_VIEW, [{ sort: 'pp', order: 'desc' }, { sort: 'date', order: 'desc' }])), true);
  // A saved view with junk in it keeps only what it can sort by.
  const junk = { sort: 'pp', then: [{ sort: 'pp' }, { sort: 'nope' }, null, { sort: 'date', order: 'x' }] };
  assert.deepEqual(normaliseView(junk as unknown as Partial<ScoreListView>).then, [{ sort: 'date', order: 'desc' }]);
  assert.deepEqual(normaliseView(null).then, []);

  // Its first column's head turns it round and keeps the rest; any other is a sort by that alone.
  assert.deepEqual(sortedBy(custom, 'grade').then, custom.then);
  assert.equal(sortedBy(custom, 'grade').order, 'asc');
  assert.deepEqual(sortedBy(custom, 'pp').then, []);
  assert.deepEqual(resetView(custom).then, []);

  // A new level is the first sort not used yet, starting its natural way round.
  assert.deepEqual(addSortLevel([{ sort: 'pp', order: 'desc' }]).at(-1), { sort: 'score', order: 'desc' });
  const every = SORTS.map((sort) => ({ sort, order: 'desc' as const }));
  assert.equal(addSortLevel(every).length, SORTS.length);
  // The list and its export are asked for with the levels.
  const params = new URLSearchParams(scoreListUrl('/x', custom, 0).split('?')[1]);
  assert.deepEqual(JSON.parse(params.get('view') ?? '{}').then, custom.then);
});

test('the list is asked for with the view, how it is looked at left out', () => {
  const url = scoreListUrl('/api/score-list', { sort: 'date', layout: 'rows', pageSize: 500 }, 3, { offset: 25, limit: 25 });
  const params = new URLSearchParams(url.split('?')[1]);
  assert.equal(params.get('mode'), '3');
  assert.equal(params.get('offset'), '25');
  const view = JSON.parse(params.get('view') ?? '{}');
  assert.equal(view.sort, 'date');
  assert.equal('layout' in view, false);
  assert.equal('pageSize' in view, false);
});

test('the table numbers its rows, sorts from its heads, and escapes what came from files', () => {
  const html = tableHtml([play, { ...play, id: 8, counted: false, pp: null }], { sort: 'pp' }, 25);
  assert.match(html, /<td class="score-table__place">26<\/td>/);
  assert.match(html, /<td class="score-table__place">27<\/td>/);
  assert.match(html, /aria-sort="descending"><button[^>]*data-sort="pp"/);
  assert.match(html, /data-sort="playcount"/);
  assert.match(html, /data-sort="grade"/);
  assert.match(html, /data-sort="mods"/);
  assert.ok(html.includes('Artist &lt;b&gt;'));
  assert.ok(!html.includes('<b>'));
  assert.match(html, /data-score-id="7"/);
  assert.match(html, /score-table__row--uncounted" data-score-id="8"/);
  assert.match(html, /data-play-menu/);
  assert.match(html, />4<\/td>/);
});

test('the rows are osu!s, and how often a beatmap was played is left to the table', () => {
  const html = rowsHtml([play]);
  assert.match(html, /class="play-detail"/);
  assert.doesNotMatch(html, /play-detail__playcount|4 plays/);
});

test('one profile listed: no one is named on the rows or in the table', () => {
  const owned = { ...play, profile: { id: 1, name: 'First', country: 'us', avatarUrl: null, active: true } };
  assert.doesNotMatch(rowsHtml([owned]), /leaderboard-table__player/);
  const table = tableHtml([owned], DEFAULT_VIEW);
  assert.doesNotMatch(table, /leaderboard-table__player|score-table__player/);
  assert.match(table, /data-play-menu/);
});

test('several profiles listed: each row says whose it is, and only the current profile\'s have a menu', () => {
  const mine = { ...play, profile: { id: 1, name: 'First', country: 'us', avatarUrl: null, active: true } };
  const theirs = { ...play, id: 9, profile: { id: 2, name: 'Second', country: 'pl', avatarUrl: '/api/image/avatar?profile=2', active: false } };
  const rows = rowsHtml([mine, theirs], {}, null, { multi: true });
  assert.match(rows, /play-detail__group play-detail__group--top">\s*<span class="leaderboard-table__player/);
  assert.match(rows, /leaderboard-table__avatar/);
  assert.match(rows, /src="\/flags\/pl\.svg"/);
  assert.match(rows, /Second/);
  assert.equal((rows.match(/data-play-menu/g) ?? []).length, 1);
  const table = tableHtml([mine, theirs], DEFAULT_VIEW, 0, null, { multi: true });
  // The Scores table as ever, sortable, with a Player column after the place.
  assert.match(table, /data-sort="pp"/);
  assert.match(table, /score-table__grade/);
  assert.match(table, /<th scope="col">Player<\/th>/);
  assert.ok(table.indexOf('score-table__place') < table.indexOf('score-table__player'));
  assert.ok(table.indexOf('score-table__player') < table.indexOf('score-table__grade'));
  assert.doesNotMatch(table, /leaderboard-table__avatar/);
  assert.equal((table.match(/data-play-menu/g) ?? []).length, 1);
});

test('a page of several profiles\' scores comes back with whose each one is', () => {
  const page = {
    rows: [{ id: 9 }, { id: 7 }],
    owners: [2, 1],
    profiles: [{ id: 1, name: 'First' }, { id: 2, name: 'Second' }],
  };
  const rows = withOwners(page, 1);
  assert.deepEqual(rows.map((r) => [r.id, r.profile?.name, r.profile?.active]), [[9, 'Second', false], [7, 'First', true]]);
});

test('the leaderboard is osu-web\'s rankings table, each player a link to their scores', () => {
  const html = leaderboardHtml([
    { rank: 1, profile: { id: 2, name: 'Blue <Dragon>', country: 'br', avatarUrl: '/api/image/avatar?profile=2' },
      stats: { accuracy: 0.9901, playcount: 266, rankedScore: 243616128, totalPp: 12165.4, grades: { XH: 1, X: 2, SH: 3, S: 160, A: 64 } } },
  ]);
  assert.match(html, /<thead><tr><th class="ranking-page-table__heading"><\/th>/);
  assert.match(html, /ranking-page-table__heading--focused">Performance</);
  assert.match(html, /<td class="ranking-page-table__column">#1<\/td>/);
  assert.match(html, /class="ranking-page-table-main" href="\?view=rankings&amp;tab=scores" data-leaderboard-profile="2"/);
  assert.match(html, /flags\/br\.svg/);
  assert.ok(html.includes('Blue &lt;Dragon&gt;'));
  // Performance stands out, the rest are dimmed; SS and S each count silver with gold.
  assert.match(html, /<td class="ranking-page-table__column">12,165<\/td>/);
  assert.match(html, /--dimmed">3<\/td><td class="ranking-page-table__column ranking-page-table__column--dimmed">163<\/td>/);
});
