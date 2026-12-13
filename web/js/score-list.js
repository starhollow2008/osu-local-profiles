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
import { assetUrl } from './static-mode.js';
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
  { key: 'place', label: '', className: 'score-table__place' },
  // With more than one profile shown: whose each score is.
  { key: 'player', label: () => t('export.player'), multi: true },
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
 * the scores being selected (#59), each row starts with its box. With `multi`, more than one
 * profile is shown, and each row says whose it is.
 */
export function tableHtml(plays, view, offset = 0, picked = null, { multi = false } = {}) {
  const v = normaliseView(view);
  const pickHead = picked ? '<th class="score-table__pick" scope="col"></th>' : '';
  const head = pickHead + COLUMNS.filter((c) => multi || !c.multi).map((c) => {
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
  <tbody>${plays.map((p, i) => tableRow(p, offset + i + 1, picked, multi)).join('')}</tbody>
</table></div>`;
}

/** A score's box while scores are being selected. */
function pickBox(play, picked) {
  return `<input type="checkbox" data-pick="${play.id}"${picked.has(play.id) ? ' checked' : ''} aria-label="${escapeHtml(t('scoreList.selectScore'))}">`;
}

/** Whether a score's menu is offered: on the current profile's scores only. */
const ownScore = (play) => !play.profile || play.profile.active === true;

function tableRow(play, place, picked = null, multi = false) {
  const artist = beatmapArtist(play);
  const title = beatmapTitle(play) ?? beatmapName(play) ?? (play.beatmapMd5 ?? '').slice(0, 12);
  const full = `${artist ? `${artist} - ` : ''}${title} [${play.version ?? ''}]`;
  const pp = play.pp == null
    ? '<span class="score-table__muted">-</span>'
    : `${fmtPp(play.pp)}<small>pp</small>`;
  return `<tr class="score-table__row${play.counted ? '' : ' score-table__row--uncounted'}" data-score-id="${play.id}">
  ${picked ? `<td class="score-table__pick">${pickBox(play, picked)}</td>` : ''}<td class="score-table__place">${place}</td>
  ${multi && play.profile ? `<td class="score-table__player">${profileIdentity(play.profile, 'table')}</td>` : multi ? '<td></td>' : ''}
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
  <td class="score-table__menu">${ownScore(play) ? playMenuButton(play) : ''}</td>
</tr>`;
}

/**
 * osu!'s rows, as Best Performance draws them. How often each beatmap was played is the table's.
 * With `picked`, the scores being selected (#59), each row has its box beside it. With `multi`,
 * each row starts with whose it is.
 */
export function rowsHtml(plays, looks = {}, picked = null, { multi = false } = {}) {
  return plays
    .map((p) => {
      const row = playRow(p, {
        ...looks,
        actions: ownScore(p),
        leadingContent: multi && p.profile ? profileIdentity(p.profile, 'rows') : '',
      });
      return picked ? `<div class="score-list__pick" data-pick-row="${p.id}">${pickBox(p, picked)}${row}</div>` : row;
    })
    .join('');
}

/**
 * A profile as a leaderboard names a player: its picture (not in the table), flag and name.
 * The leaderboard, and each row of the Scores view with more than one profile shown.
 */
export function profileIdentity(profile, layout) {
  const country = String(profile.country ?? '').toLowerCase();
  const flag = /^[a-z]{2}$/.test(country)
    ? `<img class="leaderboard-table__flag" src="${escapeHtml(assetUrl(`/flags/${country}.svg`))}" alt="${escapeHtml(country.toUpperCase())}">`
    : `<span class="leaderboard-table__flag flag-unknown" role="img" aria-label="${escapeHtml(t('rankings.noCountry'))}" title="${escapeHtml(t('rankings.noCountry'))}"></span>`;
  const avatar = layout !== 'table'
    ? profile.avatarUrl
      ? `<img class="leaderboard-table__avatar" src="${escapeHtml(assetUrl(profile.avatarUrl))}" alt="">`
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
  renderWidth();
}

/** The current profile's id, as main.js has it. */
const activeId = () => ctx.getProfile?.()?.id ?? null;

/** The profiles the Scores view lists: the current one unless more are ticked. */
function selectedIds() {
  return selectedProfileIds ?? [activeId()].filter((id) => id != null);
}

/** Whether the Scores view lists more than one profile. */
const multiSelected = () => selectedIds().length > 1;

/**
 * Wider than the profile only for scores from more than one profile, which have a column more.
 * The header bar widens with it (`rankings-wide`), so the two keep the same edges.
 */
function renderWidth() {
  const wide = rankingTab === 'scores' && multiSelected();
  $('scoreListView').classList.toggle('score-list-view--wide', wide);
  document.body.classList.toggle('rankings-wide', wide);
}

function renderProfileFilter() {
  const profiles = ctx.getProfiles?.() ?? [];
  const selected = selectedIds();
  const every = profiles.length > 0 && profiles.every((p) => selected.includes(p.id));
  $('scoreListProfiles').innerHTML = `<label><input type="checkbox" data-profile-all ${every ? 'checked' : ''}><span class="rankings-profile-filter__name">${escapeHtml(t('rankings.allProfiles'))}</span></label>`
    + profiles.map((p) => `<label><input type="checkbox" data-profile-id="${p.id}" ${selected.includes(p.id) ? 'checked' : ''}><span class="rankings-profile-filter__name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span></label>`).join('');
  $('scoreListProfilesCount').textContent = selected.length > 1 ? String(selected.length) : '';
}

/**
 * A page of `/api/score-list/multi` as rows of the list: each score with whose it is, and
 * whether that is the current profile (whose scores alone have a menu).
 */
export function withOwners(page, currentId) {
  const profiles = new Map((page.profiles ?? []).map((p) => [p.id, p]));
  return (page.rows ?? []).map((play, i) => {
    const owner = profiles.get(page.owners?.[i]);
    return owner ? { ...play, profile: { ...owner, active: owner.id === currentId } } : play;
  });
}

/**
 * A profile as osu-web's rankings name a player (`rankings/_main_column.blade.php`, with its
 * avatar): flag, picture and name, all one link to that profile's scores.
 */
function rankingMain(profile) {
  const country = String(profile.country ?? '').toLowerCase();
  const flag = /^[a-z]{2}$/.test(country)
    ? `<span class="ranking-page-table-main__flag"><span class="flag-country" role="img" aria-label="${escapeHtml(country.toUpperCase())}"
        style="background-image: url('${escapeHtml(assetUrl(`/flags/${country}.svg`))}')"></span></span>`
    : `<span class="ranking-page-table-main__flag"><span class="flag-country flag-unknown" role="img" aria-label="${escapeHtml(t('rankings.noCountry'))}"
        title="${escapeHtml(t('rankings.noCountry'))}"></span></span>`;
  const avatar = profile.avatarUrl
    ? `<span class="ranking-page-table-main__avatar" style="background-image: url('${escapeHtml(assetUrl(profile.avatarUrl))}')"></span>`
    : `<span class="ranking-page-table-main__avatar">${guestAvatar(profile.name ?? '')}</span>`;
  return `<a class="ranking-page-table-main" href="?view=rankings&amp;tab=scores" data-leaderboard-profile="${Number(profile.id)}"
    title="${escapeHtml(t('rankings.showScores', { name: profile.name ?? '' }))}">${flag}${avatar}<span class="u-ellipsis">${escapeHtml(profile.name ?? '')}</span></a>`;
}

/**
 * The leaderboard as osu-web's global performance ranking draws it (`rankings/global.blade.php`):
 * the place, the player, then each figure, dimmed but for the one it is sorted by.
 */
export function leaderboardHtml(items, offset = 0) {
  const heading = (label, mod = '') => `<th class="ranking-page-table__heading${mod}">${escapeHtml(label)}</th>`;
  const head = heading('') + heading('', ' ranking-page-table__heading--main')
    + heading(t('scoreList.colAccuracy')) + heading(t('stats.playCount')) + heading(t('stats.rankedScore'))
    + heading(t('rankings.performance'), ' ranking-page-table__heading--focused')
    + ['SS', 'S', 'A'].map((g) => heading(g, ' ranking-page-table__heading--grade')).join('');
  const column = (value, dimmed = true) => `<td class="ranking-page-table__column${dimmed ? ' ranking-page-table__column--dimmed' : ''}">${value}</td>`;
  const rows = items.map((item, index) => {
    const stats = item.stats ?? {};
    const grades = stats.grades ?? {};
    return `<tr class="ranking-page-table__row">${[
      column(`#${fmt(item.rank ?? offset + index + 1)}`, false),
      `<td class="ranking-page-table__column ranking-page-table__column--main">${rankingMain(item.profile ?? {})}</td>`,
      column(pct(stats.accuracy ?? 0)),
      column(fmt(stats.playcount ?? 0)),
      column(fmt(Math.round(stats.rankedScore ?? 0))),
      column(fmt(Math.round(stats.totalPp ?? 0)), false),
      column(fmt((grades.XH ?? 0) + (grades.X ?? 0))),
      column(fmt((grades.SH ?? 0) + (grades.S ?? 0))),
      column(fmt(grades.A ?? 0)),
    ].join('')}</tr>`;
  }).join('');
  return `<div class="ranking-page"><table class="ranking-page-table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

/** A profile's name on the leaderboard: the Scores tab, listing that profile alone. */
function showProfileScores(id) {
  selectedProfileIds = id === activeId() ? null : [id];
  rows = [];
  loaded = false;
  selecting = false;
  picked.clear();
  renderProfileFilter();
  setRankingTab('scores');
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
    // One list over every selected profile, merged, sorted and paged by the server.
    const profiles = selectedIds().join(',');
    let next = append || all ? rows : [];
    do {
      const limit = all ? MOST_AT_ONCE : pageSize();
      const r = await fetch(scoreListUrl('/api/score-list/multi', view, ctx.getMode(), { offset: next.length, limit, profiles }));
      const d = await r.json();
      if (mine !== generation) return;
      next = [...next, ...withOwners(d, activeId())];
      total = d.total;
      if (d.choices) choices = d.choices;
      if (!d.rows?.length) break;
    } while (all && next.length < total);
    rows = next;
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
    const multi = multiSelected();
    body.innerHTML = view.layout === 'rows'
      ? `<div class="score-list__rows">${rowsHtml(rows, rowLooks(ctx.getConfig()), pick, { multi })}</div>`
      : tableHtml(rows, view, 0, pick, { multi });
  }
  renderSelection();
  const more = rows.length < total;
  $('scoreListMore').hidden = !more;
  $('scoreListAll').hidden = !more;
  $('scoreListAllCount').textContent = more ? `(${fmt(total)})` : '';
  $('scoreListPaging').hidden = rows.length === 0;
  $('scoreListPageSize').value = String(pageSize());
  // Select (pin, unpin, remove) works on the current profile's scores, so only when it alone is listed.
  const selected = selectedIds();
  const own = selected.length === 1 && selected[0] === activeId();
  $('scoreListSelectBtn').hidden = !own;
  // Whose scores these are: the current profile's own figures, or another one's name and pp.
  $('scoreListWho').hidden = !own;
  renderOtherWho(selected.length === 1 && !own ? selected[0] : null);
  renderWidth();
}

/** Bumped by each ask for another profile's figures, so a late answer is dropped. */
let otherWhoGeneration = 0;

/** One profile listed that isn't the current one: its picture, name, estimated rank and total pp, from the leaderboard. */
async function renderOtherWho(id) {
  const mine = ++otherWhoGeneration;
  if (id == null) {
    $('scoreListOtherWho').hidden = true;
    return;
  }
  try {
    const r = await fetch(`/api/leaderboard?mode=${encodeURIComponent(ctx.getMode())}&profiles=${id}`);
    const row = (await r.json()).rows?.[0];
    if (mine !== otherWhoGeneration || !row) return;
    const p = row.profile;
    $('scoreListOtherAvatar').innerHTML = p.avatarUrl
      ? `<img src="${escapeHtml(assetUrl(p.avatarUrl))}" alt="">`
      : guestAvatar(p.name ?? '');
    $('scoreListOtherName').textContent = p.name ?? '';
    // Estimated as the current profile's is, from the same curve; left out when there is none.
    const rank = row.globalRank;
    $('scoreListOtherRank').hidden = !rank;
    $('scoreListOtherRank').textContent = rank ? t('scoreList.rankGlobal', { rank: fmt(rank.rank) }) : '';
    $('scoreListOtherRank').title = rank ? `${t('rank.estimatedFrom', { dump: rank.dump })}. ${t('rank.approximate')}` : '';
    $('scoreListOtherPp').textContent = `${fmtPp(row.stats?.totalPp ?? 0)} pp`;
    $('scoreListOtherWho').hidden = false;
  } catch {
    /* the app stopped; the page says so elsewhere */
  }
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

  // Every profile listed, in one file, when there are more than the current one.
  const selected = selectedIds();
  const whose = selected.length === 1 && selected[0] === activeId() ? {} : { profiles: selected.join(',') };
  for (const format of ['csv', 'xlsx', 'json']) {
    const link = $(`scoreListExport-${format}`);
    if (link) link.href = scoreListUrl('/api/score-list/export', view, ctx.getMode(), { format, lang: document.documentElement.lang || 'en', ...whose });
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
  document.body.classList.remove('view-scores', 'rankings-wide');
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
  // Ticked profiles that are gone are let go; with none left, the current profile alone.
  const validIds = new Set((ctx.getProfiles?.() ?? []).map((p) => p.id));
  if (selectedProfileIds) {
    selectedProfileIds = selectedProfileIds.filter((id) => validIds.has(id));
    if (selectedProfileIds.length === 0 || (selectedProfileIds.length === 1 && selectedProfileIds[0] === activeId())) selectedProfileIds = null;
  }
  renderProfileFilter();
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
  $('leaderboardBody').onclick = (e) => {
    const link = e.target.closest('[data-leaderboard-profile]');
    // A new tab or window is the browser's: it opens the Scores tab with the current profile.
    if (!link || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    showProfileScores(Number(link.dataset.leaderboardProfile));
  };
  $('scoreListProfilesBtn').onclick = (e) => {
    e.stopPropagation();
    const panel = $('scoreListProfiles');
    panel.hidden = !panel.hidden;
    $('scoreListProfilesBtn').setAttribute('aria-expanded', String(!panel.hidden));
  };
  $('scoreListProfiles').onchange = (e) => {
    const allIds = (ctx.getProfiles?.() ?? []).map((p) => p.id);
    const input = e.target;
    let next;
    // All profiles, or back to the current one alone.
    if (input.matches('[data-profile-all]')) next = input.checked ? allIds : [activeId()];
    else if (input.matches('[data-profile-id]')) {
      const id = Number(input.dataset.profileId);
      next = input.checked ? [...selectedIds(), id] : selectedIds().filter((value) => value !== id);
    } else return;
    // At least one is always listed.
    if (next.length > 0) {
      // In the profiles' own order, and the current one alone as it is by default.
      next = allIds.filter((id) => next.includes(id));
      selectedProfileIds = next.length === 1 && next[0] === activeId() ? null : next;
    }
    renderProfileFilter();
    if (next.length === 0) return;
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
