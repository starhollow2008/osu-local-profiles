/**
 * The Scores view (roadmap 5.86): every score of a mode, or the best on each beatmap, as a table
 * or as osu!'s rows, sorted and narrowed as the profile last set it up. A page of its own beside
 * the profile, reached from the header's tabs or Best Performance's All scores.
 *
 * The view (`settings.scoreList`, dotnet/App/Settings/ScoreListView.cs) is saved with the profile
 * as it changes. Reset puts back everything but the layout, which is how the list is looked at
 * rather than what it lists. The server decides what is listed (dotnet/App/Calc/ScoreList.cs);
 * this only asks and draws.
 */
import { escapeHtml, fmt, fmtPp, fullDate, pct, timeAgo } from './format.js';
import { gradeBadge, guestAvatar, modList, modPill } from './badges.js';
import { t } from './i18n.js';
import { beatmapArtist, beatmapName, beatmapTitle } from './metadata.js';
import { playMenuButton, playRow, rowLooks } from './sections.js';
import { closeOnBackdrop, postJson } from './ui.js';

const $ = (id) => document.getElementById(id);

/** Best Performance without its cap: the best on each beatmap, among scores that count, by pp. */
export const DEFAULT_VIEW = Object.freeze({
  show: 'best',
  uncounted: false,
  sort: 'pp',
  order: 'desc',
  // A custom sort's further levels, each { sort, order }: none for a single sort.
  then: [],
  search: '',
  mods: [],
  grades: [],
  clients: [],
  starsMin: null,
  starsMax: null,
  from: null,
  to: null,
  layout: 'rows',
  pageSize: 100,
});

/** How many rows at a time can be picked: the first page, and each show more. */
export const PAGE_SIZES = [25, 50, 100, 250, 500, 1000];

/** How the list is looked at rather than what it lists: kept by Reset, and not asked of the server. */
const DISPLAY_KEYS = new Set(['layout', 'pageSize']);

/** The most rows one request asks for (the server's cap): show all asks in pieces of this. */
const MOST_AT_ONCE = 10000;

/** Every sort, as the Sort menu lists them. */
export const SORTS = ['pp', 'score', 'accuracy', 'grade', 'mods', 'combo', 'stars', 'misses', 'playcount', 'date', 'beatmap'];

/** Sorts that read naturally smallest first: a new one starts that way. No mod first, for mods. */
const ASCENDING_FIRST = new Set(['misses', 'beatmap', 'mods']);

/** Which way a sort starts when it is picked. */
export const startingOrder = (sort) => (ASCENDING_FIRST.has(sort) ? 'asc' : 'desc');

/** A saved or partial view, with every field there. */
export function normaliseView(view) {
  const v = { ...DEFAULT_VIEW, ...(view ?? {}) };
  for (const key of ['mods', 'grades', 'clients']) v[key] = Array.isArray(v[key]) ? [...v[key]] : [];
  v.then = cleanLevels(v.then, v.sort);
  return v;
}

/** A custom sort's further levels: known sorts only, each once and never the first level's. */
function cleanLevels(levels, first) {
  if (!Array.isArray(levels)) return [];
  const used = new Set([first]);
  const clean = [];
  for (const level of levels) {
    if (!level || !SORTS.includes(level.sort) || used.has(level.sort)) continue;
    used.add(level.sort);
    clean.push({ sort: level.sort, order: level.order === 'asc' ? 'asc' : 'desc' });
  }
  return clean;
}

/** Every level of the view's sort, the first one included, as the custom sort dialog lists them. */
export function sortLevels(view) {
  const v = normaliseView(view);
  return [{ sort: v.sort, order: v.order }, ...v.then];
}

/** The view sorted by these levels: the first is the sort, the rest its further levels. */
export function withSortLevels(view, levels) {
  const [first, ...rest] = levels.length ? levels : [{ sort: DEFAULT_VIEW.sort, order: DEFAULT_VIEW.order }];
  return normaliseView({ ...view, sort: first.sort, order: first.order === 'asc' ? 'asc' : 'desc', then: rest });
}

/** The levels with one more: the first sort none of them uses yet, or the same levels when every one is used. */
export function addSortLevel(levels) {
  const sort = SORTS.find((s) => !levels.some((l) => l.sort === s));
  return sort ? [...levels, { sort, order: startingOrder(sort) }] : levels;
}

/** Whether anything Reset would change is off its default. The layout and page size never count. */
export function viewChanged(view) {
  const v = normaliseView(view);
  return Object.keys(DEFAULT_VIEW).some((key) => {
    if (DISPLAY_KEYS.has(key)) return false;
    const a = v[key];
    const b = DEFAULT_VIEW[key];
    return Array.isArray(b) ? a.length > 0 : a !== b;
  });
}

/** Everything back to the default, but the layout and page size as they were. */
export function resetView(view) {
  const v = normaliseView(view);
  return normaliseView({ layout: v.layout, pageSize: v.pageSize });
}

/** A day as a date input shows it, in local time. */
export function dayOf(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The filters in force, each a chip with its own x: what it is, and how to take it away. Sort
 * is not one: it is on show in the toolbar already, and Reset puts it back.
 */
export function activeFilters(view) {
  const v = normaliseView(view);
  const chips = [];
  if (v.show === 'every') chips.push({ key: 'show', label: t('scoreList.every') });
  if (v.uncounted) chips.push({ key: 'uncounted', label: t('scoreList.chipUncounted') });
  if (v.search) chips.push({ key: 'search', label: t('scoreList.chipSearch', { text: v.search }) });
  for (const mod of v.mods) chips.push({ key: 'mods', value: mod, label: mod === 'NM' ? t('scoreList.noMod') : mod });
  for (const grade of v.grades) chips.push({ key: 'grades', value: grade, label: gradeName(grade) });
  for (const client of v.clients) chips.push({ key: 'clients', value: client, label: clientName(client) });
  if (v.starsMin !== null || v.starsMax !== null) {
    chips.push({ key: 'stars', label: t('scoreList.chipStars', { range: range(v.starsMin, v.starsMax, (n) => fmt(n, 2)) }) });
  }
  if (v.from !== null || v.to !== null) {
    chips.push({ key: 'played', label: t('scoreList.chipPlayed', { range: range(v.from, v.to, dayOf) }) });
  }
  return chips;
}

function range(min, max, show) {
  if (min !== null && max !== null) return `${show(min)} – ${show(max)}`;
  return min !== null ? `≥ ${show(min)}` : `≤ ${show(max)}`;
}

/** The view without one chip's filter. */
export function withoutFilter(view, key, value) {
  const v = normaliseView(view);
  if (key === 'show') v.show = 'best';
  else if (key === 'uncounted') v.uncounted = false;
  else if (key === 'search') v.search = '';
  else if (key === 'stars') v.starsMin = v.starsMax = null;
  else if (key === 'played') v.from = v.to = null;
  else if (key in v && Array.isArray(v[key])) v[key] = v[key].filter((x) => x !== value);
  return v;
}

/**
 * Sorting by a column: the other way round when it is the one already sorted by, which keeps a
 * custom sort's further levels; any other column is a sort by that alone.
 */
export function sortedBy(view, sort) {
  const v = normaliseView(view);
  if (v.sort === sort) v.order = v.order === 'desc' ? 'asc' : 'desc';
  else {
    v.sort = sort;
    v.order = startingOrder(sort);
    v.then = [];
  }
  return v;
}

/** The address of the list, or its export, for this view and mode. */
export function scoreListUrl(path, view, mode, extra = {}) {
  const v = normaliseView(view);
  const asked = Object.fromEntries(Object.entries(v).filter(([key]) => !DISPLAY_KEYS.has(key)));
  const query = new URLSearchParams({ mode: String(mode), view: JSON.stringify(asked) });
  for (const [k, value] of Object.entries(extra)) query.set(k, String(value));
  return `${path}?${query}`;
}

const GRADE_NAMES = { XH: 'SS', X: 'SS', SH: 'S', S: 'S' };
const SILVER = new Set(['XH', 'SH']);

function gradeName(grade) {
  const name = GRADE_NAMES[grade] ?? grade;
  return SILVER.has(grade) ? t('export.silver', { grade: name }) : name;
}

const CLIENT_NAMES = { stable: 'osu!stable', lazer: 'osu!lazer', mcosu: 'McOsu', neki: 'neki', neomod: 'neomod' };

function clientName(client) {
  return CLIENT_NAMES[client] ?? client;
}

/** The table's columns: the sort each one is, where it is one. */
const COLUMNS = [
  { key: 'place', label: '#№', className: 'score-table__place' },
  { key: 'grade', label: () => t('scoreList.colGrade'), sort: 'grade' },
  { key: 'beatmap', label: () => t('scoreList.colBeatmap'), sort: 'beatmap', className: 'score-table__beatmap' },
  { key: 'mods', label: () => t('scoreList.colMods'), sort: 'mods' },
  { key: 'accuracy', label: () => t('scoreList.colAccuracy'), sort: 'accuracy', className: 'num' },
  { key: 'combo', label: () => t('scoreList.colCombo'), sort: 'combo', className: 'num' },
  { key: 'stars', label: () => t('scoreList.colStars'), sort: 'stars', className: 'num' },
  { key: 'pp', label: () => 'pp', sort: 'pp', className: 'num' },
  { key: 'playcount', label: () => t('scoreList.playcount'), sort: 'playcount', className: 'num' },
  { key: 'date', label: () => t('scoreList.colPlayed'), sort: 'date' },
  { key: 'menu', label: '' },
];

/**
 * The table: a header that sorts, and a row per score, numbered from `offset`. With `picked`,
 * the scores being selected (#59), each row starts with its box.
 */
export function tableHtml(plays, view, offset = 0, picked = null) {
  const v = normaliseView(view);
  const identities = plays.some((p) => p.profile);
  if (identities) {
    const header = ['#№', t('rankings.player'), t('scoreList.colBeatmap'), t('rankings.maxCombo'), t('scoreList.colAccuracy'), t('rankings.miss'), 'pp', t('rankings.time'), t('scoreList.colMods')];
    const body = plays.map((p, i) => {
      const title = (beatmapArtist(p) ? beatmapArtist(p) + ' - ' : '') + (beatmapTitle(p) ?? beatmapName(p) ?? '') + ' [' + (p.version ?? '') + ']';
      return '<tr class="score-table__row" data-score-id="' + p.id + '">' + (picked ? '<td class="score-table__pick">' + pickBox(p, picked) + '</td>' : '') + '<td class="score-table__place">#' + (offset + i + 1) + '</td><td>' + profileIdentity(p.profile, 'table') + '</td><td class="leaderboard-table__beatmap" title="' + escapeHtml(title) + '">' + escapeHtml(title) + '</td><td class="num">' + fmt(p.maxCombo ?? 0) + 'x</td><td class="num">' + pct(p.accuracy) + '</td><td class="num">' + fmt(p.misses ?? 0) + '</td><td class="num score-table__pp">' + (p.pp == null ? '-' : fmtPp(p.pp) + 'pp') + '</td><td>' + escapeHtml(timeAgo(p.playedAt)) + '</td><td><div class="score-table__mods">' + modList(p.mods, p.client) + '</div></td></tr>';
    }).join('');
    return '<div class="score-table__scroll rankings-score-table-wrap"><table class="score-table rankings-score-table"><thead><tr>' + (picked ? '<th class="score-table__pick"></th>' : '') + header.map((name, index) => '<th' + (index === 0 ? ' class="score-table__place"' : '') + '>' + escapeHtml(name) + '</th>').join('') + '</tr></thead><tbody>' + body + '</tbody></table></div>';
  }
  const pickHead = picked ? '<th class="score-table__pick" scope="col"></th>' : '';
  const head = pickHead + COLUMNS.map((c) => {
    const label = typeof c.label === 'function' ? c.label() : c.label;
    const cls = c.className ? ` class="${c.className}"` : '';
    if (!c.sort) return `<th${cls} scope="col">${escapeHtml(label)}</th>`;
    const active = v.sort === c.sort;
    const aria = active ? ` aria-sort="${v.order === 'asc' ? 'ascending' : 'descending'}"` : '';
    const arrow = active ? `<span class="score-table__arrow" aria-hidden="true">${v.order === 'asc' ? '&#9652;' : '&#9662;'}</span>` : '';
    return `<th${cls} scope="col"${aria}><button type="button" class="score-table__sort${active ? ' score-table__sort--active' : ''}" data-sort="${c.sort}">${escapeHtml(label)}${arrow}</button></th>`;
  }).join('');
  return `<div class="score-table__scroll"><table class="score-table">
  <thead><tr>${head}</tr></thead>
  <tbody>${plays.map((p, i) => tableRow(p, offset + i + 1, picked)).join('')}</tbody>
</table></div>`;
}

/** A score's box while scores are being selected. */
function pickBox(play, picked) {
  return `<input type="checkbox" data-pick="${play.id}"${picked.has(play.id) ? ' checked' : ''} aria-label="${escapeHtml(t('scoreList.selectScore'))}">`;
}

function tableRow(play, place, picked = null) {
  const artist = beatmapArtist(play);
  const title = beatmapTitle(play) ?? beatmapName(play) ?? (play.beatmapMd5 ?? '').slice(0, 12);
  const full = `${artist ? `${artist} - ` : ''}${title} [${play.version ?? ''}]`;
  const pp = play.pp == null
    ? '<span class="score-table__muted">-</span>'
    : `${fmtPp(play.pp)}<small>pp</small>`;
  return `<tr class="score-table__row${play.counted ? '' : ' score-table__row--uncounted'}" data-score-id="${play.id}">
  ${picked ? `<td class="score-table__pick">${pickBox(play, picked)}</td>` : ''}<td class="score-table__place">#${place}</td>
  <td class="score-table__grade">${gradeBadge(play.grade)}</td>
  <td class="score-table__beatmap" title="${escapeHtml(full)}">
    <span class="score-table__title">${escapeHtml(title)}</span>${artist ? ` <small>by ${escapeHtml(artist)}</small>` : ''}
    <span class="score-table__version">[${escapeHtml(play.version ?? '')}]</span>${play.creator ? ` <small>${escapeHtml(play.creator)}</small>` : ''}
  </td>
  <td><div class="score-table__mods">${modList(play.mods, play.client)}</div></td>
  <td class="num">${pct(play.accuracy)}</td>
  <td class="num">${fmt(play.maxCombo ?? 0)}x</td>
  <td class="num">${play.stars == null ? '' : `${fmt(play.stars, 2)}&#9733;`}</td>
  <td class="num score-table__pp">${pp}</td>
  <td class="num">${fmt(play.playcount ?? 1)}</td>
  <td class="score-table__date" title="${escapeHtml(fullDate(play.playedAt))}">${escapeHtml(timeAgo(play.playedAt))}</td>
  <td class="score-table__menu">${play.profile && !play.profile.active ? '' : playMenuButton(play)}</td>
</tr>`;
}

/**
 * osu!'s rows, as Best Performance draws them. How often each beatmap was played is the table's.
 * With `picked`, the scores being selected (#59), each row has its box beside it.
 */
export function rowsHtml(plays, looks = {}, picked = null) {
  return plays
    .map((p) => {
      const identity = p.profile ? profileIdentity(p.profile, 'rows') : '';
      const row = playRow(p, {
        ...looks,
        actions: !p.profile || p.profile.active === true,
        leadingContent: identity,
      });
      return picked ? `<div class="score-list__pick" data-pick-row="${p.id}">${pickBox(p, picked)}${row}</div>` : row;
    })
    .join('');
}

function profileIdentity(profile, layout) {
  const country = String(profile.country ?? '').toLowerCase();
  const flag = /^[a-z]{2}$/.test(country) ? `<img class="leaderboard-table__flag" src="/flags/${country}.svg" alt="${escapeHtml(country.toUpperCase())}">` : '';
  const avatar = layout !== 'table'
    ? profile.avatarUrl
      ? `<img class="leaderboard-table__avatar" src="${escapeHtml(profile.avatarUrl)}" alt="">`
      : `<span class="leaderboard-table__avatar-placeholder">${guestAvatar(profile.name ?? '')}</span>`
    : '';
  return `<span class="leaderboard-table__player leaderboard-table__player--${layout}">${avatar}${flag}<span class="leaderboard-table__name">${escapeHtml(profile.name ?? '')}</span></span>`;
}

/* ------------------------------------------------------------------ the page */

/** What the page lends this view: the mode, the profile's settings, and the score card. */
let ctx = null;
let view = normaliseView(null);
let rows = [];
let total = 0;
/** Whether the first page has arrived: until then the list says nothing rather than "no scores". */
let loaded = false;
let choices = { mods: [], grades: [], clients: [] };
let rankingTab = 'leaderboard';
let selectedProfileIds = null;
let leaderboardRows = [];
let leaderboardTotal = 0;
let leaderboardGeneration = 0;
/** Bumped by each load, so an answer that arrives after a newer request is dropped. */
let generation = 0;
let saveTimer = null;
let searchTimer = null;
/** Select (#59): whether the rows have boxes, and the scores ticked. */
let selecting = false;
const picked = new Set();

export function scoreListOpen() {
  return document.body.classList.contains('view-scores');
}

function renderRankingTabs() {
  for (const button of $('rankingsTabs').querySelectorAll('[data-ranking-tab]')) {
    const active = button.dataset.rankingTab === rankingTab;
    button.classList.toggle('rankings-tabs__tab--active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  $('leaderboardView').hidden = rankingTab !== 'leaderboard';
  $('rankingsScoresView').hidden = rankingTab !== 'scores';
}

function renderProfileFilter() {
  const profiles = ctx.getProfiles?.() ?? [];
  const selected = selectedProfileIds ?? profiles.map((p) => p.id);
  $('scoreListProfiles').innerHTML = `<label><input type="checkbox" data-profile-all ${selected.length === profiles.length ? 'checked' : ''}>${escapeHtml(t('rankings.allProfiles'))}</label>`
    + profiles.map((p) => `<label><input type="checkbox" data-profile-id="${p.id}" ${selected.includes(p.id) ? 'checked' : ''}>${escapeHtml(p.name)}</label>`).join('');
  $('scoreListProfilesCount').textContent = selected.length === profiles.length ? '' : String(selected.length);
}

function leaderboardHtml(items, offset = 0) {
  const columns = [
    '#№', t('rankings.player'), t('scoreList.colAccuracy'), t('rankings.playCount'),
    t('rankings.rankedScore'), t('rankings.performance'), 'SS', 'S', 'A',
  ];
  const header = `<thead><tr>${columns.map((name) => `<th>${escapeHtml(name)}</th>`).join('')}</tr></thead>`;
  const rows = items.map((item, index) => {
    const profile = item.profile ?? {};
    const stats = item.stats ?? {};
    const grades = stats.grades ?? {};
    return `<tr><td class="leaderboard-table__place">#${item.rank ?? offset + index + 1}</td><td>${profileIdentity(profile, 'leaderboard')}</td><td class="leaderboard-table__num">${pct(stats.accuracy ?? 0)}</td><td class="leaderboard-table__num">${fmt(stats.playcount ?? 0)}</td><td class="leaderboard-table__num">${fmt(stats.rankedScore ?? 0)}</td><td class="leaderboard-table__num"><b>${fmtPp(stats.totalPp ?? 0)}</b></td><td class="leaderboard-table__num">${fmt((grades.XH ?? 0) + (grades.X ?? 0))}</td><td class="leaderboard-table__num">${fmt((grades.SH ?? 0) + (grades.S ?? 0))}</td><td class="leaderboard-table__num">${fmt(grades.A ?? 0)}</td></tr>`;
  }).join('');
  return `<table class="leaderboard-table leaderboard-table--profiles">${header}<tbody>${rows}</tbody></table>`;
}

async function loadLeaderboard({ append = false } = {}) {
  const mine = ++leaderboardGeneration;
  const offset = append ? leaderboardRows.length : 0;
  if (!append) {
    leaderboardRows = [];
    $('leaderboardBody').innerHTML = '';
  }
  $('leaderboardMore').disabled = true;
  try {
    const profileIds = (ctx.getProfiles?.() ?? []).map((p) => p.id).join(',');
    if (!profileIds) {
      $('leaderboardEmpty').hidden = false;
      return;
    }
    const response = await fetch('/api/leaderboard?mode=' + encodeURIComponent(ctx.getMode()) + '&profiles=' + encodeURIComponent(profileIds) + '&offset=' + offset + '&limit=50');
    const data = await response.json();
    if (mine !== leaderboardGeneration) return;
    leaderboardTotal = data.total ?? 0;
    leaderboardRows = append ? [...leaderboardRows, ...(data.rows ?? [])] : (data.rows ?? []);
    $('leaderboardBody').innerHTML = leaderboardHtml(leaderboardRows);
    $('leaderboardEmpty').hidden = leaderboardRows.length > 0;
    $('leaderboardMore').hidden = leaderboardRows.length >= leaderboardTotal;
  } catch {
    if (mine !== leaderboardGeneration) return;
    $('leaderboardEmpty').hidden = false;
  } finally {
    if (mine === leaderboardGeneration) $('leaderboardMore').disabled = false;
  }
}

/** How many rows a page holds, as picked under the list: 100 unless changed. */
function pageSize() {
  return PAGE_SIZES.includes(view.pageSize) ? view.pageSize : DEFAULT_VIEW.pageSize;
}

/**
 * The first page, or the next one after what is shown (`append`), or everything left (`all`):
 * asked for in pieces of the server's cap, so many thousands of scores come in a few requests.
 */
async function load({ append = false, all = false } = {}) {
  const mine = ++generation;
  for (const id of ['scoreListMore', 'scoreListAll']) $(id).disabled = true;
  try {
    const profileIds = (selectedProfileIds ?? (ctx.getProfiles?.() ?? []).map((p) => p.id)).join(',');
    const limit = all ? MOST_AT_ONCE : (append ? rows.length + pageSize() : pageSize());
    const r = await fetch(scoreListUrl('/api/score-list/multi', view, ctx.getMode(), { offset: 0, limit, profiles: profileIds }));
    const d = await r.json();
    if (mine !== generation) return;
    total = (d.profiles ?? []).reduce((sum, p) => sum + p.total, 0);
    choices = {
      mods: [...new Set((d.profiles ?? []).flatMap((p) => p.choices?.mods ?? []))],
      grades: [...new Set((d.profiles ?? []).flatMap((p) => p.choices?.grades ?? []))],
      clients: [...new Set((d.profiles ?? []).flatMap((p) => p.choices?.clients ?? []))],
    };
    const activeId = ctx.getProfile?.()?.id;
    const merged = (d.profiles ?? []).flatMap((entry) => (entry.rows ?? []).map((play) => ({
      ...play,
      profile: { ...entry.profile, active: entry.profile.id === activeId },
    })));
    merged.sort((a, b) => {
      for (const level of sortLevels(view)) {
        const key = ({ pp: 'pp', score: 'totalScore', accuracy: 'accuracy', combo: 'maxCombo', stars: 'stars', misses: 'misses', playcount: 'playcount', date: 'playedAt', beatmap: 'title', grade: 'grade', mods: 'mods' })[level.sort];
        let av = a[key], bv = b[key];
        if (level.sort === 'misses') { av ??= 0; bv ??= 0; }
        if (level.sort === 'mods') { av = JSON.stringify(a.mods ?? []); bv = JSON.stringify(b.mods ?? []); }
        if (av == null && bv == null) continue;
        if (av == null) return 1;
        if (bv == null) return -1;
        const gradeOrder = { XH: 9, X: 8, SH: 7, S: 6, A: 5, B: 4, C: 3, D: 2, F: 1 };
        const cmp = level.sort === 'grade'
          ? (gradeOrder[av] ?? 0) - (gradeOrder[bv] ?? 0)
          : typeof av === 'string' ? String(av).localeCompare(String(bv)) : Number(av) - Number(bv);
        if (cmp) return cmp * (level.order === 'asc' ? 1 : -1);
      }
      return Number(b.playedAt ?? 0) - Number(a.playedAt ?? 0);
    });
    rows = merged.slice(0, limit);
    loaded = true;
    render();
  } catch {
    /* the app stopped; the page says so elsewhere */
  } finally {
    if (mine === generation) for (const id of ['scoreListMore', 'scoreListAll']) $(id).disabled = false;
  }
}

/** A changed view: drawn, saved with the profile a moment later, and the list asked for again. */
function change(next) {
  view = normaliseView(next);
  // Another view is other scores: what was ticked in this one is let go.
  picked.clear();
  renderControls();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const saved = { ...view };
    ctx.setSettings({ ...ctx.getSettings(), scoreList: saved });
    postJson('/api/settings', { scoreList: saved }, 'saving that failed').catch(() => {});
  }, 400);
  void load();
}

function render() {
  renderControls();
  const body = $('scoreListBody');
  if (!loaded) {
    body.innerHTML = '';
  } else if (rows.length === 0) {
    body.innerHTML = `<div class="u-empty">${escapeHtml(viewChanged(view) ? t('scoreList.noMatch') : t('scoreList.empty'))}</div>`;
  } else {
    const pick = selecting ? picked : null;
    body.innerHTML = view.layout === 'rows'
      ? `<div class="score-list__rows">${rowsHtml(rows, rowLooks(ctx.getConfig()), pick)}</div>`
      : tableHtml(rows, view, 0, pick);
  }
  renderSelection();
  const more = rows.length < total;
  $('scoreListMore').hidden = !more;
  $('scoreListAll').hidden = !more;
  $('scoreListAllCount').textContent = more ? `(${fmt(total)})` : '';
  $('scoreListPaging').hidden = rows.length === 0;
  $('scoreListPageSize').value = String(pageSize());
  const selected = selectedProfileIds ?? (ctx.getProfiles?.() ?? []).map((p) => p.id);
  const canEdit = selected.length === 1 && selected[0] === ctx.getProfile?.()?.id;
  $('scoreListWho').hidden = !canEdit;
  $('scoreListSelectBtn').hidden = !canEdit;
  $('scoreListExportBtn').disabled = !canEdit;
}

/** Select's bar: how many are ticked, and what can be done with them. */
function renderSelection() {
  $('scoreListSelectBtn').setAttribute('aria-pressed', String(selecting));
  $('scoreListSelectBtn').textContent = selecting ? t('scoreList.done') : t('scoreList.select');
  $('scoreListSelection').hidden = !selecting;
  if (!selecting) return;
  // Only what is still in the list counts: a score removed elsewhere is no longer ticked.
  const shown = new Set(rows.map((p) => p.id));
  for (const id of picked) if (!shown.has(id)) picked.delete(id);
  $('scoreListPicked').textContent = t('scoreList.picked', { n: fmt(picked.size) });
  $('scoreListPickAll').textContent = picked.size === rows.length && rows.length > 0 ? t('scoreList.selectNone') : t('scoreList.selectAll');
  for (const b of $('scoreListSelection').querySelectorAll('[data-bulk]')) b.disabled = picked.size === 0;
}

/** A box ticked or not, from itself or from a click on its row. */
function pick(id, on) {
  if (on) picked.add(id);
  else picked.delete(id);
  const box = $('scoreListBody').querySelector(`input[data-pick="${id}"]`);
  if (box) box.checked = on;
  renderSelection();
}

/** The toolbar, the filters and the chips, as the view stands. */
function renderControls() {
  for (const b of $('scoreListShow').querySelectorAll('[data-show]')) {
    b.setAttribute('aria-pressed', String(b.dataset.show === view.show));
  }
  for (const b of $('scoreListLayout').querySelectorAll('[data-layout]')) {
    b.setAttribute('aria-pressed', String(b.dataset.layout === view.layout));
  }
  // A custom sort shows as its levels, and has its directions in the dialog rather than the arrow.
  const custom = view.then.length > 0;
  const summary = sortLevels(view).map((l) => sortName(l.sort)).join(', ');
  $('scoreListSortCustom').hidden = !custom;
  $('scoreListSortCustom').textContent = custom ? summary : '';
  $('scoreListSort').value = custom ? 'custom' : view.sort;
  $('scoreListSort').title = custom ? summary : '';
  $('scoreListOrder').hidden = custom;
  $('scoreListOrder').dataset.order = view.order;
  $('scoreListOrder').title = view.order === 'asc' ? t('scoreList.ascending') : t('scoreList.descending');
  $('scoreListOrder').setAttribute('aria-label', $('scoreListOrder').title);
  if (document.activeElement !== $('scoreListSearch')) $('scoreListSearch').value = view.search;

  $('scoreListUncounted').checked = view.uncounted;
  const toggles = (id, values, picked, label) => {
    $(id).innerHTML = values.map((value) => `<button type="button" class="score-list__choice" data-value="${escapeHtml(value)}"
      aria-pressed="${picked.includes(value)}">${label(value)}</button>`).join('') || `<span class="score-list__none">-</span>`;
  };
  toggles('scoreListMods', ['NM', ...choices.mods], view.mods,
    (m) => (m === 'NM' ? escapeHtml(t('scoreList.noMod')) : modPill({ acronym: m })));
  toggles('scoreListGrades', choices.grades, view.grades, (g) => gradeBadge(g, { title: gradeName(g) }));
  toggles('scoreListClients', choices.clients, view.clients, (c) => escapeHtml(clientName(c)));
  const number = (id, value) => {
    if (document.activeElement !== $(id)) $(id).value = value === null ? '' : String(value);
  };
  number('scoreListStarsMin', view.starsMin);
  number('scoreListStarsMax', view.starsMax);
  $('scoreListFrom').value = view.from === null ? '' : dayOf(view.from);
  $('scoreListTo').value = view.to === null ? '' : dayOf(view.to);

  const chips = activeFilters(view);
  $('scoreListFiltersCount').textContent = chips.filter((c) => c.key !== 'show' && c.key !== 'search').length || '';
  const changed = viewChanged(view);
  $('scoreListChips').hidden = !changed;
  $('scoreListChips').innerHTML = chips.map((c) => `<span class="score-list__chip">${escapeHtml(c.label)}
      <button type="button" data-chip="${c.key}" data-value="${escapeHtml(c.value ?? '')}"
        aria-label="${escapeHtml(t('scoreList.remove', { filter: c.label }))}">&times;</button></span>`).join('')
    + (changed ? `<button type="button" class="score-list__reset" id="scoreListReset">${escapeHtml(t('scoreList.reset'))}</button>` : '');

  for (const format of ['csv', 'xlsx', 'json']) {
    const link = $(`scoreListExport-${format}`);
    if (link) link.href = scoreListUrl('/api/score-list/export', view, ctx.getMode(), { format, lang: document.documentElement.lang || 'en' });
  }
}

function closePopovers(except = null) {
  for (const id of ['scoreListFilters', 'scoreListExport', 'scoreListProfiles']) {
    if (id !== except) {
      $(id).hidden = true;
      $(`${id}Btn`).setAttribute('aria-expanded', 'false');
    }
  }
}

function togglePopover(id) {
  const open = $(id).hidden;
  closePopovers(id);
  $(id).hidden = !open;
  $(`${id}Btn`).setAttribute('aria-expanded', String(open));
}

/** Whether a popover or the custom sort dialog is open, so Escape closes that first. */
export function scoreListPopoverOpen() {
  return !$('scoreListFilters').hidden || !$('scoreListExport').hidden || !$('scoreListProfiles').hidden || !$('sortModal').hidden;
}

export function closeScoreListPopovers() {
  closePopovers();
  closeSortDialog();
}

/* ------------------------------------------------------------ custom sort */

/** A sort's name, in the reader's language, as the Sort menu shows it. */
function sortName(sort) {
  return $('scoreListSort').querySelector(`option[value="${sort}"]`)?.textContent ?? sort;
}

/** The levels being edited, applied to the view only by OK. */
let editingLevels = [];

function openSortDialog() {
  closePopovers();
  editingLevels = sortLevels(view);
  renderSortDialog();
  $('sortModal').hidden = false;
  $('sortLevels').querySelector('select')?.focus();
}

function closeSortDialog() {
  $('sortModal').hidden = true;
}

/** One row per level: its column (none another level uses), its direction, and moving or removing it. */
function renderSortDialog() {
  const last = editingLevels.length - 1;
  const button = (act, i, label, symbol, disabled) =>
    `<button type="button" class="sort-level__btn" data-act="${act}" data-index="${i}" aria-label="${escapeHtml(label)}"
      title="${escapeHtml(label)}"${disabled ? ' disabled' : ''}>${symbol}</button>`;
  $('sortLevels').innerHTML = editingLevels.map((level, i) => {
    const label = i === 0 ? t('scoreList.sortBy') : t('scoreList.thenBy');
    const sorts = SORTS.filter((s) => s === level.sort || !editingLevels.some((l) => l.sort === s));
    return `<div class="sort-level">
      <span class="sort-level__label" id="sortLevel${i}">${escapeHtml(label)}</span>
      <select data-act="sort" data-index="${i}" aria-labelledby="sortLevel${i}">${sorts.map((s) =>
        `<option value="${s}"${s === level.sort ? ' selected' : ''}>${escapeHtml(sortName(s))}</option>`).join('')}</select>
      <select data-act="order" data-index="${i}" aria-label="${escapeHtml(t('scoreList.order'))}">
        <option value="desc"${level.order === 'desc' ? ' selected' : ''}>${escapeHtml(t('scoreList.descending'))}</option>
        <option value="asc"${level.order === 'asc' ? ' selected' : ''}>${escapeHtml(t('scoreList.ascending'))}</option>
      </select>
      ${button('up', i, t('scoreList.moveUp'), '&#8593;', i === 0)}
      ${button('down', i, t('scoreList.moveDown'), '&#8595;', i === last)}
      ${button('delete', i, t('scoreList.deleteLevel'), '&times;', last === 0)}
    </div>`;
  }).join('');
  $('sortAddLevel').disabled = editingLevels.length >= SORTS.length;
}

function bindSortDialog() {
  $('sortLevels').onchange = (e) => {
    const el = e.target.closest('select[data-act]');
    if (!el) return;
    const i = Number(el.dataset.index);
    editingLevels = editingLevels.map((l, j) => {
      if (j !== i) return l;
      return el.dataset.act === 'sort' ? { sort: el.value, order: startingOrder(el.value) } : { ...l, order: el.value };
    });
    renderSortDialog();
    $('sortLevels').querySelector(`select[data-act="${el.dataset.act}"][data-index="${i}"]`)?.focus();
  };
  $('sortLevels').onclick = (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b || b.disabled) return;
    const i = Number(b.dataset.index);
    const levels = [...editingLevels];
    let focus = i;
    if (b.dataset.act === 'delete') {
      levels.splice(i, 1);
      focus = Math.min(i, levels.length - 1);
    } else {
      const j = b.dataset.act === 'up' ? i - 1 : i + 1;
      [levels[i], levels[j]] = [levels[j], levels[i]];
      focus = j;
    }
    editingLevels = levels;
    renderSortDialog();
    // Keep the keyboard where it was: on the same button of the row that moved, or the row after one removed.
    const again = $('sortLevels').querySelector(`button[data-act="${b.dataset.act}"][data-index="${focus}"]:not(:disabled)`);
    (again ?? $('sortLevels').querySelector(`select[data-index="${focus}"]`))?.focus();
  };
  $('sortAddLevel').onclick = () => {
    editingLevels = addSortLevel(editingLevels);
    renderSortDialog();
    $('sortLevels').querySelector(`select[data-index="${editingLevels.length - 1}"]`)?.focus();
  };
  $('sortCancel').onclick = closeSortDialog;
  $('sortApply').onclick = () => {
    closeSortDialog();
    change(withSortLevels(view, editingLevels));
  };
  // Clicking the dimmed background cancels; clicking inside the dialog does not.
  closeOnBackdrop($('sortModal'), closeSortDialog);
}

/** Show the view, with the profile's saved setup, and ask for its first page. */
export function openScoreList(tab = 'leaderboard') {
  view = normaliseView(ctx.getSettings().scoreList);
  rankingTab = tab === 'scores' ? 'scores' : 'leaderboard';
  selectedProfileIds = null;
  selecting = false;
  picked.clear();
  rows = [];
  loaded = false;
  document.body.classList.add('view-scores');
  renderViewTabs();
  renderRankingTabs();
  renderProfileFilter();
  render();
  if (rankingTab === 'leaderboard') void loadLeaderboard();
  else void load();
}

export function setRankingTab(tab, { push = true } = {}) {
  const next = tab === 'scores' ? 'scores' : 'leaderboard';
  if (rankingTab === next) return;
  rankingTab = next;
  if (push) {
    const params = new URLSearchParams(location.search);
    params.set('view', 'rankings');
    params.set('tab', rankingTab);
    history.pushState(null, '', location.pathname + '?' + params);
  }
  renderRankingTabs();
  if (rankingTab === 'leaderboard') void loadLeaderboard();
  else {
    render();
    if (!loaded) void load();
  }
}

export function closeScoreList() {
  closePopovers();
  closeSortDialog();
  document.body.classList.remove('view-scores');
  renderViewTabs();
}

function renderViewTabs() {
  const rankings = scoreListOpen();
  for (const link of document.querySelectorAll('[data-view-tab]')) {
    const on = (link.dataset.viewTab === 'rankings') === rankings;
    link.classList.toggle('header-nav-v4__link--active', on);
    if (on) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

/** Ask again, as it stands: a new score, another tab's change, a different mode. */
/** Pin, unpin or remove what is ticked, then the list again. */
async function applyToPicked(action) {
  const ids = [...picked];
  if (ids.length === 0) return;
  for (const b of $('scoreListSelection').querySelectorAll('[data-bulk]')) b.disabled = true;
  try {
    await ctx.applyToScores(action, ids);
    picked.clear();
  } finally {
    await load();
  }
}

export function refreshScoreList() {
  if (!scoreListOpen()) return;
  if (rankingTab === 'leaderboard') void loadLeaderboard();
  else void load();
}

/**
 * Another profile is shown (issue #34). A change not yet saved was the previous profile's, and
 * would be saved to this one, so it is dropped; an open view starts again with this profile's setup.
 */
export function scoreListProfileChanged() {
  clearTimeout(saveTimer);
  if (!scoreListOpen()) return;
  const validIds = new Set((ctx.getProfiles?.() ?? []).map((p) => p.id));
  if (selectedProfileIds) {
    selectedProfileIds = selectedProfileIds.filter((id) => validIds.has(id));
    if (selectedProfileIds.length === 0) selectedProfileIds = null;
    renderProfileFilter();
  }
  selecting = false;
  picked.clear();
  view = normaliseView(ctx.getSettings().scoreList);
  rows = [];
  loaded = false;
  render();
  if (rankingTab === 'leaderboard') void loadLeaderboard();
  else void load();
}

/**
 * Wire the view up once. `context` lends what lives in main.js: `getMode`, `getSettings`,
 * `setSettings`, `getConfig`, `openScore` and `applyToScores` (Select's pin, unpin and remove).
 */
export function bindScoreList(context) {
  ctx = context;
  $('rankingsTabs').onclick = (e) => {
    const button = e.target.closest('[data-ranking-tab]');
    if (button) setRankingTab(button.dataset.rankingTab);
  };
  $('leaderboardMore').onclick = () => void loadLeaderboard({ append: true });
  $('scoreListProfilesBtn').onclick = (e) => {
    e.stopPropagation();
    const panel = $('scoreListProfiles');
    panel.hidden = !panel.hidden;
    $('scoreListProfilesBtn').setAttribute('aria-expanded', String(!panel.hidden));
  };
  $('scoreListProfiles').onchange = (e) => {
    const profiles = ctx.getProfiles?.() ?? [];
    const allIds = profiles.map((p) => p.id);
    const input = e.target;
    if (input.matches('[data-profile-all]')) selectedProfileIds = input.checked ? null : [ctx.getProfile?.()?.id].filter(Boolean);
    else if (input.matches('[data-profile-id]')) {
      const current = selectedProfileIds ?? allIds;
      const id = Number(input.dataset.profileId);
      const next = input.checked ? [...current, id] : current.filter((value) => value !== id);
      if (next.length === 0) {
        renderProfileFilter();
        return;
      }
      selectedProfileIds = next.length === allIds.length ? null : next;
    } else return;
    renderProfileFilter();
    rows = [];
    loaded = false;
    selecting = false;
    picked.clear();
    closePopovers();
    render();
    void load();
  };
  $('scoreListShow').onclick = (e) => {
    const b = e.target.closest('[data-show]');
    if (b && b.dataset.show !== view.show) change({ ...view, show: b.dataset.show });
  };
  $('scoreListLayout').onclick = (e) => {
    const b = e.target.closest('[data-layout]');
    if (!b || b.dataset.layout === view.layout) return;
    view = { ...view, layout: b.dataset.layout };
    // The same rows, drawn the other way: nothing to ask for.
    render();
    ctx.setSettings({ ...ctx.getSettings(), scoreList: { ...view } });
    postJson('/api/settings', { scoreList: { ...view } }, 'saving that failed').catch(() => {});
  };
  $('scoreListSort').onchange = () => {
    const sort = $('scoreListSort').value;
    if (sort === 'customEdit') {
      // The menu goes back to what is in force; the dialog's OK changes it.
      renderControls();
      openSortDialog();
      return;
    }
    if (sort === 'custom') return;
    change({ ...view, sort, order: startingOrder(sort), then: [] });
  };
  bindSortDialog();
  $('scoreListOrder').onclick = () => change({ ...view, order: view.order === 'asc' ? 'desc' : 'asc' });
  $('scoreListSearch').oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => change({ ...view, search: $('scoreListSearch').value.trim() }), 250);
  };
  $('scoreListFiltersBtn').onclick = (e) => {
    e.stopPropagation();
    togglePopover('scoreListFilters');
  };
  $('scoreListExportBtn').onclick = (e) => {
    e.stopPropagation();
    togglePopover('scoreListExport');
  };
  $('scoreListExport').onclick = () => closePopovers();
  $('scoreListFilters').onclick = (e) => {
    e.stopPropagation();
    const b = e.target.closest('[data-value]');
    if (!b) return;
    const list = { scoreListMods: 'mods', scoreListGrades: 'grades', scoreListClients: 'clients' }[b.parentElement.id];
    if (!list) return;
    const value = b.dataset.value;
    const picked = view[list].includes(value) ? view[list].filter((x) => x !== value) : [...view[list], value];
    change({ ...view, [list]: picked });
  };
  $('scoreListUncounted').onchange = () => change({ ...view, uncounted: $('scoreListUncounted').checked });
  const stars = () => {
    const read = (id) => {
      const raw = $(id).value.trim();
      const n = Number(raw);
      return raw === '' || !Number.isFinite(n) || n < 0 ? null : n;
    };
    change({ ...view, starsMin: read('scoreListStarsMin'), starsMax: read('scoreListStarsMax') });
  };
  $('scoreListStarsMin').onchange = $('scoreListStarsMax').onchange = stars;
  $('scoreListFrom').onchange = $('scoreListTo').onchange = () => {
    // A day from its start, to its end, in local time.
    const day = (id, end) => {
      const raw = $(id).value;
      if (!raw) return null;
      const [y, m, d] = raw.split('-').map(Number);
      return end ? new Date(y, m - 1, d, 23, 59, 59, 999).getTime() : new Date(y, m - 1, d).getTime();
    };
    change({ ...view, from: day('scoreListFrom', false), to: day('scoreListTo', true) });
  };
  $('scoreListChips').onclick = (e) => {
    if (e.target.closest('#scoreListReset')) {
      change(resetView(view));
      return;
    }
    const b = e.target.closest('[data-chip]');
    if (b) change(withoutFilter(view, b.dataset.chip, b.dataset.value));
  };
  // Selecting: a click on a row ticks it rather than opening it; its menu and links keep their jobs.
  $('scoreListBody').addEventListener(
    'click',
    (e) => {
      if (!selecting) return;
      const box = e.target.closest('input[data-pick]');
      if (box) {
        // The box is inside its table row, which would open the score as well.
        e.stopPropagation();
        pick(Number(box.dataset.pick), box.checked);
        return;
      }
      const row = e.target.closest('[data-pick-row], tr[data-score-id]');
      if (!row || e.target.closest('a, button, [data-play-menu]')) return;
      e.preventDefault();
      e.stopPropagation();
      const id = Number(row.dataset.pickRow ?? row.dataset.scoreId);
      pick(id, !picked.has(id));
    },
    true,
  );
  $('scoreListSelectBtn').onclick = () => {
    selecting = !selecting;
    picked.clear();
    render();
  };
  $('scoreListPickAll').onclick = () => {
    const all = picked.size === rows.length;
    picked.clear();
    if (!all) for (const p of rows) picked.add(p.id);
    render();
  };
  $('scoreListSelection').addEventListener('click', (e) => {
    const b = e.target.closest('[data-bulk]');
    if (b) void applyToPicked(b.dataset.bulk);
  });
  $('scoreListBody').addEventListener('click', (e) => {
    const sort = e.target.closest('[data-sort]');
    if (sort) {
      change(sortedBy(view, sort.dataset.sort));
      return;
    }
    // A table row opens its score, as a row on the profile does; the menu keeps its own job.
    const row = e.target.closest('tr[data-score-id]');
    if (!row || e.target.closest('a, button, input')) return;
    if (window.getSelection()?.toString()) return;
    ctx.openScore(Number(row.dataset.scoreId));
  });
  $('scoreListMore').onclick = () => void load({ append: true });
  $('scoreListAll').onclick = () => void load({ all: true });
  // How many at a time: the first page drawn again at that size, and each show more after.
  $('scoreListPageSize').onchange = () => change({ ...view, pageSize: Number($('scoreListPageSize').value) });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.score-list__pop')) closePopovers();
  });
}
