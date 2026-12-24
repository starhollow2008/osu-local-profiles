/**
 * Page controller: fetches state, renders, and keeps up with live scores over SSE.
 *
 * There is no framework here on purpose (see docs/architecture.md, "The page"). Every update is a
 * refetch followed by a re-render of the affected block, which is plenty for a page that
 * changes once every few minutes when a play lands.
 */
import { assetUrl, isStatic, snapshot } from './static-mode.js';
import { reloadCustomCss } from './custom-css.js';
import {
  MODE_NAMES,
  countryName,
  escapeHtml,
  fmt,
  fmtPp,
  fmtPpChange,
  localDateTimeInput,
  MAX_PP_DECIMALS,
  pct,
  playTimeStrings,
  setPpDecimals,
  shortDate,
  fullDate,
  timeAgo,
} from './format.js';
import { hideTooltip, showTooltip } from './tooltip.js';
import { watchJudgements } from './row-align.js';
import {
  guestAvatar,
  gradeBadge,
  levelBadge,
} from './badges.js';
import { bindCharts, playHistoryChart, ppChart, rankChart } from './charts.js';
import { favoriteList } from './beatmapsets.js';
import { scoreCard } from './score-card.js';
import {
  cardOwner,
  copyScoreImage,
  copyScoreLink,
  downloadReplay,
  saveScoreImage,
  writeText,
} from './score-share.js';
import { closeOnBackdrop, downloadBlob, hint, postJson, toast } from './ui.js';
import { joinTabs } from './one-tab.js';
import { keepOfflinePage } from './offline.js';
import { hueOfColour } from './colour-code.js';
import {
  DEFAULT_LOCALE,
  availableLocales,
  currentLocale,
  knownLocale,
  matchLocale,
  plural,
  storedLocale,
  t,
  tOwn,
  useLocale,
} from './i18n.js';
import {
  bindLanguagePicker,
  chooseLanguage,
  chooseOriginalMetadata,
  refreshLanguageButton,
  setLanguageMenuOpen,
} from './language-picker.js';
import { original, preferOriginalMetadata, setPreferOriginalMetadata } from './metadata.js';
import { applyAboutFont, applyConfigFont, pageFont, setPageFont, torusCheck } from './font.js';
import { applyRememberedTweaks, applyTweaks, tweaksOn, tweaksWith } from './tweaks.js';
import { bindOsuFolders, loadOsuFolders } from './osu-folders.js';
import { bbcodeHtml } from './bbcode.js';
import { buildInteractiveHtml } from './share-copy.js';
import { forgetAnnouncedMedals, renderMedals } from './medals.js';
import { rankTier } from './rank-tier.js';
import { dailyChallengeBig, dailyChallengeBox, rankedPlayBox, rankedPlayCard } from './detail-stats.js';
import {
  bindScoreList,
  closeScoreList,
  closeScoreListPopovers,
  openScoreList,
  refreshScoreList,
  scoreListOpen,
  scoreListPopoverOpen,
  scoreListProfileChanged,
  setRankingTab,
} from './score-list.js';
import { setPopupCards } from './beatmaps-popup.js';
import {
  closeTrackingFilter,
  openTrackingFilter,
  resetTrackingFilter,
  saveTrackingFilter,
  trackingFilterOpen,
} from './tracking-filter.js';
import {
  closePpCalculator,
  openPpCalculator,
  openPpCalculatorFor,
  ppCalculatorOpen,
  scorePlay,
  setClassicDefault,
  setNoPpMods,
  setRosuReworks,
} from './pp-calculator.js';
import { closeManual, openManual, setManualMods } from './manual-entry.js';
import { syncPlayers } from './audio-player.js';
import {
  activityList,
  applyCoverLook,
  beatmapPlaycountList,
  countingNoteText,
  coverLook,
  MAX_COVER_BLUR,
  playList,
  reconcileSectionOrder,
  reworkName,
  rowLooks,
  showMore,
} from './sections.js';

const $ = (id) => document.getElementById(id);

/*
 * The sections, in their default order: Recent -- osu!'s feed of medals, bests, levels and the
 * ranks osu! reports -- under me!, as on osu!, and Recent Plays under Historical (roadmap 5.80).
 * A profile from before 1.31.0 keeps the order it had (`pinSectionOrder` in dotnet/App/Db/Database.cs).
 */
const SECTIONS = [
  ['me', () => t('section.me')],
  // Called Milestones from 1.10.0 until it gained osu!'s rank events and its name back.
  ['recent', () => t('section.recent')],
  // The id is kept from when osu! called this Top Ranks: saved section orders refer to it.
  ['top_ranks', () => t('section.scores')],
  ['historical', () => t('section.historical')],
  ['recent_plays', () => t('section.recentPlays')],
  ['beatmaps', () => t('section.beatmaps')],
  // Last by default, at the user's request.
  ['medals', () => t('section.medals')],
];

/* The five grades osu! counts on a profile. XH/X and SH/S are the silver variants. */
const GRADE_ORDER = ['XH', 'X', 'SH', 'S', 'A'];
/* The three it doesn't, which this app counts too (issue #31): Settings shows them on hover, always, or not. */
const LOWER_GRADES = ['B', 'C', 'D'];

/**
 * The grade counts. B, C and D join the row when they are always shown, which makes room by
 * drawing Medals, pp and Total Play Time closer together; on hover they are a box over the row.
 */
function renderGradeCounts() {
  if (!stats) return;
  const where = ['off', 'always'].includes(app.config?.lowerGrades) ? app.config.lowerGrades : 'hover';
  const item = (g) => `<div class="profile-rank-count__item">
      <div class="profile-rank-count__rank">${gradeBadge(g)}</div>
      ${fmt(stats.grades?.[g] ?? 0)}
    </div>`;
  const row = (where === 'always' ? [...GRADE_ORDER, ...LOWER_GRADES] : GRADE_ORDER).map(item).join('');
  const more = where === 'hover'
    ? `<div class="profile-rank-count__more" role="tooltip">${LOWER_GRADES.map(item).join('')}</div>`
    : '';
  // Under the chart, and in Show more details' Solo Play card.
  for (const box of [$('gradeCounts'), $('v2GradeCounts')]) {
    box.innerHTML = row + more;
    box.classList.toggle('profile-rank-count--all', where === 'always');
    box.classList.toggle('profile-rank-count--more', where === 'hover');
    // Reachable by keyboard and by a tap, which focuses it, when the box opens on hover.
    if (where === 'hover') {
      box.tabIndex = 0;
      box.setAttribute('aria-label', LOWER_GRADES.map((g) => `${g} ${fmt(stats.grades?.[g] ?? 0)}`).join(', '));
    } else {
      box.removeAttribute('tabindex');
      box.removeAttribute('aria-label');
    }
  }
  $('gradeCounts').closest('.profile-detail-stats__chart-numbers')?.classList.toggle('profile-detail-stats__chart-numbers--all-grades', where === 'always');
}

/**
 * The profile's own settings in the Settings dialog, generated from this list into the
 * `data-setting` slot of the same key in web/index.html, which decides the page each is on.
 * Adding a setting is one entry here, a slot, and one entry in `DEFS` in dotnet/App/Settings/.
 * `key` matches the setting name exactly: a change posts that one key as a patch.
 */
const SETTINGS_FIELDS = [
  {
    key: 'includeUnrankedMods',
    type: 'toggle',
    label: () => t('setting.unrankedMods'),
    hint: () =>
      t('setting.unrankedModsHint'),
  },
  {
    key: 'showCountingNote',
    type: 'toggle',
    label: () => t('setting.warnIncomparable'),
    hint: () =>
      t('setting.warnIncomparableHint'),
  },
  {
    key: 'unrankedModPp',
    type: 'choice',
    label: () => t('setting.priceRelax'),
    dependsOn: 'includeUnrankedMods',
    // osu!'s own pricing first: it is the default, and the other is the one a user opts into.
    options: [
      ['as-played', () => t('setting.asOsuScores')],
      ['without-the-mod', () => t('setting.asIfModOff')],
    ],
    hint: () =>
      t('setting.priceRelaxHint'),
  },
  {
    key: 'showIncompleteInRecent',
    type: 'choice',
    label: () => t('setting.unfinishedPlays'),
    options: [
      ['collapse', () => t('setting.groupRetries')],
      ['yes', () => t('setting.showEveryAttempt')],
      ['no', () => t('setting.hideThem')],
    ],
    hint: () =>
      t('setting.unfinishedPlaysHint'),
  },
  {
    // A number of rows, with All at once beside it overriding the number while it is ticked,
    // so the number is still there when All is switched off again (roadmap 5.67).
    key: 'showMoreRows',
    type: 'rows',
    allKey: 'showMoreAll',
    label: () => t('setting.showMore'),
    hint: () => t('setting.showMoreHint', { max: fmt(PAGE_ALL) }),
  },
  {
    key: 'countUnsubmittedAttempts',
    type: 'toggle',
    label: () => t('setting.countUnsubmitted'),
    hint: () => t('setting.countUnsubmittedHint'),
  },
  {
    key: 'importPlaysWhileClosed',
    type: 'toggle',
    label: () => t('setting.importWhileClosed'),
    hint: () => t('setting.importWhileClosedHint'),
  },
  {
    key: 'includeUnrankedMaps',
    type: 'checkboxes',
    label: () => t('setting.unrankedMaps'),
    // Roughly osu!'s own ordering, most-established first.
    options: [
      ['loved', () => t('status.loved')],
      ['qualified', () => t('status.qualified')],
      ['pending', () => t('status.pending')],
      ['wip', () => t('filter.workInProgress')],
      ['graveyard', () => t('filter.graveyarded')],
      ['unsubmitted', () => t('filter.neverSubmitted')],
    ],
    hint: () =>
      t('setting.unrankedMapsHint'),
  },
  {
    // A box is ticked for a section that shows, but what is stored is the ones hidden, so a
    // section added in a later version appears without anyone ticking it.
    key: 'hiddenSections',
    type: 'checkboxes',
    invert: true,
    label: () => t('setting.sections'),
    options: SECTIONS,
    hint: () => t('setting.sectionsHint'),
  },
];

/*
 * The paged sections, and how far each is currently expanded.
 *
 * Five rows to begin with, as on osu!, then a jump to 25 and 25 at a time after that -- or
 * however many rows Settings -> Show more says, or the whole list at once (roadmap
 * 5.67). The counts are sent with every profile request rather than the whole history being
 * fetched and sliced here, so a profile with thousands of plays costs the same to open as a
 * new one -- and expanding stays honest for however long the list actually is.
 */
const PAGE_FIRST = 5;
const PAGE_STEP = 25;
/** What "All at once" asks for, and the most the server gives: MAX_PAGE_ROWS in dotnet/App/Settings/. */
const PAGE_ALL = 10_000;

/*
 * Favorite Beatmaps pages as osu!'s does: its cards sit two to a row, so osu!'s three rows
 * are six cards, and "show more" adds rows of two cards -- 25 rows, 50 cards, by default.
 */
/** A linked account's own beatmapsets (#64), after the favourites, in osu-web's order: paged as they are. */
const MAPPED_KINDS = ['ranked', 'loved', 'guest', 'pending', 'graveyard', 'nominated'];
const MAPPED_SECTIONS = MAPPED_KINDS.map((kind) => `mapped_${kind}`);
const PAGE_FIRST_SIZES = { favorites: 6, ...Object.fromEntries(MAPPED_SECTIONS.map((s) => [s, 6])) };
const CARDS_PER_ROW = { favorites: 2, ...Object.fromEntries(MAPPED_SECTIONS.map((s) => [s, 2])) };
const PAGED = ['events', 'top', 'firsts', 'mostPlayed', 'recent', 'favorites', ...MAPPED_SECTIONS];
/** Beatmapsets belong to the profile rather than a mode. */
const PROFILE_WIDE = new Set(['favorites', ...MAPPED_SECTIONS]);
const firstPage = (section) => PAGE_FIRST_SIZES[section] ?? PAGE_FIRST;
const pageStep = (section) => (settings.showMoreRows || PAGE_STEP) * (CARDS_PER_ROW[section] ?? 1);

const shown = Object.fromEntries(PAGED.map((s) => [s, firstPage(s)]));
const resetPaging = () => {
  // Beatmapsets belong to the profile rather than a mode, so a mode switch leaves them be.
  for (const section of PAGED) if (!PROFILE_WIDE.has(section)) shown[section] = firstPage(section);
};

let mode = 0;
let tracking = false;
let modesWithPlays = [];
/** What this build is, from /api/state. `version` is null if package.json was unreadable. */
let app = { version: null };
let profile = null;
/** How many favourites the profile shows: what Remove all in Settings -> Profile would remove. */
let favoriteCount = 0;
let stats = null;
let settings = {};
let counting = null;
let staleScores = 0;
/** A brand-new install's one-time offer to import from an osu! account (dotnet/App/ProfileWrites.cs). */
let welcomeOffered = false;
/** Which osu! release prices scores, and how many of this profile's another one priced. */
let ppCalculator = { version: null, outdated: 0 };
let hiddenScoreCount = 0;
/** Plays the app turned away and kept, for Settings' Plays not tracked (dotnet/App/Tracker/Declined.cs). */
let declinedPlayCount = 0;
/** Whether the play tracking filter can turn a play away, and how many it has. */
let filterNarrowing = false;
let playsFiltered = 0;
/** Replays turned away since the app started, as another player's or unreadable. */
let playsRefused = 0;
/** Attempts osu! could not submit that this profile has recorded, counted or not. */
let unsubmittedAttempts = 0;
/** Which clients were found, so the page can say how the one being watched behaves. */
let installKinds = [];
/** The clients found with mods of their own, which the tracking filter offers those mods for. */
let clientsWithOwnMods = [];
let sharing = { canScreenshot: false };

/* ---------------------------------------------------------------- header */

function renderIdentity() {
  if (!profile) return;

  $('pname').textContent = profile.name;
  // As osu!'s "<name> · player info | osu!".
  document.title = t('tabTitle', { name: profile.name });

  // The address names the profile and the picture's version, so a switch or an upload never shows
  // the picture the browser already had (issue #34).
  $('avatar').innerHTML = profile.avatarUrl
    ? `<img src="${escapeHtml(assetUrl(profile.avatarUrl))}" alt="${escapeHtml(profile.name)}">`
    : guestAvatar(profile.name);
  // The Scores view says whose scores they are, as the profile's header does.
  $('scoreListAvatar').innerHTML = $('avatar').innerHTML;
  $('scoreListName').textContent = profile.name;

  const bits = [];
  if (profile.country) {
    const code = profile.country.toUpperCase();
    const name = countryName(code);
    // The flag is a background image on a span, as it is on osu!: the sheen overlay in
    // `.flag-country::after` inherits it. A code we have no flag for renders nothing and
    // leaves the name beside it, which is still the whole answer.
    bits.push(`<span class="profile-info__flag">
      <span class="flag-country" role="img" title="${escapeHtml(name)}" aria-label="${escapeHtml(name)}"
            style="background-image: url('${assetUrl(`/flags/${escapeHtml(code.toLowerCase())}.svg`)}')"></span>
      <span class="profile-info__flag-text">${escapeHtml(name)}</span>
    </span>`);
  }
  const linkedTeam = Number(settings.linkedUserId) > 0 ? settings.linkedProfile?.team : null;
  // Its name as edited here, '' for no team; null follows the linked account.
  const teamName = settings.teamName ?? linkedTeam?.name ?? '';
  if (teamName) {
    const teamFlag = profile.teamFlagUrl
      ? `<img class="profile-info__team-flag" src="${escapeHtml(assetUrl(profile.teamFlagUrl))}" alt="">`
      : '';
    const inner = `${teamFlag}<span class="profile-info__flag-text">${escapeHtml(teamName)}</span>`;
    // A name of the player's own is not that team's page.
    bits.push(linkedTeam?.id && settings.teamName == null
      ? `<a class="profile-info__flag profile-info__team" href="https://osu.ppy.sh/teams/${encodeURIComponent(linkedTeam.id)}" target="_blank" rel="noreferrer noopener">${inner}</a>`
      : `<span class="profile-info__flag profile-info__team">${inner}</span>`);
  }
  $('pflags').innerHTML = bits.join('');
  renderPreviousNames();
}

function previousNamesFallback() {
  return Number(settings.linkedUserId) > 0 && Array.isArray(settings.linkedPreviousNames)
    ? settings.linkedPreviousNames
    : [];
}

function effectivePreviousNames() {
  return Array.isArray(settings.previousUsernames) ? settings.previousUsernames : previousNamesFallback();
}

function renderPreviousNames() {
  const el = $('previousNames');
  const names = effectivePreviousNames();
  if (!names.length) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  const label = escapeHtml(t('profile.formerlyKnownAs'));
  const text = escapeHtml(names.join(', '));
  el.hidden = false;
  el.innerHTML = `<button type="button" class="user-previous-usernames__trigger" aria-label="${label}: ${text}">${FA_ADDRESS_CARD}</button><div class="user-previous-usernames__popup" role="tooltip"><span class="user-previous-usernames__popup-icon" aria-hidden="true">${FA_ADDRESS_CARD}</span><div class="user-previous-usernames__body"><span class="user-previous-usernames__label">${label}</span><span class="user-previous-usernames__names">${text}</span></div></div>`;
}

/**
 * osu! shows a user-chosen cover here. A profile with none of its own shows osu-web's default
 * banner (`.cover-default`, osu-web-art.css), bundled, so it is there offline too.
 */
function renderCover() {
  const el = $('cover');
  el.classList.toggle('cover-default', !profile?.coverUrl);
  if (profile?.coverUrl) el.style.setProperty('--cover', `url('${assetUrl(profile.coverUrl)}')`);
  else el.style.removeProperty('--cover');
}

/**
 * osu-web's cover toggle (`profile-info.less` -> `profile-info__cover-toggle`, and
 * `cover.tsx`'s `profile_cover_expanded`): fold the cover away so the name and the figures
 * are the whole first screen, and unfold it again. The chevron says which way it goes.
 *
 * Kept in `localStorage` with the rest of the page's own state rather than in `config.json`,
 * like every other preference about how the page looks rather than about the profile.
 */
const COVER_KEY = 'coverExpanded';

/* Font Awesome Free 5.15.4's native chevron directions, used by the cover toggle. */
const CHEVRON_UP_PATH =
  'M240.971 130.524l194.343 194.343c9.373 9.373 9.373 24.569 0 33.941l-22.667 22.667c-9.357 9.357-24.522 9.375-33.901-.04L224 227.495 69.255 381.516c-9.379 9.335-24.544 9.317-33.901-.04l-22.667-22.667c-9.373-9.373-9.373-24.569 0-33.941L207.03 130.525c9.372-9.373 24.568-9.373 33.941-.001z';
const CHEVRON_FLIP = 'scale(1,-1) translate(0,-512)';

function renderCoverToggle() {
  const info = document.querySelector('.profile-info');
  const expanded = localStorage.getItem(COVER_KEY) !== '0';
  // Two literal calls, not one chosen by a condition: the i18n check can only see a literal.
  const hide = t('coverToggle.hide');
  const show = t('coverToggle.show');

  info.classList.toggle('profile-info--cover-collapsed', !expanded);
  $('coverToggle').dataset.expanded = expanded ? '1' : '0';
  const label = expanded ? hide : show;
  $('coverToggle').title = label;
  $('coverToggle').setAttribute('aria-label', label);
  const chevron = $('coverToggle').querySelector('path');
  chevron.setAttribute('d', CHEVRON_UP_PATH);
  chevron.setAttribute('transform', expanded ? '' : CHEVRON_FLIP);
}


$('coverToggle').onclick = () => {
  localStorage.setItem(COVER_KEY, $('coverToggle').dataset.expanded === '1' ? '0' : '1');
  renderCoverToggle();
};

/* ---------------------------------------------------------- profile colour */

/*
 * osu-web's profile edit popup (`profile-edit-button.tsx`, `profile-edit-popup.tsx`): the
 * cover's pencil opens the banner and the colour beside it, and a click anywhere else or
 * Escape closes it.
 *
 * The colour is `hue-selector.tsx`. The profile's `profileHue` (1-360, or null for osu!'s pink)
 * is `--base-hue-override` on <html>, which every token is built from (tokens.css). Moving the
 * slider shows the page in that colour at once, Save keeps it, Reset goes back to osu!'s and
 * keeps that, and closing without saving puts back the saved one, as osu-web does.
 */
const HUE_MIN = 1;
const HUE_MAX = 360;

/** The colour the popup is showing, null being the default; only read while it is open. */
let selectedHue = null;
/** The profile the popup was opened on: switching profiles closes it. */
let hueProfileId = null;
let hueSaving = false;
/** Where a click started: one that began in the popup and ended outside it does not close it. */
let clickStartedIn = false;

const profileEditOpen = () => !$('profileEditPopup').hidden;
const profileEditHint = (message, isError) => hint('profileEditHint', message, isError);
const savedHue = () => settings.profileHue ?? null;

function applyProfileHue(hue) {
  if (hue == null) document.documentElement.style.removeProperty('--base-hue-override');
  else document.documentElement.style.setProperty('--base-hue-override', String(hue));
}

/** tokens.css's `--base-hue-default`, which the slider sits at when there is no colour. */
const defaultHue = () =>
  Number(getComputedStyle(document.documentElement).getPropertyValue('--base-hue-default')) || 333;

/** A neutral dim gray whose lightness follows the selected hue's perceived brightness. */
function profileRowHoverGray(hue) {
  const chroma = ((hue % 360) + 360) % 360 / 60;
  const x = 1 - Math.abs((chroma % 2) - 1);
  const sector = Math.floor(chroma);
  const [r, g, b] = [
    [1, x, 0], [x, 1, 0], [0, 1, x],
    [0, x, 1], [x, 0, 1], [1, 0, x],
  ][sector] ?? [1, 0, 0];
  const linear = (channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  const luminance = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  const lightness = 10 + luminance * 14;
  document.documentElement.style.setProperty('--profile-row-hover-gray', `hsl(0deg 0% ${lightness.toFixed(2)}%)`);
  document.documentElement.style.setProperty('--profile-row-active-gray', `hsl(0deg 0% ${Math.max(7, lightness - 5).toFixed(2)}%)`);
}

/** The page in the saved colour, or in the one being picked in the popup or Settings. */
function renderProfileHue() {
  renderHueSetting();
  if (profileEditOpen() && profile?.id !== hueProfileId) {
    if ($('imageCropModal').classList.contains('image-crop-backdrop--inline')) closeImageCrop();
    $('profileEditPopup').hidden = true;
    $('coverEdit').setAttribute('aria-expanded', 'false');
  }
  if (!profileEditOpen()) {
    const shown = hueSettingPicked === undefined ? savedHue() : hueSettingPicked;
    profileRowHoverGray(shown ?? defaultHue());
    applyProfileHue(shown);
    return;
  }
  const hue = selectedHue ?? defaultHue();
  profileRowHoverGray(hue);
  const handle = $('hueHandle');
  handle.style.setProperty('--hue', String(hue));
  handle.style.left = `${((hue - HUE_MIN) / (HUE_MAX - HUE_MIN)) * 100}%`;
  handle.classList.toggle('profile-hue-selector__handle--default', selectedHue == null);
  handle.setAttribute('aria-valuenow', String(hue));
  $('hueReset').disabled = hueSaving || selectedHue == null;
  $('hueSave').disabled = hueSaving || selectedHue === savedHue();
  $('coverPopupRemove').disabled = !profile?.hasCover;
  applyProfileHue(selectedHue);
}

function setSelectedHue(hue) {
  selectedHue = Math.min(HUE_MAX, Math.max(HUE_MIN, Math.round(hue)));
  renderProfileHue();
}

function openProfileEdit() {
  selectedHue = savedHue();
  clearColourCode($('hueCode'));
  hueProfileId = profile?.id ?? null;
  profileEditHint(' ');
  $('profileEditPopup').hidden = false;
  $('coverEdit').setAttribute('aria-expanded', 'true');
  renderProfileHue();
  renderIdentityPreviews();
}

function closeProfileEdit() {
  if (!profileEditOpen()) return;
  if ($('imageCropModal').classList.contains('image-crop-backdrop--inline')) closeImageCrop();
  $('profileEditPopup').hidden = true;
  $('coverEdit').setAttribute('aria-expanded', 'false');
  renderProfileHue();
}

$('coverEdit').onclick = () => (profileEditOpen() ? closeProfileEdit() : openProfileEdit());

// pointerdown, not mousedown: the slider cancels the mouse events its drag would send.
document.addEventListener('pointerdown', (e) => {
  clickStartedIn = $('profileEditButton').contains(e.target);
});
document.addEventListener('click', (e) => {
  if (e.button !== 0 || clickStartedIn || $('profileEditButton').contains(e.target)) return;
  closeProfileEdit();
});

/* osu-web's slider: 1 to 360 across the bar, a whole degree at a time. */
function hueAt(clientX) {
  const bar = $('hueSelector').getBoundingClientRect();
  const fraction = bar.width > 0 ? (clientX - bar.left) / bar.width : 0;
  return HUE_MIN + Math.min(1, Math.max(0, fraction)) * (HUE_MAX - HUE_MIN);
}

$('hueSelector').onpointerdown = (e) => {
  if (e.button !== 0 || hueSaving) return;
  e.preventDefault();
  $('hueSelector').setPointerCapture(e.pointerId);
  $('hueHandle').focus();
  clearColourCode($('hueCode'));
  setSelectedHue(hueAt(e.clientX));
};
$('hueSelector').onpointermove = (e) => {
  if ($('hueSelector').hasPointerCapture(e.pointerId)) setSelectedHue(hueAt(e.clientX));
};

// jQuery UI's keys: a degree for an arrow, a fifth of the bar for Page Up and Page Down.
$('hueHandle').onkeydown = (e) => {
  if (hueSaving) return;
  const hue = selectedHue ?? defaultHue();
  const page = (HUE_MAX - HUE_MIN) / 5;
  const next = {
    ArrowLeft: hue - 1, ArrowDown: hue - 1, ArrowRight: hue + 1, ArrowUp: hue + 1,
    PageDown: hue - page, PageUp: hue + page, Home: HUE_MIN, End: HUE_MAX,
  }[e.key];
  if (next === undefined) return;
  e.preventDefault();
  clearColourCode($('hueCode'));
  setSelectedHue(next);
};

/*
 * A colour typed as a code. The profile colour is a hue, so its hue is what counts: the code picks
 * it as the slider does, and moving the slider empties the box again.
 */
function clearColourCode(box) {
  box.value = '';
  box.removeAttribute('aria-invalid');
}

/** The hue typed so far; null while there is none, which is only marked once they are done typing. */
function typedHue(box) {
  const hue = hueOfColour(box.value);
  if (hue != null || !box.value.trim()) box.removeAttribute('aria-invalid');
  return hue;
}

/** Done typing: whether what is there is a colour to use, saying so when it is not. */
function colourCodeRefused(box, say) {
  if (!box.value.trim() || typedHue(box) != null) return false;
  box.setAttribute('aria-invalid', 'true');
  say(t('profileHue.badCode'), true);
  return true;
}

$('hueCode').oninput = () => {
  const hue = typedHue($('hueCode'));
  if (hue == null || hueSaving) return;
  profileEditHint(' ');
  setSelectedHue(hue);
};
$('hueCode').onchange = () => void colourCodeRefused($('hueCode'), profileEditHint);
$('hueCode').onkeydown = (e) => {
  if (e.key === 'Enter' && !colourCodeRefused($('hueCode'), profileEditHint) && !$('hueSave').disabled) $('hueSave').click();
};

async function saveHue(hue) {
  hueSaving = true;
  renderProfileHue();
  try {
    const d = await postJson('/api/settings', { profileHue: hue }, 'saving failed');
    settings = d.settings;
    selectedHue = savedHue();
    profileEditHint(t('common.saved'));
  } catch (err) {
    profileEditHint(err.message, true);
  } finally {
    hueSaving = false;
    renderProfileHue();
  }
}

/*
 * Settings -> Appearance has the same colour, saved as it is let go. The slider is never disabled
 * for a save, which would take the keyboard off it, so a change made during one waits its turn.
 */

/** The colour being picked there, null being the default; undefined while the saved one shows. */
let hueSettingPicked;
/** The profile it is being picked for: switching drops it. */
let hueSettingProfile = null;
let hueSettingSaving = false;

/** The slider and Reset as the colour stands. */
function renderHueSetting() {
  if (hueSettingProfile !== (profile?.id ?? null)) {
    hueSettingProfile = profile?.id ?? null;
    hueSettingPicked = undefined;
    clearColourCode($('hueSettingCode'));
  }
  const hue = hueSettingPicked === undefined ? savedHue() : hueSettingPicked;
  const slider = $('profileHueSetting');
  slider.value = String(hue ?? defaultHue());
  slider.style.setProperty('--hue', slider.value);
  slider.style.setProperty('--border-colour', hue == null ? 'hsl(var(--hsl-b1))' : 'hsl(var(--hsl-c1))');
  $('profileHueResetSetting').disabled = hue == null;
}

/** Show a colour from Settings without saving it yet. */
function pickHueSetting(hue) {
  hueSettingPicked = hue;
  renderProfileHue();
}

async function saveHueSetting() {
  if (hueSettingSaving || hueSettingPicked === undefined) return;
  hueSettingSaving = true;
  try {
    while (hueSettingPicked !== undefined) {
      const hue = hueSettingPicked;
      const id = hueSettingProfile;
      const d = await postJson('/api/settings', { profileHue: hue }, 'saving failed');
      if (id !== hueSettingProfile) continue;
      settings = d.settings;
      if (hueSettingPicked === hue) hueSettingPicked = undefined;
    }
    settingSaved();
  } catch (err) {
    hueSettingPicked = undefined;
    settingsHint(err.message, true);
  } finally {
    hueSettingSaving = false;
    renderProfileHue();
  }
}

$('hueSave').onclick = () => saveHue(selectedHue);
$('hueReset').onclick = () => {
  clearColourCode($('hueCode'));
  void saveHue(null);
};

// The banner's own buttons, as Profiles -> Banner has them.
$('coverPopupUpload').onclick = () => {
  uploadKind = 'cover';
  $('identityFile').value = '';
  $('identityFile').click();
};
$('coverPopupRemove').onclick = async () => {
  try {
    await identityAction({ action: 'clear-image', kind: 'cover' });
    await loadState();
    renderIdentityPreviews();
    await loadProfile();
    profileEditHint(t('identity.removed'));
  } catch (err) {
    profileEditHint(err.message, true);
  }
};
const RULESETS = ['osu', 'taiko', 'fruits', 'mania'];

/*
 * The mode switcher as osu-web's profile page draws it (`playmode-tabs.tsx`): each mode's icon
 * alone, its name in the tooltip over it -- and read out by a screen reader, which has no icon.
 *
 * Written into two places, because the page has two: the name's row, which is where they sit
 * from osu-web's desktop breakpoint up, and `.header-nav-mobile` above the cover, which is where
 * they sit below it. One function writes both, so the two cannot fall out of step.
 */
function renderModes() {
  hideTooltip();
  const links = MODE_NAMES.map((name, i) => {
    const classes = ['game-mode__link'];
    if (i === mode) classes.push('game-mode__link--active');
    if (!modesWithPlays.includes(i)) classes.push('game-mode__link--empty');
    return `<a class="${classes.join(' ')}" href="#" data-mode="${i}" data-tooltip="${escapeHtml(name)}" aria-label="${escapeHtml(name)}"${i === mode ? ' aria-current="page"' : ''}><span class="mode-icon mode-icon--${RULESETS[i]}" aria-hidden="true"></span></a>`;
  }).join('');

  for (const id of ['modes', 'modesMobile']) $(id).innerHTML = links;
}

for (const id of ['modes', 'modesMobile']) {
  $(id).addEventListener('click', (e) => {
    const link = e.target.closest('[data-mode]');
    if (!link) return;
    e.preventDefault();
    mode = Number(link.dataset.mode);
    // A different mode is a different set of lists; carrying an expansion across would ask
    // for 200 rows of a mode that has three.
    resetPaging();
    renderModes();
    loadProfile();
    refreshScoreList();
  });
}

/* ----------------------------------------------------------- detail block */

/**
 * osu-web's three figures under the chart: Medals, pp, and Total Play Time. The medal count
 * is the whole profile's, as osu!'s is, so it does not move when the mode tab does.
 */
function renderStats(next, medalTotal, imported) {
  stats = next;
  $('medalTotal').textContent = fmt(medalTotal ?? 0);
  $('totalPp').textContent = fmtPp(stats.totalPp);
  /*
   * The bonus half of the tooltip says where the number came from, because it may not have
   * been earned here. Bonus pp is awarded for how many distinct ranked beatmaps an account
   * has ever played, which is a fact about a whole play history -- so a profile holding
   * imported best performances borrows osu!'s figure rather than showing the bonus for the
   * two hundred maps it happens to hold. A borrowed number has to admit it.
   */
  const maps = { n: fmt(stats.distinctRankedBeatmaps) };
  const bonus = stats.bonusPpBorrowed
    ? t('stats.bonusBorrowed', {
        pp: fmtPp(stats.bonusPp),
      }) +
      (imported?.osuTotalPp
        ? t('stats.bonusBorrowedThere', {
            pp: fmtPp(imported.osuTotalPp),
          })
        : '')
    : stats.distinctRankedBeatmaps === 1
      ? t('stats.bonusOneMap', {
          pp: fmtPp(stats.bonusPp),
          ...maps,
        })
      : t('stats.bonusMaps', {
          pp: fmtPp(stats.bonusPp),
          ...maps,
        });
  $('totalPp').title = t('stats.ppTitle', {
    pp: fmtPp(stats.weightedPp),
    bonus,
  });
  // The Scores view's own copy, beside the profile's name.
  $('scoreListPp').textContent = `${fmtPp(stats.totalPp)} pp`;
  $('scoreListPp').title = $('totalPp').title;
  // Show more details' Solo Play card: pp and Medals beside each other.
  $('v2Pp').textContent = $('totalPp').textContent;
  $('v2Pp').title = $('totalPp').title;
  $('v2Medals').textContent = $('medalTotal').textContent;

  const playTime = playTimeStrings(stats.playTime);
  $('playTime').textContent = playTime.value;
  $('playTime').title = playTime.title;

  renderGradeCounts();

  /*
   * osu-web's stats box (stats.tsx), minus play time, which it also leaves out: Total Play Time
   * is under the chart. Show more details has no row under its chart, so its box has play time
   * as a row of its own, after the play count. Replays watched is the linked osu! account's
   * count, which nothing played here changes, and a dash without one.
   */
  const replaysWatched = Number(settings?.linkedUserId) > 0 && settings.profileLinks?.replaysWatched !== ''
    ? settings.linkedProfile?.replaysWatchedByOthers
    : null;
  const entries = (withPlayTime) => [
    [t('stats.rankedScore'), fmt(stats.rankedScore)],
    [t('stats.hitAccuracy'), pct(stats.accuracy)],
    [t('stats.playCount'), fmt(stats.playcount)],
    ...(withPlayTime ? [[t('page.totalPlayTime'), `<span title="${escapeHtml(playTime.title)}">${escapeHtml(playTime.value)}</span>`]] : []),
    [t('stats.totalScore'), fmt(stats.totalScore)],
    [t('stats.totalHits'), fmt(stats.totalHits)],
    [t('stats.hitsPerPlay'), fmt(stats.hitsPerPlay)],
    [t('stats.maximumCombo'), `${fmt(stats.maxCombo)}x`],
    [t('stats.replaysWatched'), replaysWatched != null && Number.isFinite(Number(replaysWatched)) ? fmt(replaysWatched) : '-'],
  ];
  const statsBox = (rows) => rows
    .map(
      ([k, v]) => `<div class="profile-stats__entry">
        <dt class="profile-stats__key">${escapeHtml(k)}</dt>
        <dd class="profile-stats__value">${v}</dd>
      </div>`,
    )
    .join('');
  $('profileStats').innerHTML = statsBox(entries(false));
  $('v2Stats').innerHTML = statsBox(entries(true));

  const progress = Math.round((stats.level.progress ?? 0) * 100);
  $('levelFill').style.width = `${progress}%`;
  $('levelText').textContent = `${progress}%`;
  $('levelBadge').innerHTML = levelBadge(stats.level.current);
}

/**
 * osu! shows a global and a country rank. The global one is estimated offline from a
 * data.ppy.sh sample; the country one is not shown at all, because a 10,000-user sample
 * spread over ~200 countries is far too thin to interpolate per country, and a made-up
 * number would be worse than an honest dash.
 */
function renderRank(data) {
  // osu-web's tier colour (issue #30): always in Show more details, and in the first view when Settings asks.
  const rankedTier = data.rank ? rankTier(data.rank.rank, data.rankSource?.players) : null;
  const title = data.rank
    ? (data.rank.dump === 'osu-api'
        ? t('rank.fromOsuApi')
        : t('rank.estimatedFrom', { dump: data.rankSource?.dump ?? data.rank.dump }) +
          (data.rankSource
            ? t('rank.sampleSize', { n: fmt(data.rankSource.sampled) })
            : '')) +
      '. ' +
      t('rank.approximate') +
      // The ladder is release pp; pp from the player's own source is measured against it anyway.
      (data.counting?.ppSource
        ? ` ${data.counting.ppSource.startsWith('rosu-pp ') ? t('rank.fromRework') : t('rank.fromSource')}`
        : '')
    : stats?.totalPp > 0
      ? t('rank.noCurve')
      : t('rank.noPp');
  // Beside the chart, and in Show more details' Solo Play card.
  for (const el of [$('globalRank'), $('v2GlobalRank')]) {
    const tier = el.id === 'v2GlobalRank' || app.config?.rankTiers === true ? rankedTier : null;
    el.classList.toggle('rank-value', tier !== null);
    for (const name of [...el.classList]) if (name.startsWith('rank-value--')) el.classList.remove(name);
    if (tier) el.classList.add(`rank-value--${tier}`);
    if (tier) el.style.setProperty('--colour', `var(--level-tier-${tier})`);
    else el.style.removeProperty('--colour');
    el.textContent = data.rank ? `#${fmt(data.rank.rank)}` : '-';
    el.title = title;
  }
  // The Scores view's copy, left out when there is no rank to give.
  $('scoreListRank').hidden = !data.rank;
  $('scoreListRank').textContent = data.rank ? t('scoreList.rankGlobal', { rank: fmt(data.rank.rank) }) : '';
  $('scoreListRank').title = data.rank ? title : '';

  const country = data.countryRank;
  for (const el of [$('countryRank'), $('v2CountryRank')]) {
    el.textContent = country?.rank ? `#${fmt(country.rank)}` : '-';
    el.title = countryRankTitle(country);
  }
}

/** Where the osu! API is connected, by the names on screen. */
const osuApiPlace = () => `${t('optSettings')} > ${t('settingsPage.tracking')}`;

/** What the country rank is, or how to get one. A shared copy's reader can't do anything about it. */
function countryRankTitle(country) {
  if (!country) return '';
  const name = country.country ? countryName(country.country) : '';
  if (country.rank) return t('countryRank.from', { country: name });
  if (isStatic) return '';
  switch (country.reason) {
    case 'connect': return t('countryRank.connect', { place: osuApiPlace() });
    case 'country': return t('countryRank.needsCountry');
    case 'refused': return t('countryRank.refused', { place: osuApiPlace() });
    case 'pending': return t('countryRank.pending');
    case 'beyond': return t('countryRank.beyond', { country: name });
    case 'unavailable': return t('countryRank.unavailable');
    default: return '';
  }
}

/* ------------------------------------------------------ more details */

/*
 * osu-web's Show more details (`detail.tsx`): which of the two views the stats are drawn in, kept
 * per browser like the cover's, as osu-web keeps it per account (`profile_detail_v2`).
 */
const DETAIL_KEY = 'profileDetailV2';
/** The linked account's Ranked Play and Daily Challenge, as /api/profile last gave them. */
let online = null;
/** The Ranked Play pool picked from mania's key counts, or null for the one osu-web shows first. */
let rankedPool = null;

function renderDetailToggle() {
  const more = localStorage.getItem(DETAIL_KEY) === '1';
  $('detailV1').hidden = more;
  $('detailV2').hidden = !more;
  // Two literal calls, not one chosen by a condition: the i18n check can only see a literal.
  const showLess = t('detail.showLess');
  const showMore = t('detail.showMore');
  const button = $('detailToggle');
  button.classList.toggle('btn-circle--activated', more);
  button.setAttribute('aria-pressed', String(more));
  button.title = more ? showLess : showMore;
  button.setAttribute('aria-label', button.title);
}

$('detailToggle').onclick = () => {
  localStorage.setItem(DETAIL_KEY, localStorage.getItem(DETAIL_KEY) === '1' ? '0' : '1');
  renderDetailToggle();
};

/**
 * Ranked Play and Daily Challenge, in both views: in the first only when Settings asks, as is Country
 * Ranking beside the global rank. Show more details shows them all.
 */
function renderOnline(next) {
  online = next ?? null;
  $('detailBoxes').hidden = app.config?.showOnlineStats !== true;
  $('countryRankBox').hidden = app.config?.showCountryRank === false;
  $('detailBoxes').innerHTML = rankedPlayBox(online) + dailyChallengeBox(online);
  $('v2RankedPlay').innerHTML = rankedPlayCard(online, rankedPool);
  $('v2DailyChallenge').innerHTML = dailyChallengeBig(online);
}

/*
 * The Ranked Play and Daily Challenge popups open above their box, as osu-web's do, and below it
 * when the screen has no room above.
 */
function placeDetailPopup(event) {
  const owner = event.target instanceof Element ? event.target.closest('.detail-popup-owner') : null;
  const popup = owner?.querySelector(':scope > .detail-popup');
  if (!popup || owner.contains(event.relatedTarget)) return;
  popup.style.visibility = 'hidden';
  popup.style.display = 'grid';
  const height = popup.offsetHeight;
  popup.style.removeProperty('display');
  popup.style.removeProperty('visibility');
  owner.classList.toggle('detail-popup-owner--below', owner.getBoundingClientRect().top < height + 8);
}
for (const type of ['mouseover', 'focusin']) document.addEventListener(type, placeDetailPopup);

// Mania's key counts: each is a pool of its own, as on osu-web.
$('v2RankedPlay').addEventListener('click', (event) => {
  const button = event.target instanceof Element ? event.target.closest('[data-ranked-pool]') : null;
  if (!button) return;
  rankedPool = Number(button.getAttribute('data-ranked-pool'));
  renderOnline(online);
  bindCharts($('v2RankedPlay'));
});

/**
 * Says, once, that this profile is not being scored the way osu! would.
 *
 * The individual rows are marked too, but a total on its own gives the reader no reason to
 * go looking at the rows it came from -- so the section that carries the total has to admit
 * it. The wording lives in sections.js; this only decides whether it is on screen.
 */
function renderCountingNote(next) {
  counting = next ?? null;
  // The count goes with it: the play-count sentence is only worth saying once attempts exist.
  const text = countingNoteText(counting && { ...counting, unsubmittedAttempts });
  const note = $('countingNote');

  // Two conditions, and they are not the same one: there is something to warn about, and
  // this profile has not asked to stop being warned. Dismissing hides the sentence only --
  // the affected rows keep their `*`.
  note.hidden = text === '' || settings.showCountingNote === false;
  if (note.hidden) {
    note.innerHTML = '';
    return;
  }

  note.innerHTML = `<div class="counting-note__text">${escapeHtml(text)}</div>
    ${noteActions('dismiss-note')}`;
}

/** The same dismiss/close controls on notes, with an optional text button. */
function noteActions(attribute, textButton = true, extraAction = '') {
  const dismiss = `data-${attribute}`;
  return `<div class="counting-note__actions">${extraAction}${textButton ? `<button type="button" class="counting-note__dismiss" ${dismiss}>${escapeHtml(t('common.dontShowAgain'))}</button>` : ''}
    <button type="button" class="counting-note__close" ${dismiss} aria-label="${escapeHtml(t('common.dontShowThisAgain'))}">&times;</button>
  </div>`;
}

/*
 * The one-time note, on an install from before star ratings were hidden, that they are and
 * where to turn them back on (dotnet/App/ProfileWrites.cs). Closing it ends it for good, and
 * so does changing the setting.
 */
function renderStarRatingNotice(pending) {
  const note = $('starRatingNotice');
  note.hidden = !pending;
  note.innerHTML = pending
    ? `<div class="counting-note__text">${escapeHtml(t('starRatingNotice.text'))}</div>
    ${noteActions('dismiss-note', false)}`
    : '';
}

function dismissStarRatingNotice() {
  if ($('starRatingNotice').hidden) return;
  renderStarRatingNotice(false);
  // Hidden for this view either way; a failed save only means it returns next load.
  postJson('/api/star-rating-notice', {}).catch(() => {});
}

$('starRatingNotice').onclick = (e) => {
  if (e.target.closest('[data-dismiss-note]')) dismissStarRatingNotice();
};

/*
 * Both controls do the same thing, and permanently: the X is the affordance people reach
 * for, the wording is what makes the consequence explicit. Saved per profile, so it can be
 * turned back on from Settings.
 */
$('countingNote').onclick = async (e) => {
  if (!e.target.closest('[data-dismiss-note]')) return;

  $('countingNote').hidden = true;
  settings = { ...settings, showCountingNote: false };
  try {
    const d = await postJson('/api/settings', { showCountingNote: false }, 'saving that failed');
    settings = d.settings;
  } catch (err) {
    // It is hidden for this view either way; a failed save just means it returns next load.
    toast(err.message);
  }
};

/**
 * An empty Favorite Beatmaps says how to fill it, until the profile says not to: the counting
 * note's shape, with an Import button beside Don't show again. Once there is a favorite the
 * reminder has done its job and steps aside on its own.
 */
function renderFavoritesNote(total) {
  const note = $('favoritesNote');
  note.hidden = total > 0 || settings.showFavoritesHint === false;
  if (note.hidden) {
    note.innerHTML = '';
    return;
  }
  note.innerHTML = `<div class="counting-note__text">
      Favorite a beatmap from the <b>&middot;&middot;&middot;</b> menu on any play in Recent Plays or
      Scores and it appears here. Already have favorites on osu!? Import them from your account.
    </div>
    ${noteActions('dismiss-note', true, '<button type="button" class="counting-note__import" data-import-favorites>Import&hellip;</button>')}`;
}

/* The medals section's note on plays with no maximum combo: its X puts it away for this profile. */
$('medalsNote').onclick = async (e) => {
  if (!e.target.closest('[data-dismiss-note]')) return;

  $('medalsNote').hidden = true;
  settings = { ...settings, showFcUnknownNote: false };
  try {
    const d = await postJson('/api/settings', { showFcUnknownNote: false }, 'saving that failed');
    settings = d.settings;
  } catch (err) {
    toast(err.message);
  }
};

$('favoritesNote').onclick = async (e) => {
  if (e.target.closest('[data-import-favorites]')) {
    openSettings('profile', { section: 'importSection', favoritesOnly: true });
    return;
  }
  if (!e.target.closest('[data-dismiss-note]')) return;

  $('favoritesNote').hidden = true;
  settings = { ...settings, showFavoritesHint: false };
  try {
    const d = await postJson('/api/settings', { showFavoritesHint: false }, 'saving that failed');
    settings = d.settings;
  } catch (err) {
    toast(err.message);
  }
};

/**
 * How osu!stable reaches this page, said once where it matters.
 *
 * Both facts were measured on a real stable install (roadmap 5.12), and neither is something
 * this app can do anything about: stable writes the replay only when the results screen is
 * left, so a score appears seconds after the play rather than at the moment it ends; and it
 * keeps no usable record of a play that was quit, failed or retried, so those are not counted
 * at all. lazer has neither limitation, so the note is shown only where stable was found.
 *
 * McOsu has the second limitation too, worse: it keeps nothing at all of a play it did not
 * save. So a McOsu install gets its own paragraph in the same note, and one dismissal covers
 * both -- they are the same news about the same kind of play.
 */
function renderStableNote() {
  const paragraphs = [
    // While osu!stable is read as it runs, its fails, quits and retries are tracked: only the first sentence stands.
    ...(installKinds.includes('stable') ? [app.config?.readStableMemory !== false && stableReading !== 'unsupported' ? t('stableNote.reading') : t('stableNote.text')] : []),
    ...(installKinds.includes('mcosu') ? [t('mcosuNote.text')] : []),
  ];
  const show = paragraphs.length > 0 && settings.showStableNote !== false;
  for (const note of document.querySelectorAll('[data-stable-note]')) {
    note.hidden = !show;
    if (!show) {
      note.innerHTML = '';
      continue;
    }
    note.innerHTML = `<div class="counting-note__text">${paragraphs.join('<br><br>')}</div>
      ${noteActions('dismiss-stable')}`;
  }
}

document.addEventListener('click', async (e) => {
  if (!e.target.closest('[data-dismiss-stable]')) return;

  settings = { ...settings, showStableNote: false };
  renderStableNote();
  try {
    const d = await postJson('/api/settings', { showStableNote: false }, 'saving that failed');
    settings = d.settings;
  } catch (err) {
    toast(err.message);
  }
});

/* ------------------------------------------------------------------ data */

/** Which loadProfile is the latest: an older one's answer must not be drawn over a newer one's. */
let profileLoads = 0;

async function loadProfile() {
  const mine = ++profileLoads;
  const query = new URLSearchParams({ mode: String(mode) });
  for (const section of PAGED) query.set(section, String(shown[section]));
  const data = await (await fetch(`/api/profile?${query}`)).json();
  // A switch of profile or mode since this was asked: the later answer is the one to show.
  if (mine !== profileLoads) return;

  // A profile that has never been paged has no totals; fall back to what arrived, so the
  // page still renders against an older server.
  const totals = data.totals ?? {};
  const totalFor = (section, list) => totals[section] ?? list.length;

  renderStats(data.stats, data.medalTotal, data.imported);
  // The banner is drawn by loadState, with the profile it belongs to: drawn here, it could be the
  // previous profile's, since the two load side by side (issue #34).
  renderCoverToggle();
  renderDetailToggle();

  renderRank(data);
  renderOnline(data.online);

  // osu-web charts global rank; fall back to pp when no rank curve exists for this mode.
  const rankPoints = (data.rankHistory ?? []).filter((p) => p.rank != null);
  // Match the Created/Joined date shown in Profile links, including an edited date.
  const linked = Number(settings.linkedUserId) > 0;
  const createdOrJoined = settings.profileLinks?.joinDate ??
    (linked ? settings.linkedProfile?.joinDate : profile?.createdAt);
  const rankStartAt = createdOrJoined
    ? (typeof createdOrJoined === 'number'
      ? createdOrJoined
      : Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(createdOrJoined)
        ? `${createdOrJoined}T12:00:00`
        : createdOrJoined))
    : null;
  const detailChart = rankPoints.length
    ? rankChart(rankPoints, { startAt: Number.isFinite(rankStartAt) ? rankStartAt : null })
    : ppChart(
        data.ppHistory,
        data.stats.playcount > 0 ? t('chart.noRankedPlays') : t('chart.unranked'),
      );
  $('ppChart').innerHTML = detailChart;
  $('v2Chart').innerHTML = detailChart;

  $('recentActivity').innerHTML =
    activityList(data.events) +
    showMore('events', data.events.length, shown.events, totalFor('events', data.events), settings.showMoreAll);

  renderCountingNote(data.counting);
  renderMedals(data.medals, mode, {
    showNote: settings.showFcUnknownNote !== false,
    profileId: data.profileId ?? profile?.id ?? null,
  });

  // Held for the menu's Move up / Move down and for drag reordering, both of which work in
  // terms of positions in this list.
  pinnedIds = (data.pinned ?? []).map((p) => p.id);
  $('pinnedCount').textContent = fmt(pinnedIds.length);
  // Settings -> how score rows look: star rating, judgements and backgrounds, all off by default.
  const looks = rowLooks(app.config);
  // Nothing pinned leaves the space empty, as osu! does, rather than explaining itself.
  $('pinnedPlays').innerHTML = playList(data.pinned, {
    actions: true,
    reorderable: true,
    ...looks,
    empty: '',
  });

  const topTotal = totalFor('top', data.top);
  $('topCount').textContent = fmt(topTotal);
  $('topRanks').innerHTML =
    playList(data.top, {
      showWeight: true,
      actions: true,
      ...looks,
      empty:
        settings.includeUnrankedMods || settings.includeUnrankedMaps?.length
          ? t('empty.noPpPlays')
          : t('empty.noRankedPlays'),
    }) + showMore('top', data.top.length, shown.top, topTotal, settings.showMoreAll);

  // osu!'s First Place Ranks: the beatmaps held at #1 on its leaderboards (roadmap 5.87).
  const firstsTotal = totalFor('firsts', data.firsts ?? []);
  $('firstsCount').textContent = fmt(firstsTotal);
  $('firstPlaces').innerHTML =
    // None leaves the space empty, as Pinned Scores does.
    playList(data.firsts ?? [], { actions: true, ...looks, empty: '' }) +
    showMore('firsts', (data.firsts ?? []).length, shown.firsts, firstsTotal, settings.showMoreAll);

  const chart = playHistoryChart(data.monthlyPlaycounts);
  $('playcountChart').innerHTML = chart;
  $('playcountChart').hidden = chart === '';

  const mostPlayedTotal = totalFor('mostPlayed', data.mostPlayed);
  $('mostPlayedCount').textContent = fmt(mostPlayedTotal);
  $('mostPlayed').innerHTML =
    beatmapPlaycountList(data.mostPlayed, mode) +
    showMore('mostPlayed', data.mostPlayed.length, shown.mostPlayed, mostPlayedTotal, settings.showMoreAll);

  const recentTotal = totalFor('recent', data.recent);
  const recentRepresented = data.recent.reduce((total, row) => {
    if (row.kind !== 'incomplete') return total + 1;
    return total + (row.ids?.length || row.attempts || 1);
  }, 0);
  $('recentCount').textContent = fmt(recentTotal);
  $('recentPlays').innerHTML =
    playList(data.recent, {
      actions: true,
      ...looks,
      empty: t('empty.goSetAPlay'),
    }) + showMore('recent', data.recent.length, shown.recent, recentTotal, settings.showMoreAll, recentRepresented);

  // Favorite Beatmaps. An empty list is just the heading and its 0, as on osu!.
  favoriteSetIds = new Set(data.favoriteIds ?? []);
  const favoritesTotal = totalFor('favorites', data.favorites ?? []);
  $('favoriteCount').textContent = fmt(favoritesTotal);
  favoriteCount = favoritesTotal;
  renderFavoritesClear();
  const mapped = Array.isArray(data.mapped) ? data.mapped : [];
  setPopupCards([...(data.favorites ?? []), ...mapped.flatMap((m) => m.items ?? [])]);
  $('favoriteBeatmaps').innerHTML =
    favoriteList(data.favorites) +
    showMore('favorites', (data.favorites ?? []).length, shown.favorites, favoritesTotal, settings.showMoreAll);
  renderFavoritesNote(favoritesTotal);
  // The linked account's own beatmapsets (#64): each list that has any, under its count.
  $('mappedBeatmaps').innerHTML = mapped
    .filter((m) => MAPPED_KINDS.includes(m.kind))
    .map((m) => {
      const section = `mapped_${m.kind}`;
      return `<h3 class="title title--sub"><span>${escapeHtml(mappedTitle(m.kind))}</span><span class="title__count">${fmt(m.count)}</span></h3>` +
        favoriteList(m.items, favoriteSetIds) +
        showMore(section, (m.items ?? []).length, shown[section], m.count, settings.showMoreAll);
    })
    .join('');
  // The redraw replaced the playing card with one showing play; give it back its state. If
  // the card is gone the clip plays on, as osu!'s does, with the bar still in charge of it.
  syncPlayers();

  // Every render above replaced markup wholesale, which discards the nodes any previous
  // hover listener was attached to. Re-arming here rather than per chart keeps it to one
  // call that cannot be forgotten when a chart moves.
  bindCharts(document);
}

/** osu-web's title for each of a mapper's lists. Literal keys, which the i18n check can see. */
function mappedTitle(kind) {
  switch (kind) {
    case 'ranked': return t('heading.rankedBeatmaps');
    case 'loved': return t('heading.lovedBeatmaps');
    case 'guest': return t('heading.guestBeatmaps');
    case 'pending': return t('heading.pendingBeatmaps');
    case 'graveyard': return t('heading.graveyardBeatmaps');
    default: return t('heading.nominatedBeatmaps');
  }
}

/**
 * Another profile is now the one shown, by a switch here, in another tab, or a delete: the page is
 * left as a reload would leave it, with nothing kept from the one before (issue #34). Ids are never
 * reused, so a different id is a different profile.
 */
function profileChanged(s) {
  // Its own ruleset and first pages, as a reload opens it.
  mode = s.defaultMode ?? 0;
  for (const section of PAGED) shown[section] = firstPage(section);
  // A me! draft was the previous profile's: saved now, it would land in this one.
  if (editingAbout) closeAboutEditor();
  scoreListProfileChanged();
  void loadProfile();
}

async function loadState() {
  const s = await (await fetch('/api/state')).json();
  const previousId = profile?.id ?? null;
  profile = s.profile;
  profiles = s.profiles ?? [];
  settings = s.settings ?? {};
  renderProfileLinks(s.linkedProfile ?? settings.linkedProfile, settings.linkedUserId);
  renderProfileSocialCounts();
  stableReading = s.stableReading ?? null;
  renderStableReading();
  if (previousId !== null && previousId !== profile?.id) profileChanged(s);
  renderProfileHue();
  staleScores = s.staleScores ?? 0;
  ppCalculator = s.ppCalculator ?? ppCalculator;
  setNoPpMods(ppCalculator.noPp);
  setRosuReworks(ppCalculator.reworks, ppCalculator.rework);
  setManualMods(s.manualEntry);
  setClassicDefault(settings.ppCalcClassic === true, savePpCalcClassic);
  renderPpCalculator();
  hiddenScoreCount = s.hiddenScores ?? 0;
  declinedPlayCount = s.declinedPlays ?? 0;
  renderSettingsNav();
  unsubmittedAttempts = s.unsubmittedAttempts ?? 0;
  sharing = s.sharing ?? sharing;
  modesWithPlays = s.modesWithPlays ?? [];
  welcomeOffered = Boolean(s.welcome);
  renderStarRatingNotice(Boolean(s.starRatingNotice));
  refreshOpenProfiles();

  app = s.app ?? app;
  if (!isStatic && hueSettingPicked === undefined && !profileEditOpen()) void keepOfflinePage();
  setPpDecimals(app.config?.ppDecimals);
  applyCoverLook(coverLook(app.config));
  // The app's own answer, which outranks what this browser remembered. Not awaited: the
  // rest of this render is in the language already on screen, and a change re-runs it.
  void applyConfigLanguage();
  applyConfigOriginalMetadata();
  applyConfigFont(app.config);
  applyStickySectionTabs(app.config);
  applyTweaks(app.config?.tweaks);
  checkInstalledTorus();
  $('footerVersion').textContent = app.version
    ? `osu! local profiles v${app.version}`
    : 'osu! local profiles';
  if (isStatic) {
    $('footerVersion').textContent += t('footer.copyAsOf', {
      date: shortDate(Date.parse(snapshot.exportedAt)),
    });
  }
  renderUpdate();

  renderLazerScoring();
  installKinds = s.installs.map((i) => i.kind);
  clientsWithOwnMods = s.clientsWithOwnMods ?? [];
  renderStableNote();
  // osu!'s development client is a lazer of its own, and says which (roadmap 5.68). Several folders
  // of one client are counted rather than repeated (issue #35).
  const names = s.installs.map((i) => (i.development ? `${i.kind} (${t('folders.development')})` : i.kind));
  const kinds =
    [...new Set(names)]
      .map((name) => {
        const count = names.filter((n) => n === name).length;
        return count > 1 ? `${name} ×${count}` : name;
      })
      .join(' + ') || t('menu.noClientFound');
  const session = { name: s.profile.name, kinds, n: s.scoresThisSession };
  filterNarrowing = Boolean(s.filterNarrowing);
  playsFiltered = s.playsFiltered ?? 0;
  playsRefused = s.playsRefused ?? 0;
  $('trackingInfo').textContent =
    plural(
      s.scoresThisSession,
      () => t('menu.watchingOne', session),
      () => tOwn('menu.watchingFew', session),
      () => t('menu.watchingMany', session),
    ) +
    // Only when there are any: a filter that is declining plays, or a replay taken for someone
    // else's, is the explanation for a score that never appeared, and it should not have to be
    // gone looking for.
    (playsFiltered > 0
      ? t('menu.filteredOut', { n: playsFiltered })
      : '') +
    (playsRefused > 0
      ? t('menu.notTracked', { n: playsRefused })
      : '');

  renderFilterMenu();

  setTracking(s.tracking);
  renderIndexing(s.indexing);
  renderImporting(s.importing);
  renderOsuImport(s.osuImport);
  renderIdentity();
  renderCover();
  // Never clobber what is being typed: a 15-second poll must not swallow a draft.
  if (!editingAbout) renderAbout();
  applySectionOrder();

  if (!window.__modeInit) {
    window.__modeInit = true;
    mode = s.defaultMode ?? 0;
  }
  renderModes();
  // The page asked for on arrival: the Scores view, once the profile's setup of it is known.
  if (!window.__viewInit) {
    window.__viewInit = true;
    showView(viewFromAddress(), { push: false });
  }
}

/** The profile whose linked osu! details this page has already checked for age, so it asks once. */
let linkedDetailsChecked = null;

/**
 * A linked profile's public osu! details, fetched when there are none or they are over a day old
 * (the server decides, so several tabs still make one request). Nothing is shown while it runs.
 */
async function refreshLinkedDetails() {
  if (isStatic || !profile || linkedDetailsChecked === profile.id) return;
  linkedDetailsChecked = profile.id;
  try {
    const d = await postJson('/api/identity', { action: 'refresh-profile', auto: true }, 'could not refresh profile details');
    if (!d.fetched) return;
    await loadState();
    // The rank chart starts at the date the account joined, which has just arrived.
    await loadProfile();
  } catch {
    // Offline, or osu! unreachable: the band keeps what it has, and the next start tries again.
  }
}

/** osu-web's profile-page/links.tsx, from the linked account's public details and this profile's edits. */
function renderProfileLinks(user, linkedUserId = 0) {
  const root = $('profileLinks');
  if (!root) return;
  const custom = settings.profileLinks ?? {};
  const linked = Number(linkedUserId) > 0;
  user = linked && user && typeof user === 'object' ? { ...user } : {};
  if (linked) void refreshLinkedDetails();
  // An edited field replaces osu!'s; an empty one hides it.
  for (const key of ['location', 'interests', 'occupation', 'twitter', 'discord', 'website']) {
    if (Object.hasOwn(custom, key)) user[key] = custom[key];
  }
  const shown = (key) => custom[key] !== '';

  const item = (icon, label, value, href = null, { copy = false } = {}) => {
    if (value == null || String(value).trim() === '') return '';
    const content = href
      ? `<a class="profile-links__value profile-links__value--link" href="${escapeHtml(href)}" target="_blank" rel="noreferrer noopener">${escapeHtml(value)}</a>`
      : copy
        ? `<button type="button" class="profile-links__value profile-links__value--link profile-links__value--copy" data-copy-text="${escapeHtml(value)}" data-tooltip="${escapeHtml(t('profileLinks.clickToCopy'))}" data-tooltip-placement="bottom">${escapeHtml(value)}</button>`
        : `<span class="profile-links__value">${escapeHtml(value)}</span>`;
    return `<div class="profile-links__item"><span class="profile-links__icon" title="${escapeHtml(label)}">${FA_PROFILE_LINK_ICONS[icon]}</span>${content}</div>`;
  };
  // osu-web's sentences: the value sits where its placeholder is, wherever the language puts it.
  const sentence = (text, value) => {
    const [before, after = ''] = text.split('\u0000');
    return `<div class="profile-links__item">${escapeHtml(before)}${value}${escapeHtml(after)}</div>`;
  };
  const valueSpan = (text, title = '') =>
    `<span class="profile-links__value"${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(text)}</span>`;
  const counted = (count, one, few, many) => {
    const n = Number(count);
    const form = new Intl.PluralRules(currentLocale()).select(n);
    const text = form === 'one' ? one : form === 'few' ? (few ?? many) : many;
    return text.replace('{count}', n.toLocaleString(currentLocale()));
  };
  const countLink = (count, href, pattern, one, few, many) => {
    if (count == null || !Number.isFinite(Number(count))) return '';
    const link = `<a class="profile-links__value profile-links__value--link" href="${escapeHtml(href)}" target="_blank" rel="noreferrer noopener">${escapeHtml(counted(count, one, few, many))}</a>`;
    return sentence(pattern, link);
  };
  const calendarDate = (value) => {
    if (!value) return null;
    // A date input stores a calendar day, not an instant: read it at noon so every time zone keeps the day.
    const parsed = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00` : value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  };

  // Joined: osu!'s date, or the one written in Edit profile. An unlinked profile says when it was made.
  let joined = '';
  const joinDate = calendarDate(custom.joinDate ?? (linked ? user.joinDate : profile?.createdAt && new Date(profile.createdAt).toISOString()));
  if (custom.joinDate !== '' && joinDate) {
    const month = joinDate.toLocaleDateString(currentLocale(), { year: 'numeric', month: 'long' });
    if (!linked) joined = sentence(t('profileLinks.createdAt', { date: '\u0000' }), valueSpan(month, joinDate.toLocaleDateString(currentLocale())));
    else if (joinDate < new Date(Date.UTC(2008, 0, 1))) joined = sentence(t('profileLinks.firstMembers'), '');
    else joined = sentence(t('profileLinks.joinedAt', { date: '\u0000' }), valueSpan(month, joinDate.toLocaleDateString(currentLocale())));
  }

  // Last seen: "Currently online" only while osu!'s answer is minutes old, as osu-web shows it live.
  let lastSeen = '';
  if (linked && shown('lastVisit')) {
    const fetchedAt = Number(user.fetchedAt) || 0;
    const fresh = Date.now() - fetchedAt < 10 * 60_000;
    const visit = Date.parse(user.lastVisit ?? '') || (user.isOnline && fetchedAt ? fetchedAt : NaN);
    if (user.isOnline && fresh) lastSeen = sentence(t('profileLinks.online'), '');
    else if (Number.isFinite(visit)) lastSeen = sentence(t('profileLinks.lastVisit', { date: '\u0000' }), valueSpan(timeAgo(visit), fullDate(visit)));
  }

  const legacyDevices = custom.playstyle ? custom.playstyle.split(/,\s*/).map((value) => value.toLowerCase()) : null;
  const devices = settings.profileDevices ?? legacyDevices ?? (linked ? user.playstyle : null);
  const deviceNames = {
    mouse: t('profileLinks.deviceMouse'),
    keyboard: t('profileLinks.deviceKeyboard'),
    tablet: t('profileLinks.deviceTablet'),
    touch: t('profileLinks.deviceTouch'),
  };
  const playsWith = Array.isArray(devices) && devices.length
    ? sentence(t('profileLinks.playsWith', { devices: '\u0000' }), valueSpan(devices.map((d) => deviceNames[d] ?? d).join(', ')))
    : '';

  const userId = encodeURIComponent(user.id ?? linkedUserId);
  const rows = [
    [
      joined,
      lastSeen,
      playsWith,
      linked && shown('posts')
        ? countLink(user.postCount, `https://osu.ppy.sh/users/${userId}/posts`, t('profileLinks.postCount', { link: '\u0000' }),
          t('profileLinks.postCountOne'), tOwn('profileLinks.postCountFew'), t('profileLinks.postCountMany'))
        : '',
      linked && shown('comments')
        ? countLink(user.commentsCount, `https://osu.ppy.sh/comments?user_id=${userId}`, t('profileLinks.commentsCount', { link: '\u0000' }),
          t('profileLinks.commentsCountOne'), tOwn('profileLinks.commentsCountFew'), t('profileLinks.commentsCountMany'))
        : '',
    ],
    [
      item('mapMarker', t('profileLinks.location'), user.location),
      item('heart', t('profileLinks.interests'), user.interests),
      item('suitcase', t('profileLinks.occupation'), user.occupation),
    ],
    [
      item('twitter', t('profileLinks.twitter'), user.twitter ? `@${user.twitter}` : '', user.twitter ? `https://twitter.com/${encodeURIComponent(user.twitter)}` : null),
      item('discord', t('profileLinks.discord'), user.discord, null, { copy: true }),
      item('link', t('profileLinks.website'), user.website?.replace(/^https?:\/\//, ''), user.website ? (/^https?:\/\//i.test(user.website) ? user.website : `https://${user.website}`) : null),
    ],
  ].map((row) => row.filter(Boolean)).filter((row) => row.length);

  const tagline = profile?.tagline
    ? `<div class="profile-links__tagline profile-info__tagline">${escapeHtml(profile.tagline)}</div>`
    : '';
  const edit = !isStatic
    ? `<div class="profile-links__edit"><button class="btn-circle btn-circle--page-toggle" id="profileLinksEdit" type="button" title="${escapeHtml(t('profileEdit.editProfile'))}" aria-label="${escapeHtml(t('profileEdit.editProfile'))}">${FA_PENCIL}</button></div>`
    : '';
  if (tagline) {
    if (rows.length) rows[0].push(tagline);
    else rows.push([tagline]);
  }
  root.innerHTML = `${rows.map((row, index) => `<div class="profile-links__row profile-links__row--${index}">${row.join('')}</div>`).join('')}${edit}`;
  root.hidden = isStatic && !tagline && rows.length === 0;
  $('profileLinksEdit')?.addEventListener('click', () => openSettings('profile', { section: 'profileEdit' }));
  root.querySelectorAll('.profile-links__value--copy').forEach((btn) => {
    const resetTooltip = () => {
      btn.dataset.tooltip = t('profileLinks.clickToCopy');
    };
    btn.addEventListener('click', async () => {
      const text = btn.getAttribute('data-copy-text') ?? '';
      if (!text) return;
      try {
        await writeText(text);
        btn.dataset.tooltip = t('profileLinks.copiedToClipboard');
        showTooltip(btn);
      } catch {
        /* ignore */
      }
    });
    btn.addEventListener('mouseleave', resetTooltip);
    btn.addEventListener('blur', resetTooltip);
  });
}

/* ------------------------------------------------------------------ views */

/*
 * The profile, or Rankings (web/js/score-list.js), from the header's tabs or Best Performance's All scores.
 * Which one is in the address, so a reload and
 * the browser's Back keep it. A shared copy has only the profile.
 */
const viewFromAddress = () => (!isStatic && ['scores', 'rankings'].includes(new URLSearchParams(location.search).get('view')) ? 'rankings' : 'profile');
const rankingTabFromAddress = () => new URLSearchParams(location.search).get('tab') === 'scores' || new URLSearchParams(location.search).get('view') === 'scores' ? 'scores' : 'leaderboard';

function showView(name, { push = true, tab = rankingTabFromAddress() } = {}) {
  const rankings = name === 'rankings' || name === 'scores';
  if (rankings && scoreListOpen()) {
    setRankingTab(name === 'scores' ? 'scores' : tab, { push });
    return;
  }
  if (!rankings && !scoreListOpen()) return;
  if (push) {
    const params = new URLSearchParams(location.search);
    if (rankings) {
      params.set('view', 'rankings');
      params.set('tab', name === 'scores' ? 'scores' : tab);
    }
    else params.delete('view');
    if (!rankings) params.delete('tab');
    const query = params.toString();
    history.pushState(null, '', `${location.pathname}${query ? `?${query}` : ''}`);
  }
  if (rankings) openScoreList(name === 'scores' ? 'scores' : tab);
  else closeScoreList();
  scrollTo(0, 0);
}

document.addEventListener('click', (e) => {
  const link = e.target.closest('[data-view-tab], [data-view-link]');
  if (!link || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
  e.preventDefault();
  showView(link.dataset.viewTab === 'rankings' ? 'rankings' : link.dataset.viewLink === 'scores' ? 'scores' : 'profile');
});
window.addEventListener('popstate', () => showView(viewFromAddress(), { push: false }));

// Score rows' judgements, one width per list, so the mods line up (Settings -> judgements and combo).
watchJudgements();

applyRememberedTweaks();

/** Settings -> Appearance: the section links kept at the top as the page scrolls (#57), off by default. */
function applyStickySectionTabs(config) {
  document.documentElement.classList.toggle('sticky-section-tabs', config?.stickySectionTabs === true);
}

// Their height, so that while they are kept at the top a jump to a section lands below them.
// Hidden, on the Scores page, is 0.
const sectionTabs = document.querySelector('.page-mode');
new ResizeObserver(() =>
  document.documentElement.style.setProperty('--section-tabs-height', `${sectionTabs.offsetHeight}px`),
).observe(sectionTabs);

bindScoreList({
  getMode: () => mode,
  getProfiles: () => profiles,
  getProfile: () => profile,
  getSettings: () => settings,
  setSettings: (next) => {
    settings = next;
  },
  getConfig: () => app.config,
  openScore: (id) => void openScoreCard(id),
  applyToScores: async (action, ids) => {
    try {
      const d = await scoreAction({ action, ids });
      const n = { n: fmt(ids.length) };
      const said = { pin: t('bulk.pinned', n), unpin: t('bulk.unpinned', n), hide: t('bulk.removed', n) }[action];
      toast(withTotalChange(said, d));
    } catch (err) {
      toast(err.message);
    }
    await Promise.all([loadProfile(), loadState()]);
  },
});
// A shared copy changes nothing.
if (isStatic) $('scoreListSelectBtn').hidden = true;
if (isStatic) {
  $('viewTabs').hidden = true;
  $('allScoresLink').hidden = true;
}

/* -------------------------------------------------------------- tracking */

function setTracking(on) {
  tracking = on;
  $('toggle').setAttribute('aria-checked', String(on));
  // With other profiles ticked Track, how many are recording.
  const n = profiles.filter((p) => p.tracking || p.active).length;
  $('tracklabel').textContent = !on
    ? t('score.notTracking')
    : n > 1
      ? plural(n, () => t('score.tracking'), () => tOwn('score.trackingProfilesFew', { n: fmt(n) }), () => t('score.trackingProfiles', { n: fmt(n) }))
      : t('score.tracking');
  $('toggle').title = on ? t('menu.pauseTracking') : t('menu.resumeTracking');
}

$('toggle').onclick = async () => {
  try {
    setTracking((await postJson('/api/tracking', { enabled: !tracking })).tracking);
  } catch (err) {
    toast(err.message);
  }
};

/* ---------------------------------------------------------- beatmap index */

/*
 * The notice for the beatmap index, which runs beside the page. On a first launch the app
 * reads osu!'s whole folder once to match scores to their beatmaps; until it has, a new
 * score cannot be priced, so it is held rather than stored without pp. Without this the
 * page would just look broken: a score set, and nothing appearing.
 *
 * The server decides `visible` -- always on a first run, otherwise only once a routine
 * re-check has taken long enough to be worth mentioning.
 */
let indexShown = false;

function renderIndexing(state) {
  if (!state) return;
  const show = state.active && state.visible;
  $('indexNotice').hidden = !show;
  $('indexNotice').classList.toggle('index-notice--counting', show && state.phase === 'counting');

  if (show) {
    indexShown = true;
    $('indexTitle').textContent = state.firstRun
      ? t('index.finding')
      : t('index.updating');
    const done = state.total > 0 ? Math.min(1, state.scanned / state.total) : 0;
    // The notice is small, so it carries just a number; the sentence is in its tooltip.
    $('indexDetail').textContent =
      state.phase === 'counting' ? fmt(state.total) : `${Math.floor(done * 100)}%`;
    const detail =
      state.phase === 'counting'
        ? t('index.counting', {
            n: fmt(state.total),
          })
        : t('index.progress', {
            percent: Math.floor(done * 100),
            done: fmt(state.scanned),
            total: fmt(state.total),
          });
    $('indexFill').style.setProperty('--fill', state.phase === 'counting' ? '30%' : `${done * 100}%`);
    const waitingCount = { n: fmt(state.waiting) };
    const waiting =
      state.waiting > 0
        ? ` ${plural(
            state.waiting,
            () => t('index.waitingOne', waitingCount),
            () => tOwn('index.waitingFew', waitingCount),
            () => t('index.waitingMany', waitingCount),
          )}`
        : '';
    $('indexNotice').title =
      detail +
      '\n' +
      (state.firstRun
        ? t('index.firstRun')
        : t('index.newBeatmaps')) +
      ' ' +
      t('index.meanwhile') +
      waiting;
    return;
  }

  // It was on screen and has finished: say so once, and show whatever it was holding back.
  if (indexShown && !state.active) {
    indexShown = false;
    toast(
      state.error
        ? t('index.stopped', { error: state.error })
        : t('index.ready') +
          (state.indexed ? t('index.indexedCount', { n: fmt(state.indexed) }) : ''),
    );
    void loadProfile();
  }
}

/* ------------------------------------------------------- import progress */

/*
 * An import of past plays while it runs: in its dialog, and in the cover's corner once the
 * dialog is closed. Closing the dialog only hides it; the import keeps going on the server,
 * which sends how far it has got as `importing`.
 */
let importState = null;
/** Stop pressed on the import under way, so the button waits for it to end. */
let backfillStopping = false;

const importRunning = () => importState?.active === true;

function renderImporting(state) {
  if (!state) return;
  const wasRunning = importRunning();
  importState = state;
  const running = state.active;
  const scanning = state.phase === 'scanning';
  // Each phase has its own bar: the files looked through, then the plays added.
  const [n, of] = scanning ? [state.scanned, state.files ?? 0] : [state.done, state.total];
  // Until the files are counted there is no percentage yet, and the bar sweeps.
  const sweeping = scanning && of === 0;
  const done = of > 0 ? Math.min(1, n / of) : 0;
  const percent = sweeping ? '' : `${Math.floor(done * 100)}%`;
  const text = scanning
    ? t('importing.scanning')
    : t('importing.progress', { done: fmt(state.done), total: fmt(state.total) });

  $('backfillProgress').hidden = !running;
  // In place of the summary and the kinds to tick, which say nothing while it runs.
  $('backfillModal').classList.toggle('backfill-running', running);
  $('backfillProgress').classList.toggle('backfill-progress--scanning', running && sweeping);
  $('backfillProgressText').textContent = text;
  $('backfillProgressPercent').textContent = percent;
  $('backfillProgressFill').style.setProperty('--fill', `${done * 100}%`);

  $('importNotice').hidden = !running || !$('backfillModal').hidden;
  $('importNotice').classList.toggle('index-notice--counting', running && sweeping);
  $('importTitle').textContent = scanning ? t('importing.scanning') : t('importing.title');
  $('importDetail').textContent = percent;
  $('importFill').style.setProperty('--fill', `${done * 100}%`);
  $('importNotice').title = text;

  if (running !== wasRunning) {
    backfillStopping = false;
    renderBackfillButtons();
    // A tall dialog scrolls: keep the bar and the buttons under it in view.
    if (running && !$('backfillModal').hidden) $('backfillConfirm').scrollIntoView({ block: 'nearest' });
  }
}

$('importNotice').onclick = () => openBackfill();

/**
 * Stop a long job (#56): `import`, `recalculation` or `osu-import`. It ends after the play or
 * score in hand and keeps what it did; how it ended arrives the way it always does.
 */
async function stopJob(what, button) {
  if (button) button.disabled = true;
  try {
    await postJson('/api/stop', { what }, 'stop failed');
  } catch (err) {
    toast(err.message);
    if (button) button.disabled = false;
  }
}

/* Every score being recalculated, in the corner, from the `recompute-progress` it sends. */
function renderRecalcNotice(progress) {
  const running = progress !== null && progress.percent < 100;
  $('recalcNotice').hidden = !running;
  if (!running) return;
  $('recalcDetail').textContent = `${progress.percent}%`;
  $('recalcFill').style.setProperty('--fill', `${progress.percent}%`);
}

$('recalcNotice').onclick = () => openSettings('scores', { section: 'ppCalculator' });

/*
 * Profiles -> Import from osu! while it runs: a bar in its section, and in the cover's corner once
 * the section is closed. The import is one request the server carries on with whatever the page
 * does, and it sends how far it has got as `osu-import` (dotnet/App/Http/OsuImportProgress.cs).
 * Each step has its own bar; one that cannot say how much there is sweeps.
 */
let osuImportState = null;

const osuImportRunning = () => osuImportState?.active === true;

function osuImportText(state) {
  switch (state.step) {
    case 'favourites': return t('progress.favourites', { n: fmt(state.done) });
    case 'scores': return t('progress.scores', { mode: MODE_NAMES[state.mode] ?? '' });
    case 'replays': return t('progress.replays');
    case 'pricing': return t('progress.pricing', { done: fmt(state.done), total: fmt(state.total) });
    case 'beatmapsets': return t('progress.beatmapsets');
    default: return t('import.running');
  }
}

/** Whether Import from osu! is on screen: in Profiles, or borrowed by the welcome. */
/** Import from osu! on screen: in the welcome, or on Settings' Profile page while Settings is open. */
const importSectionShowing = () =>
  $('importSection').closest('.backdrop')?.hidden === false &&
  $('importSection').closest('.settings-page')?.hidden !== true;

function renderOsuImport(state) {
  if (!state) return;
  const wasRunning = osuImportRunning();
  osuImportState = state;
  const running = state.active;
  const sweeping = !(state.total > 0);
  const done = sweeping ? 0 : Math.min(1, state.done / state.total);
  const percent = sweeping ? '' : `${Math.floor(done * 100)}%`;
  const text = osuImportText(state);

  $('importProgress').hidden = !running;
  $('importProgress').classList.toggle('backfill-progress--scanning', running && sweeping);
  $('importProgressText').textContent = text;
  $('importProgressPercent').textContent = percent;
  $('importProgressFill').style.setProperty('--fill', `${done * 100}%`);

  $('osuImportNotice').hidden = !running || importSectionShowing();
  $('osuImportNotice').classList.toggle('index-notice--counting', running && sweeping);
  $('osuImportTitle').textContent = state.username
    ? t('osuImport.title', { name: state.username })
    : t('import.running');
  $('osuImportDetail').textContent = percent;
  $('osuImportFill').style.setProperty('--fill', `${done * 100}%`);
  $('osuImportNotice').title = text;

  // Import is held while one runs, from this tab or another.
  if (running !== wasRunning) renderImportNote();
}

$('osuImportNotice').onclick = () => openSettings('profile', { section: 'importSection' });

/* ---------------------------------------------------------- options menu */

function setMenuOpen(open) {
  $('optionsMenu').hidden = !open;
  $('optionsBtn').setAttribute('aria-expanded', String(open));
}

$('optionsBtn').onclick = (e) => {
  e.stopPropagation();
  const open = $('optionsMenu').hidden;
  setQuitMenuOpen(false);
  setMenuOpen(open);
  // Asked each time: Task Manager can turn it off too.
  if (open) void loadStartup();
};

// Clicking anywhere else, or Escape, closes the menu.
document.addEventListener('click', () => setMenuOpen(false));
$('optionsMenu').onclick = (e) => e.stopPropagation();
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('imageCropModal').hidden) return closeImageCrop();
  // The Scores view's Filters, Export or Custom sort first, as any menu.
  if (scoreListPopoverOpen()) return closeScoreListPopovers();
  if (profileEditOpen()) return closeProfileEdit();
  if (!$('tweaksModal').hidden) return closeTweaks();
  // These two open over Import scores: Escape closes the one on top, not both.
  if (!$('scoreLinkModal').hidden) return closeScoreLink();
  if (!$('manualModal').hidden) return closeManual();
  // The score card's own menu closes first; a second Escape closes the card.
  if (!$('scoreModal').hidden && $('playMenu').hidden) closeScoreCard();
  setMenuOpen(false);
  setQuitMenuOpen(false);
  if (!$('profilesModal').hidden) {
    $('profilesModal').hidden = true;
    return;
  }
  if (!$('resetModal').hidden) closeReset();
  if (!$('backfillModal').hidden) closeBackfill();
  // The filter opens over Settings: Escape closes the filter, and Settings stays.
  if (trackingFilterOpen()) return closeTrackingFilter();
  if (ppCalculatorOpen()) closePpCalculator();
  if (!$('settingsModal').hidden) closeSettings();
  if (!$('playMenu').hidden) closePlayMenu();
  if (!$('welcomeModal').hidden) closeWelcome();
  if (!$('updateModal').hidden) closeUpdate();
  if (!$('whatsNewModal').hidden) closeWhatsNew();
});

/* ---------------------------------------------------------- lazer scoring */

/*
 * osu!'s own toggle, in the same place osu! puts it: the options menu, on by default.
 *
 * It picks which of osu!'s two scales every score is read on -- standardised, where a nomod
 * SS is 1,000,000, or the uncapped classic scale. Both are stored per score, so this is a
 * settings change and a redraw, never a recalculation. It moves every score-shaped number:
 * the rows, the card, Total Score, Ranked Score, and the level, which is a function of score.
 */
function renderLazerScoring() {
  $('optLazerScoring').setAttribute('aria-checked', String(settings.scoring !== 'classic'));
}

$('optLazerScoring').onclick = async () => {
  const next = settings.scoring === 'classic' ? 'lazer' : 'classic';
  settings = { ...settings, scoring: next };
  renderLazerScoring();
  try {
    const d = await postJson('/api/settings', { scoring: next }, 'saving that failed');
    settings = d.settings;
    renderLazerScoring();
    await loadProfile();
    toast(next === 'classic' ? t('scoring.classic') : t('scoring.lazer'));
  } catch (err) {
    settings = { ...settings, scoring: next === 'classic' ? 'lazer' : 'classic' };
    renderLazerScoring();
    toast(err.message);
  }
};

/* ------------------------------------------------------- open on start */

/* ----------------------------------------------------------------- update */

/*
 * The button only exists when there is something to install.
 *
 * `available` is the server's verdict, not the page's: it has already compared the versions,
 * confirmed there is a build for this platform, and confirmed this install is one that can
 * be replaced at all -- a source checkout cannot. A failed check leaves `available` false
 * and no button, which is the right outcome for "no network" and for "the repository is
 * private" alike.
 */
function renderUpdate() {
  const u = app.update ?? {};
  $('updateBtn').hidden = !u.available || u.blocked !== null;
  // Which version, on the button itself: a reason to press it, where "Update available" is not.
  if (!$('updateBtn').hidden && u.latestVersion) {
    $('updateBtn').textContent = t('update.button', { version: u.latestVersion });
  }
  $('autoUpdateSetting').checked = app.config?.autoUpdate === true;
  renderNudge();
  renderUpdateNotice();
  if (!$('updateModal').hidden) renderUpdateProgress();
  openUpdateFromLink();
  showWhatsNew();
}

/** Past this many lines, the rest of what changed is left to the changelog. */
const MAX_NOTE_LINES = 12;

/** Where an issue named in the patch notes, `(#4)`, lives (scripts/release-notes.mjs). */
const ISSUES_URL = 'https://github.com/jonathant09/osu-local-profiles/issues/';

/** An issue or pull request a patch-notes line names, linked (GitHub sends an issue link to its pull request). */
const issueLink = (n) => `<a href="${ISSUES_URL}${n}" target="_blank" rel="noreferrer noopener">#${n}</a>`;

/**
 * A version's changes, a line each, newest version first (dotnet/App/Update/Notes.cs). The lines are
 * the CHANGELOG's own, escaped; only its `code` spans, the issues it names as `(#4)`, and the pull
 * requests closing it as `by @name in #17`, become markup.
 */
function notesHtml(notes) {
  let left = MAX_NOTE_LINES;
  let cut = false;
  const out = [];
  for (const n of notes ?? []) {
    const lines = n.highlights.slice(0, Math.max(left, 0));
    left -= lines.length;
    if (lines.length < n.highlights.length) cut = true;
    if (lines.length === 0 && !n.important) continue;
    const important = n.important
      ? `<span class="update-notes__important">${escapeHtml(t('update.important'))}</span>`
      : '';
    const items = lines
      .map((l) => {
        const html = escapeHtml(l)
          .replace(/`([^`]+)`/g, '<code>$1</code>')
          .replace(/\((#\d+(?:, #\d+)*)\)/g, (_, list) => `(${list.replace(/#(\d+)/g, (__, n) => issueLink(n))})`)
          .replace(/( by @[\w-]+(?:(?:, | and )@[\w-]+)* in )(#\d+(?:(?:, | and )#\d+)*)$/, (_, lead, list) =>
            `${lead}${list.replace(/#(\d+)/g, (__, n) => issueLink(n))}`);
        return `<li>${html}</li>`;
      })
      .join('');
    out.push(`<h4>${escapeHtml(n.version)}${important}</h4>${items ? `<ul>${items}</ul>` : ''}`);
  }
  if (cut) out.push(`<p>${escapeHtml(t('update.moreInChangelog'))}</p>`);
  return out.join('');
}

/** The release page and the full changelog, at the version's own entry. */
function updateLinks(releaseUrl, changelogUrl, version) {
  const link = (href, label) =>
    `<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer noopener">${escapeHtml(label)}</a>`;
  const links = [];
  if (releaseUrl) links.push(link(releaseUrl, t('update.releaseNotes')));
  if (changelogUrl) {
    links.push(link(`${changelogUrl}${version ? `#${version.replace(/\./g, '')}` : ''}`, t('update.changelog')));
  }
  return links.join(' &middot; ');
}

/** Set while this page's Restart to update runs, so the live feed does not talk over it. */
let applyingHere = false;

/** The newest release is downloaded, checked and waiting: Restart to update installs it. */
const updateWaiting = (u) => u.ready != null && u.ready === u.latestVersion;

/**
 * How far a download has got, from the live feed (`receivedBytes` of `totalBytes`, dotnet/App/Update/
 * Updater.cs): the line to show, the fraction done, and whether the bar sweeps for want of a size.
 */
function updateDownload(u) {
  const total = u.totalBytes ?? 0;
  const received = u.receivedBytes ?? 0;
  if (!(total > 0)) return { text: t('update.downloading'), done: 0, sweeping: true };
  const done = Math.min(1, received / total);
  const mb = (n) => fmt(n / 1048576, 1);
  return {
    text: done >= 1 ? t('update.checking') : t('update.progress', { done: mb(received), total: mb(total) }),
    done,
    sweeping: false,
  };
}

/*
 * The dialog's bar, its line under the notes, and its buttons: Download, then Restart to update
 * once the build is in, two presses (roadmap 5.66: installed only when asked). From the live
 * feed, so it follows a download started anywhere without anyone having to reopen anything.
 */
function renderUpdateProgress() {
  const u = app.update ?? {};
  const waiting = updateWaiting(u);
  const downloading = Boolean(u.preparing) || (Boolean(u.applying) && u.receivedBytes != null);
  $('updateLater').hidden = waiting && u.installOnQuit;
  $('updateLater').disabled = downloading || applyingHere;

  const d = updateDownload(u);
  $('updateProgress').hidden = !downloading;
  $('updateProgress').classList.toggle('backfill-progress--scanning', downloading && d.sweeping);
  $('updateProgressText').textContent = d.text;
  $('updateProgressPercent').textContent = d.sweeping ? '' : `${Math.floor(d.done * 100)}%`;
  $('updateProgressFill').style.setProperty('--fill', `${d.done * 100}%`);

  if (applyingHere) return;
  $('updateConfirm').textContent = waiting
    ? t('update.restart')
    : downloading
      ? t('update.downloading')
      : t('update.download');
  $('updateConfirm').disabled = downloading;
  let hintText = '';
  if (downloading) hintText = '';
  else if (waiting && u.installOnQuit) hintText = t('update.installsOnQuit', { version: u.ready });
  else if (waiting) hintText = t('update.downloaded', { version: u.ready });
  else if (u.prepareError) hintText = u.prepareError;
  else if (u.metered && app.config?.autoUpdate) hintText = t('update.metered');
  if (hintText) $('updateHint').textContent = hintText;
  else $('updateHint').innerHTML = '&nbsp;';
}

/*
 * The same in the cover's corner, so it can be followed with the dialog closed: the download's
 * bar while it runs, then Restart to update. Clicking its text opens the dialog again.
 */
function renderUpdateNotice() {
  const u = app.update ?? {};
  const waiting = updateWaiting(u);
  const downloading = Boolean(u.preparing) || (Boolean(u.applying) && u.receivedBytes != null);
  const offered = u.available && u.blocked == null;
  $('updateNotice').hidden = !offered || !(downloading || waiting || applyingHere);
  if ($('updateNotice').hidden) return;
  const d = updateDownload(u);
  const version = u.latestVersion ?? '';
  $('updateNoticeTitle').textContent = downloading
    ? t('update.noticeDownloading', { version })
    : t('update.noticeReady', { version });
  $('updateNoticeDetail').textContent = downloading && !d.sweeping ? `${Math.floor(d.done * 100)}%` : '';
  $('updateNoticeBar').hidden = !downloading;
  $('updateNotice').classList.toggle('index-notice--counting', downloading && d.sweeping);
  $('updateNoticeFill').style.setProperty('--fill', `${d.done * 100}%`);
  $('updateNoticeOpen').title = downloading ? d.text : '';
  $('updateNoticeRestart').hidden = !waiting && !applyingHere;
  $('updateNoticeRestart').disabled = applyingHere;
  $('updateNoticeRestart').textContent = applyingHere ? t('update.restarting') : t('update.restart');
}

$('updateNoticeOpen').onclick = () => openUpdate();

/* ----------------------------------------------------- the notice above */

/** Put away on this page at once, before the server has heard. */
let nudgeClosedHere = false;

/*
 * Only for an update that has waited two weeks, or one marked important; the server decides
 * (`nudgeShown`), since what dismissed it last is kept in the database for every tab.
 */
function renderNudge() {
  const u = app.update ?? {};
  const show = !isStatic && !nudgeClosedHere && Boolean(u.nudgeShown) && !$('updateBtn').hidden;
  $('updateNudge').hidden = !show;
  if (!show) return;
  const important = u.nudge === 'important';
  $('updateNudge').classList.toggle('update-nudge--important', important);
  $('updateNudgeText').textContent = important
    ? t('updateNudge.important', { version: u.latestVersion })
    : t('updateNudge.behind', { version: u.latestVersion });
}

$('updateNudgeOpen').onclick = () => openUpdate();
$('updateNudgeClose').onclick = () => {
  nudgeClosedHere = true;
  $('updateNudge').hidden = true;
  postJson('/api/update/dismiss', {}, 'dismissing that failed').catch(() => {});
};

/* ----------------------------------------------- after an update: what changed */

/** Shown once a page load: closing it tells the server, which then stops offering it. */
let whatsNewShown = false;

function showWhatsNew() {
  const w = app.whatsNew;
  if (isStatic || !w || whatsNewShown) return;
  whatsNewShown = true;
  $('whatsNewTitle').textContent = t('whatsNew.title', { version: w.to });
  $('whatsNewNotes').innerHTML = w.notes?.length ? notesHtml(w.notes) : `<p>${escapeHtml(t('whatsNew.noNotes'))}</p>`;
  $('whatsNewLinks').innerHTML = updateLinks(null, app.update?.changelogUrl, w.to);
  $('whatsNewModal').hidden = false;
  $('whatsNewModal').querySelector('.modal').scrollTop = 0;
  $('whatsNewClose').focus({ preventScroll: true });
}

function closeWhatsNew() {
  $('whatsNewModal').hidden = true;
  app = { ...app, whatsNew: null };
  postJson('/api/update/seen', {}, 'saving that failed').catch(() => {});
}

$('whatsNewClose').onclick = closeWhatsNew;

/* ------------------------------------------------------------- auto-update */

/*
 * Settings -> System -> Auto-update. Off by default; on, a new version downloads in the
 * background -- never on a metered connection -- and installs when the app is quit or next
 * starts (roadmap 5.66).
 */
$('autoUpdateSetting').onchange = async () => {
  const next = $('autoUpdateSetting').checked;
  app = { ...app, config: { ...app.config, autoUpdate: next } };
  renderUpdate();
  try {
    const c = await postJson('/api/app-config', { autoUpdate: next }, 'saving that failed');
    app = { ...app, config: c.config };
    renderUpdate();
    settingsHint(next ? t('autoUpdate.on') : t('autoUpdate.off'));
  } catch (err) {
    app = { ...app, config: { ...app.config, autoUpdate: !next } };
    renderUpdate();
    settingsHint(err.message, true);
  }
};

/* -------------------------------------------------------- launch on startup */

/*
 * Settings -> System -> Launch on startup: install-level, off by default (roadmap 5.77). The
 * system's own entry is the answer (dotnet/App/StartWithComputer.cs), so it is asked each time
 * the page opens: Task Manager can turn it off too. Hidden where there is no tray launcher to start.
 */
async function loadStartup() {
  try {
    const r = await fetch('/api/startup');
    if (!r.ok) return;
    const d = await r.json();
    renderStartup(d.available === true, d.enabled === true);
  } catch {
    /* the rows keep what they last showed */
  }
}

/** Both places it can be switched: Settings -> System, and its own row in the Options menu. */
function renderStartup(available, enabled) {
  $('startupRow').hidden = !available;
  $('optStartup').hidden = !available;
  $('startupSetting').checked = enabled;
  $('optStartup').setAttribute('aria-checked', String(enabled));
}

/** From either place. `say` is where the result is told: Settings' status line, or a toast from the menu. */
async function setStartup(next, say) {
  renderStartup(true, next);
  try {
    const d = await postJson('/api/startup', { enabled: next }, 'saving that failed');
    renderStartup(true, d.enabled === true);
    say(d.enabled ? t('startup.on') : t('startup.off'));
  } catch (err) {
    renderStartup(true, !next);
    say(err.message, true);
  }
}

$('startupSetting').onchange = () => void setStartup($('startupSetting').checked, settingsHint);
$('optStartup').onclick = () => void setStartup($('optStartup').getAttribute('aria-checked') !== 'true', toast);

// Once on load as well, so the row is already there the first time the menu opens.
void loadStartup();


/*
 * `?update=1` is where the tray icon's "Update to ..." item lands: straight into the dialog,
 * once the state that says there is an update has arrived. Taken out of the address after, so
 * a reload does not open it again.
 */
function openUpdateFromLink() {
  const params = new URLSearchParams(location.search);
  if (params.get('update') !== '1' || $('updateBtn').hidden) return;
  params.delete('update');
  const query = params.toString();
  history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
  openUpdate();
}

function openUpdate() {
  const u = app.update ?? {};
  $('updateVersions').innerHTML =
    `<b>${escapeHtml(u.currentVersion ?? '?')}</b> &rarr; <b>${escapeHtml(u.latestVersion ?? '?')}</b>`;
  $('updateWhatsNew').innerHTML = notesHtml(u.notes);
  $('updateNotes').innerHTML = updateLinks(u.releaseUrl, u.changelogUrl, u.latestVersion);
  $('updateAuto').hidden = app.config?.autoUpdate === true;
  $('updateHint').innerHTML = '&nbsp;';
  renderUpdateProgress();
  $('updateModal').hidden = false;
  // From the top, with the notes, rather than scrolled down to Cancel by focusing it.
  $('updateModal').querySelector('.modal').scrollTop = 0;
  $('updateCancel').focus({ preventScroll: true });
}

/*
 * When I quit: download now, install at the next quit (or start). The page is told how the
 * download goes on the live feed, which redraws the line under the notes.
 */
$('updateLater').onclick = async () => {
  $('updateLater').disabled = true;
  try {
    await postJson('/api/update/later', {}, 'the download could not start');
    // Shown at once; the live feed takes it from here.
    app = { ...app, update: { ...app.update, preparing: true } };
    renderUpdate();
  } catch (err) {
    $('updateHint').textContent = err.message;
    $('updateLater').disabled = false;
  }
};

const closeUpdate = () => { $('updateModal').hidden = true; };

$('updateBtn').onclick = openUpdate;
$('updateCancel').onclick = closeUpdate;
closeOnBackdrop($('updateModal'), closeUpdate);

/*
 * Download: fetch the build now and let it wait, checked, for Restart to update. Nothing is
 * installed by this press, and not at a quit either unless Auto-update is on.
 */
async function downloadUpdate() {
  $('updateConfirm').disabled = true;
  try {
    await postJson('/api/update/download', {}, 'the download could not start');
    app = { ...app, update: { ...app.update, preparing: true, prepareError: null } };
    renderUpdate();
  } catch (err) {
    $('updateHint').textContent = err.message;
    $('updateConfirm').disabled = false;
  }
}

/*
 * Restart to update: install the build that is waiting and restart into it. The app exits as
 * part of succeeding here, so the request is expected to be the last one this page ever makes:
 * a dropped connection after a 200 is the update working, not failing. From the cover's notice
 * the dialog is closed, so what happens is said as a toast.
 */
async function restartToUpdate() {
  applyingHere = true;
  $('updateConfirm').disabled = true;
  $('updateConfirm').textContent = t('update.restarting');
  $('updateLater').disabled = true;
  $('updateHint').innerHTML = '&nbsp;';
  renderUpdateNotice();
  try {
    const d = await postJson('/api/update/apply', {}, 'the update failed');
    const said = `${d.message} ${t('update.startYourself')}`;
    $('updateHint').textContent = said;
    if ($('updateModal').hidden) toast(said);
  } catch (err) {
    applyingHere = false;
    $('updateHint').textContent = err.message;
    if ($('updateModal').hidden) toast(err.message);
    renderUpdate();
    renderUpdateProgress();
  }
}

$('updateConfirm').onclick = () => (updateWaiting(app.update ?? {}) ? restartToUpdate() : downloadUpdate());
$('updateNoticeRestart').onclick = () => restartToUpdate();

/* ------------------------------------------------------------------- quit */

/** Set once this page has stopped the app, so nothing reconnects to a port nobody holds. */
let quitHere = false;

/**
 * Say the app is not running: `byThisPage` after Quit here, otherwise because the stream
 * dropped -- quit from its tray icon, or on its way back from an update.
 */
function showStopped(byThisPage) {
  $('stoppedTitle').textContent = byThisPage
    ? t('quit.stopped')
    : t('quit.notRunning');
  $('stoppedText').textContent = byThisPage
    ? t('quit.trackingOff')
    : t('quit.picksUp');
  $('stoppedNotice').hidden = false;
}

/** Where else the app can be stopped from, so Quit's tooltip is also how to find it. */
function quitTitle() {
  if (app.launcher !== 'tray') {
    return t('quit.titleNoTray');
  }
  const where =
    app.platform === 'darwin'
      ? t('quit.menuBar')
      : t('quit.systemTray');
  return t('quit.titleTray', { where });
}

/*
 * The pill opens Restart and Quit (issue #43): opening the menu is the asking, so either is one
 * press. Restart is only there when what started the app starts it again (`app.restarts`).
 */
function setQuitMenuOpen(open) {
  $('quitMenu').hidden = !open;
  $('quitBtn').setAttribute('aria-expanded', String(open));
}

$('quitBtn').onclick = (e) => {
  e.stopPropagation();
  const open = $('quitMenu').hidden;
  setMenuOpen(false);
  setLanguageMenuOpen(false);
  $('quitRestart').hidden = !app.restarts;
  setQuitMenuOpen(open);
};

document.addEventListener('click', () => setQuitMenuOpen(false));
// The language button keeps its click to itself, so it closes this menu on its own.
$('langBtn').addEventListener('click', () => setQuitMenuOpen(false));
$('quitMenu').onclick = (e) => e.stopPropagation();

$('quitConfirm').onmouseenter = () => {
  $('quitConfirm').title = quitTitle();
};

$('quitConfirm').onclick = async () => {
  setQuitMenuOpen(false);
  $('quitBtn').disabled = true;
  try {
    await postJson('/api/quit', {}, 'the app did not stop');
    quitHere = true;
    closeEvents();
    showStopped(true);
  } catch (err) {
    toast(err.message);
    $('quitBtn').disabled = false;
  }
};

$('quitRestart').onclick = async () => {
  setQuitMenuOpen(false);
  $('quitBtn').disabled = true;
  try {
    const before = await (await fetch('/api/app')).json();
    await postJson('/api/restart', {}, t('quit.restartFailed'));
    // The stream drops while it is away: this page says why, and reloads once it is back.
    quitHere = true;
    closeEvents();
    toast(t('quit.restarting'));
    await reloadWhenRestarted(before.pid, () => {
      quitHere = false;
      showStopped(false);
      openEvents();
    });
  } catch (err) {
    toast(err.message);
  } finally {
    $('quitBtn').disabled = false;
  }
};

/* ------------------------------------------------------------------ share */

/*
 * Two ways to hand this profile to someone else.
 *
 * 1. A web page: this page as one .html file that works like it -- show more, the mode
 *    tabs, View Details -- built by share-copy.js, and fit to put online as it is.
 * 2. A PNG, rendered by a browser that is already installed.
 *
 * The live page is never served to anyone else: it can reset and delete profiles, and none
 * of that asks who is calling.
 */

/**
 * `?export=1` is the same page with its controls hidden. The screenshot endpoint loads it,
 * and so does anyone who just wants to look without the affordances getting in the way.
 */
function applyExportMode() {
  if (new URLSearchParams(location.search).get('export') !== '1') return;
  document.body.classList.add('export-mode');
  // GitHub Pages' auto-update builds the page's copy here, in a browser no one sees (Screenshot.ShareCopy).
  window.buildShareCopy = () => buildInteractiveHtml();
}

/** Hand the browser a file to save, without going near the server. */
const safeName = () =>
  `${(profile?.name ?? 'profile').replace(/[^\w.-]+/g, '-')}-${new Date().toISOString().slice(0, 10)}`;

/** Settings -> Share & export says how it went in the dialog's status line. */
const shareHint = (message, isError) => settingsHint(message, isError);

/** Settings -> Share & export, when it is shown: whether an image can be made here. */
function renderSharePage() {
  $('shareScreenshot').disabled = !sharing.canScreenshot;
  $('shareScreenshotNote').textContent = sharing.canScreenshot
    ? t('share.canRender')
    : t('share.needsBrowser');
  void loadCloud();
}

/** Asked for each time rather than kept in /api/state, which the saved web page is built from. */
async function showDataFolder() {
  try {
    const r = await fetch('/api/data-folder');
    $('dataFolderPath').textContent = r.ok ? (await r.json()).path : '';
  } catch {
    $('dataFolderPath').textContent = '';
  }
}

$('shareHtml').onclick = async () => {
  $('shareHtml').disabled = true;
  shareHint(t('share.building'));
  try {
    const html = await buildInteractiveHtml((message) => shareHint(message));
    downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), `${safeName()}.html`);
    shareHint(t('share.savedHtml', { size: fmt(Math.ceil(html.length / 1024)) }));
  } catch (err) {
    shareHint(err.message, true);
  } finally {
    $('shareHtml').disabled = false;
  }
};

$('shareScreenshot').onclick = async () => {
  $('shareScreenshot').disabled = true;
  shareHint(t('share.rendering'));
  try {
    const r = await fetch('/api/screenshot');
    if (!r.ok) throw new Error(((await r.json()).error) ?? t('share.renderFailed'));
    downloadBlob(await r.blob(), `${safeName()}.png`);
    shareHint(t('common.saved'));
  } catch (err) {
    shareHint(err.message, true);
  } finally {
    $('shareScreenshot').disabled = false;
  }
};

/* ------------------------------------------------- GitHub Pages and Google Drive */

/*
 * Settings: this page on the player's own GitHub Pages (Share & export), and backups to their own
 * Google Drive (System -> Back up), both in dotnet/App/Cloud/. While a sign-in, a publish or a backup is under way, the state
 * is asked for again every few seconds.
 */
let cloud = null;
let cloudPoll = 0;
/** Google's sign-in result, carried back on the address as ?drive=: shown once. */
let driveResult = null;

async function cloudPost(path, body) {
  const r = await fetch(`/api/cloud/${path}`, { method: 'POST', body });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? r.statusText);
  return data;
}

async function loadCloud() {
  clearTimeout(cloudPoll);
  try {
    const r = await fetch('/api/cloud');
    if (!r.ok) return;
    cloud = await r.json();
  } catch {
    return;
  }
  renderCloud();
  const busy = cloud.github.signIn || cloud.github.publishing || cloud.google.backingUp;
  if (busy && !$('settingsModal').hidden && ['share', 'system'].includes(settingsPage)) cloudPoll = setTimeout(loadCloud, 3000);
}

const cloudLink = (url) => {
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener';
  a.textContent = url.replace(/^https:\/\//, '').replace(/\/$/, '');
  return a;
};

const cloudError = (message) => {
  const line = document.createElement('div');
  line.className = 'cloud-status--error';
  line.textContent = message;
  return line;
};

function cloudStatus(id, parts) {
  const el = $(id);
  el.replaceChildren(...parts.map((p) => (typeof p === 'string' ? document.createTextNode(p) : p)));
  el.hidden = parts.length === 0;
}

function renderCloud() {
  if (!cloud) return;
  const gh = cloud.github;
  const pages = [];
  if (gh.signIn) {
    const code = document.createElement('span');
    code.className = 'cloud-code';
    code.textContent = gh.signIn.userCode;
    pages.push(t('cloud.enterCode'), ' ', code, ' ', cloudLink(gh.signIn.verificationUri));
  } else if (gh.connected) {
    pages.push(t('cloud.connectedAs', { name: gh.login }));
    if (gh.publishing) pages.push(' ', t('cloud.publishing'));
    else if (gh.pageUrl) pages.push(' ', t('cloud.published', { when: timeAgo(gh.publishedAt) }), ' ', cloudLink(gh.pageUrl));
  }
  if (gh.error) pages.push(cloudError(gh.error));
  cloudStatus('pagesStatus', pages);
  $('pagesConnect').hidden = gh.connected;
  $('pagesConnect').disabled = Boolean(gh.signIn);
  $('pagesPublish').hidden = !gh.connected;
  $('pagesPublish').textContent = gh.pageUrl ? t('cloud.update') : t('cloud.publish');
  $('pagesPublish').disabled = gh.publishing;
  $('pagesDisconnect').hidden = !gh.connected;
  $('pagesAutoRow').hidden = !gh.connected;
  $('pagesAuto').checked = gh.autoUpdate;
  // The copy is built in a browser no one sees, as the Share image is.
  $('pagesAuto').disabled = !sharing.canScreenshot && !gh.autoUpdate;
  $('pagesAutoRow').title = sharing.canScreenshot ? '' : t('share.needsBrowser');

  const g = cloud.google;
  const drive = [];
  if (g.connected) {
    drive.push(g.email ? t('cloud.connectedAs', { name: g.email }) : t('cloud.connected'));
    if (g.backingUp) drive.push(' ', t('cloud.backingUp'));
    else if (g.backedUpAt) drive.push(' ', t('cloud.lastBackup', { when: timeAgo(g.backedUpAt) }));
    if (g.lastError) drive.push(cloudError(g.lastError));
  }
  if (driveResult) drive.push(cloudError(t('cloud.driveFailed', { reason: driveResult })));
  cloudStatus('driveStatus', drive);
  $('driveConnect').hidden = g.connected;
  $('driveBackUp').hidden = !g.connected;
  $('driveBackUp').disabled = g.backingUp;
  $('driveDisconnect').hidden = !g.connected;
}

/** One button's work: the error, if any, said in Settings' status line. */
async function cloudAction(button, work) {
  button.disabled = true;
  try {
    await work();
  } catch (err) {
    shareHint(err.message, true);
  } finally {
    button.disabled = false;
    await loadCloud();
  }
}

$('pagesConnect').onclick = () => cloudAction($('pagesConnect'), async () => {
  const signIn = await cloudPost('github/connect');
  window.open(signIn.verificationUri, '_blank', 'noopener');
});

$('pagesPublish').onclick = () => cloudAction($('pagesPublish'), async () => {
  shareHint(t('share.building'));
  const html = await buildInteractiveHtml((message) => shareHint(message));
  shareHint(t('cloud.publishing'));
  const done = cloudPost('github/publish', html);
  void loadCloud();
  await done;
  shareHint(t('cloud.publishedHint'));
});

$('pagesDisconnect').onclick = () => cloudAction($('pagesDisconnect'), () => cloudPost('github/disconnect'));

$('pagesAuto').onchange = () => cloudAction($('pagesAuto'), () => cloudPost('github/auto', JSON.stringify({ on: $('pagesAuto').checked })));

// Google's sign-in takes this tab there and back: /api/cloud/google/callback sends it home with ?drive=.
$('driveConnect').onclick = () => cloudAction($('driveConnect'), async () => {
  driveResult = null;
  location.assign((await cloudPost('google/connect')).url);
});

$('driveBackUp').onclick = () => cloudAction($('driveBackUp'), async () => {
  const done = cloudPost('google/backup');
  void loadCloud();
  await done;
  shareHint(t('cloud.backedUp'));
});

$('driveDisconnect').onclick = () => cloudAction($('driveDisconnect'), () => cloudPost('google/disconnect'));

/* --------------------------------------------------------- section order */

/*
 * Rearranging the profile, the way osu! lets you rearrange your own.
 *
 * The order is a list of section ids in settings, reconciled against SECTIONS on every
 * read: ids that no longer exist are dropped, and a new one joins after the section it
 * follows by default (`reconcileSectionOrder`). That is what makes adding a section later
 * safe -- a saved order from before it existed still works, with the new section where it
 * would have been rather than missing.
 */

const DEFAULT_ORDER = SECTIONS.map(([id]) => id);

/** Earlier versions' defaults: a page saved exactly as one of these was never rearranged. */
const RETIRED_DEFAULT_ORDERS = [
  ['me', 'recent', 'top_ranks', 'medals', 'historical'], // 1.1.0 - 1.6.0
  ['me', 'recent', 'top_ranks', 'historical', 'beatmaps', 'medals'], // 1.7.0 - 1.9.0
];

const reconcileOrder = (saved) => reconcileSectionOrder(saved, DEFAULT_ORDER, RETIRED_DEFAULT_ORDERS);

function currentOrder() {
  return reconcileOrder(settings.sectionOrder);
}

/** The sections Settings has hidden: kept in the order, but not shown or moved past. */
function isHiddenSection(id) {
  return (settings.hiddenSections ?? []).includes(id);
}

function sectionLabel(id) {
  // A function rather than a string: the label is fetched when it is drawn, so switching
  // language redraws it rather than leaving the section nav in the old one.
  return SECTIONS.find(([sectionId]) => sectionId === id)?.[1]() ?? id;
}

/**
 * The controls that live in each section's heading.
 *
 * The grip is a convenience. Move up and move down are the real interface: they work from
 * the keyboard, they work on a touchscreen, and they cannot half-succeed the way a drag can.
 */
function sectionControls(id, index, total) {
  const first = index === 0;
  const last = index === total - 1;
  return `<span class="section-order">
    <span class="section-order__grip" data-grip="${id}" aria-hidden="true"
          title="Drag to move this section">&#8942;&#8942;</span>
    <button type="button" class="section-order__move" data-move="up" data-section="${id}"
            ${first ? 'disabled' : ''} aria-label="Move ${escapeHtml(sectionLabel(id))} up"
            title="Move up">&#9650;</button>
    <button type="button" class="section-order__move" data-move="down" data-section="${id}"
            ${last ? 'disabled' : ''} aria-label="Move ${escapeHtml(sectionLabel(id))} down"
            title="Move down">&#9660;</button>
  </span>`;
}

/** Put the sections and the tab bar in the saved order, and (re)draw their controls. */
function applySectionOrder() {
  const order = currentOrder();
  const shown = order.filter((id) => !isHiddenSection(id));
  const main = document.querySelector('.user-profile-pages');

  order.forEach((id) => {
    const section = $(`section-${id}`);
    if (!section) return;
    // appendChild moves an existing node, so this ends up as exactly the wanted order.
    main.appendChild(section);
    section.hidden = isHiddenSection(id);

    // Placed on the section rather than inside the heading: `.title` is `width: max-content`
    // so that its underline hugs the text, and anything added inside it drags that rule out
    // under the controls.
    section.querySelector(':scope > .section-order')?.remove();
    // First and last among the sections that show, so no arrow moves past only hidden ones.
    if (!section.hidden) {
      section.insertAdjacentHTML('afterbegin', sectionControls(id, shown.indexOf(id), shown.length));
    }
  });

  $('sectionTabs').innerHTML = shown
    .map((id) => `<a class="page-mode__item" href="#section-${id}">${escapeHtml(sectionLabel(id))}</a>`)
    .join('');
}

async function saveSectionOrder(order) {
  settings = { ...settings, sectionOrder: order };
  applySectionOrder();
  try {
    const d = await postJson('/api/settings', { sectionOrder: order }, 'saving the order failed');
    settings = d.settings;
  } catch (err) {
    toast(err.message);
    // Put back what the server actually has, rather than leaving the page lying.
    await loadState();
    applySectionOrder();
  }
}

function moveSection(id, delta) {
  const order = currentOrder();
  const from = order.indexOf(id);
  if (from < 0) return;
  // Past the next section that shows: stepping over a hidden one would look like nothing moved.
  let to = from + delta;
  while (to >= 0 && to < order.length && isHiddenSection(order[to])) to += delta;
  if (to < 0 || to >= order.length) return;
  order.splice(to, 0, ...order.splice(from, 1));
  void saveSectionOrder(order);
}

/*
 * Lengthen a paged section: five rows to twenty-five, then twenty-five at a time -- the step
 * being Settings -> Show more -- or to the whole list, with All at once.
 *
 * The button is disabled while the request is in flight rather than removed, so the page
 * does not jump under a cursor that is about to press it again.
 */
document.addEventListener('click', async (e) => {
  const button = e.target.closest('[data-show-more]');
  if (!button || button.disabled) return;

  const section = button.dataset.showMore;
  if (!PAGED.includes(section)) return;

  const step = pageStep(section);
  if (settings.showMoreAll) shown[section] = PAGE_ALL;
  // A step smaller than the first page still adds that step, rather than shrinking the list.
  else shown[section] = shown[section] < step ? step : shown[section] + step;
  button.disabled = true;
  await loadProfile();
});

document.addEventListener('click', (e) => {
  const button = e.target.closest('[data-move]');
  if (!button || button.disabled) return;
  moveSection(button.dataset.section, button.dataset.move === 'up' ? -1 : 1);
  // Keep the focus on the control that was pressed, which has just been re-rendered.
  const again = document.querySelector(
    `[data-move="${button.dataset.move}"][data-section="${button.dataset.section}"]`,
  );
  (again?.disabled ? document.querySelector(`[data-section="${button.dataset.section}"]`) : again)?.focus();
});

/*
 * Dragging. `draggable` is turned on only while the grip is held: setting it permanently on
 * a section makes selecting the text inside it start a drag instead.
 */
let draggingSection = null;

document.addEventListener('mousedown', (e) => {
  const grip = e.target.closest('[data-grip]');
  if (!grip) return;
  $(`section-${grip.dataset.grip}`).draggable = true;
});

document.addEventListener('dragstart', (e) => {
  const section = e.target.closest('.page-extra[draggable="true"]');
  if (!section) return;
  draggingSection = section.id.replace('section-', '');
  section.classList.add('page-extra--dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', draggingSection);
});

document.addEventListener('dragover', (e) => {
  if (draggingSection === null) return;
  const over = e.target.closest('.page-extra');
  if (!over) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
});

document.addEventListener('drop', (e) => {
  if (draggingSection === null) return;
  const over = e.target.closest('.page-extra');
  const moved = draggingSection;
  draggingSection = null;
  if (!over) return;
  e.preventDefault();

  const order = currentOrder();
  const from = order.indexOf(moved);
  const to = order.indexOf(over.id.replace('section-', ''));
  if (from < 0 || to < 0 || from === to) return;
  order.splice(to, 0, ...order.splice(from, 1));
  void saveSectionOrder(order);
});

document.addEventListener('dragend', () => {
  draggingSection = null;
  for (const el of document.querySelectorAll('.page-extra')) {
    el.draggable = false;
    el.classList.remove('page-extra--dragging');
  }
});

/* ------------------------------------------------------------------- me! */

/*
 * The profile's own description: osu!'s me! box, edited the way osu! edits it.
 *
 * BBCode, with osu-web's toolbar -- every button wraps the selection exactly as osu-web's
 * post-box does -- a preview, and images pasted or dropped straight in. Rendered by
 * web/js/bbcode.js, which escapes everything first and emits only tags of its own, so a page
 * imported from someone else's osu! profile is as safe to show as one typed here.
 */

/** osu-web's post-box: what each toolbar button puts either side of the selection. */
const BBCODE_BUTTONS = {
  bold: ['[b]', '[/b]'],
  italic: ['[i]', '[/i]'],
  strikethrough: ['[s]', '[/s]'],
  heading: ['[heading]', '[/heading]'],
  link: ['[url]', '[/url]'],
  spoilerbox: ['[box=]', '[/box]'],
  'list-numbered': ['[list=1]\n[*]', '[/list]'],
  list: ['[list]\n[*]', '[/list]'],
  image: ['[img]', '[/img]'],
  imagemap: ['[imagemap]\nhttps://example.com/image.jpg\n0 10 10 50 https://example.com example\n', '[/imagemap]'],
};

/** The same cap the server applies (settings.ts), so the box stops where saving would. */
const ABOUT_LIMIT = 60000;

let editingAbout = false;

/*
 * Font Awesome Free 5.15.4's `edit` and `pencil-alt`, verbatim: the same two glyphs osu-web's
 * own profile page draws for a blank me! and for the pencil that opens its editor. Taken from
 * the package osu-web depends on rather than redrawn, so they are osu!'s icons. See
 * THIRD-PARTY-NOTICES.md.
 */
const FA_EDIT = `<svg viewBox="0 0 576 512" aria-hidden="true"><path fill="currentColor" d="M402.3 344.9l32-32c5-5 13.7-1.5 13.7 5.7V464c0 26.5-21.5 48-48 48H48c-26.5 0-48-21.5-48-48V112c0-26.5 21.5-48 48-48h273.5c7.1 0 10.7 8.6 5.7 13.7l-32 32c-1.5 1.5-3.5 2.3-5.7 2.3H48v352h352V350.5c0-2.1.8-4.1 2.3-5.6zm156.6-201.8L296.3 405.7l-90.4 10c-26.2 2.9-48.5-19.2-45.6-45.6l10-90.4L432.9 17.1c22.9-22.9 59.9-22.9 82.7 0l43.2 43.2c22.9 22.9 22.9 60 .1 82.8zM460.1 174L402 115.9 216.2 301.8l-7.3 65.3 65.3-7.3L460.1 174zm64.8-79.7l-43.2-43.2c-4.1-4.1-10.8-4.1-14.8 0L436 82l58.1 58.1 30.9-30.9c4-4.2 4-10.8-.1-14.9z"/></svg>`;

const FA_PENCIL = `<svg viewBox="0 0 512 512" aria-hidden="true"><path fill="currentColor" d="M497.9 142.1l-46.1 46.1c-4.7 4.7-12.3 4.7-17 0l-111-111c-4.7-4.7-4.7-12.3 0-17l46.1-46.1c18.7-18.7 49.1-18.7 67.9 0l60.1 60.1c18.8 18.7 18.8 49.1 0 67.9zM284.2 99.8L21.6 362.4.4 483.9c-2.9 16.4 11.4 30.6 27.8 27.8l121.5-21.3 262.6-262.6c4.7-4.7 4.7-12.3 0-17l-111-111c-4.8-4.7-12.4-4.7-17.1 0zM124.1 339.9c-5.5-5.5-5.5-14.3 0-19.8l154-154c5.5-5.5 14.3-5.5 19.8 0s5.5 14.3 0 19.8l-154 154c-5.5 5.5-14.3 5.5-19.8 0zM88 424h48v36.3l-64.5 11.3-31.1-31.1L51.7 376H88v48z"/></svg>`;

const FA_ADDRESS_CARD = `<svg viewBox="0 0 576 512" aria-hidden="true"><path fill="currentColor" d="M528 32H48C21.5 32 0 53.5 0 80v352c0 26.5 21.5 48 48 48h480c26.5 0 48-21.5 48-48V80c0-26.5-21.5-48-48-48zm-352 96c35.3 0 64 28.7 64 64s-28.7 64-64 64-64-28.7-64-64 28.7-64 64-64zm112 236.8c0 10.6-10 19.2-22.4 19.2H86.4C74 384 64 375.4 64 364.8v-19.2c0-31.8 30.1-57.6 67.2-57.6h5c12.3 5.1 25.7 8 39.8 8s27.6-2.9 39.8-8h5c37.1 0 67.2 25.8 67.2 57.6v19.2zM512 312c0 4.4-3.6 8-8 8H360c-4.4 0-8-3.6-8-8v-16c0-4.4 3.6-8 8-8h144c4.4 0 8 3.6 8 8v16zm0-64c0 4.4-3.6 8-8 8H360c-4.4 0-8-3.6-8-8v-16c0-4.4 3.6-8 8-8h144c4.4 0 8 3.6 8 8v16zm0-64c0 4.4-3.6 8-8 8H360c-4.4 0-8-3.6-8-8v-16c0-4.4 3.6-8 8-8h144c4.4 0 8 3.6 8 8v16z"/></svg>`;

/* Font Awesome Free 5.15.4 SVG paths, matching osu-web's profile-page/links.tsx icons. */
const FA_PROFILE_LINK_ICONS = {
  mapMarker: `<svg viewBox="0 0 384 512" aria-hidden="true"><path fill="currentColor" d="M172.268 501.67C26.97 291.031 0 269.413 0 192 0 85.961 85.961 0 192 0s192 85.961 192 192c0 77.413-26.97 99.031-172.268 309.67-9.535 13.774-29.93 13.773-39.464 0zM192 272c44.183 0 80-35.817 80-80s-35.817-80-80-80-80 35.817-80 80 35.817 80 80 80z"/></svg>`,
  heart: `<svg viewBox="0 0 512 512" aria-hidden="true"><path fill="currentColor" d="M458.4 64.3C400.6 15.7 311.3 23 256 79.3 200.7 23 111.4 15.6 53.6 64.3-21.6 127.6-10.6 230.8 43 285.5l175.4 178.7c10 10.2 23.4 15.9 37.6 15.9 14.3 0 27.6-5.6 37.6-15.8L469 285.6c53.5-54.7 64.7-157.9-10.6-221.3zm-23.6 187.5L259.4 430.5c-2.4 2.4-4.4 2.4-6.8 0L77.2 251.8c-36.5-37.2-43.9-107.6 7.3-150.7 38.9-32.7 98.9-27.8 136.5 10.5l35 35.7 35-35.7c37.8-38.5 97.8-43.2 136.5-10.6 51.1 43.1 43.5 113.9 7.3 150.8z"/></svg>`,
  suitcase: `<svg viewBox="0 0 512 512" aria-hidden="true"><path fill="currentColor" d="M128 480h256V80c0-26.5-21.5-48-48-48H176c-26.5 0-48 21.5-48 48v400zm64-384h128v32H192V96zm320 80v256c0 26.5-21.5 48-48 48h-48V128h48c26.5 0 48 21.5 48 48zM96 480H48c-26.5 0-48-21.5-48-48V176c0-26.5 21.5-48 48-48h48v352z"/></svg>`,
  twitter: `<svg viewBox="0 0 512 512" aria-hidden="true"><path fill="currentColor" d="M459.37 151.716c.325 4.548.325 9.097.325 13.645 0 138.72-105.583 298.558-298.558 298.558-59.452 0-114.68-17.219-161.137-47.106 8.447.974 16.568 1.299 25.34 1.299 49.055 0 94.213-16.568 130.274-44.832-46.132-.975-84.792-31.188-98.112-72.772 6.498.974 12.995 1.624 19.818 1.624 9.421 0 18.843-1.3 27.614-3.573-48.081-9.747-84.143-51.98-84.143-102.985v-1.299c13.969 7.797 30.214 12.67 47.431 13.319-28.264-18.843-46.781-51.005-46.781-87.391 0-19.492 5.197-37.36 14.294-52.954 51.655 63.675 129.3 105.258 216.365 109.807-1.624-7.797-2.599-15.918-2.599-24.04 0-57.828 46.782-104.934 104.934-104.934 30.213 0 57.502 12.67 76.67 33.137 23.715-4.548 46.456-13.32 66.599-25.34-7.798 24.366-24.366 44.833-46.132 57.827 21.117-2.273 41.584-8.122 60.426-16.243-14.292 20.791-32.161 39.308-52.628 54.253z"/></svg>`,
  discord: `<svg viewBox="0 0 640 512" aria-hidden="true"><path fill="currentColor" d="M524.531 69.836a1.5 1.5 0 0 0-.764-.7A485.065 485.065 0 0 0 404.081 32.03a1.816 1.816 0 0 0-1.923.91 337.461 337.461 0 0 0-14.9 30.6 447.848 447.848 0 0 0-134.426 0 309.541 309.541 0 0 0-15.135-30.6 1.89 1.89 0 0 0-1.924-.91A483.689 483.689 0 0 0 116.085 69.137a1.712 1.712 0 0 0-.788.676C39.068 183.651 18.186 294.69 28.43 404.354a2.016 2.016 0 0 0 .765 1.375A487.666 487.666 0 0 0 176.02 479.918a1.9 1.9 0 0 0 2.063-.676A348.2 348.2 0 0 0 208.12 430.4a1.86 1.86 0 0 0-1.019-2.588 321.173 321.173 0 0 1-45.868-21.853 1.885 1.885 0 0 1-.185-3.126c3.082-2.309 6.166-4.711 9.109-7.137a1.819 1.819 0 0 1 1.9-.256c96.229 43.917 200.41 43.917 295.5 0a1.812 1.812 0 0 1 1.924.233c2.944 2.426 6.027 4.851 9.132 7.16a1.884 1.884 0 0 1-.162 3.126 301.407 301.407 0 0 1-45.89 21.83 1.875 1.875 0 0 0-1 2.611 391.055 391.055 0 0 0 30.014 48.815 1.864 1.864 0 0 0 2.063.7A486.048 486.048 0 0 0 610.7 405.729a1.882 1.882 0 0 0 .765-1.352C623.729 277.594 590.933 167.465 524.531 69.836ZM222.491 337.58c-28.972 0-52.844-26.587-52.844-59.239S193.056 219.1 222.491 219.1c29.665 0 53.306 26.82 52.843 59.239C275.334 310.993 251.924 337.58 222.491 337.58Zm195.38 0c-28.971 0-52.843-26.587-52.843-59.239S388.437 219.1 417.871 219.1c29.667 0 53.307 26.82 52.844 59.239C470.715 310.993 447.538 337.58 417.871 337.58Z"/></svg>`,
  link: `<svg viewBox="0 0 512 512" aria-hidden="true"><path fill="currentColor" d="M326.612 185.391c59.747 59.809 58.927 155.698.36 214.59-.11.12-.24.25-.36.37l-67.2 67.2c-59.27 59.27-155.699 59.262-214.96 0-59.27-59.26-59.27-155.7 0-214.96l37.106-37.106c9.84-9.84 26.786-3.3 27.294 10.606.648 17.722 3.826 35.527 9.69 52.721 1.986 5.822.567 12.262-3.783 16.612l-13.087 13.087c-28.026 28.026-28.905 73.66-1.155 101.96 28.024 28.579 74.086 28.749 102.325.51l67.2-67.19c28.191-28.191 28.073-73.757 0-101.83-3.701-3.694-7.429-6.564-10.341-8.569a16.037 16.037 0 0 1-6.947-12.606c-.396-10.567 3.348-21.456 11.698-29.806l21.054-21.055c5.521-5.521 14.182-6.199 20.584-1.731a152.482 152.482 0 0 1 20.522 17.197zM467.547 44.449c-59.261-59.262-155.69-59.27-214.96 0l-67.2 67.2c-.12.12-.25.25-.36.37-58.566 58.892-59.387 154.781.36 214.59a152.454 152.454 0 0 0 20.521 17.196c6.402 4.468 15.064 3.789 20.584-1.731l21.054-21.055c8.35-8.35 12.094-19.239 11.698-29.806a16.037 16.037 0 0 0-6.947-12.606c-2.912-2.005-6.64-4.875-10.341-8.569-28.073-28.073-28.191-73.639 0-101.83l67.2-67.19c28.239-28.239 74.3-28.069 102.325.51 27.75 28.3 26.872 73.934-1.155 101.96l-13.087 13.087c-4.35 4.35-5.769 10.79-3.783 16.612 5.864 17.194 9.042 34.999 9.69 52.721.509 13.906 17.454 20.446 27.294 10.606l37.106-37.106c59.271-59.259 59.271-155.699.001-214.959z"/></svg>`,
};

/**
 * osu-web's blank me! (`profile-page/user-page.tsx` -> `renderPageNew`): a pill to start
 * writing, a pencil, and a line saying what me! is for.
 *
 * The editor opens from the button, and from anywhere else in the box, as it always did --
 * osu-web's is the only route because a blank page has nothing else to click.
 */
function aboutEmpty() {
  return `<div class="profile-extra-user-page profile-extra-user-page--new">
    <p class="profile-extra-user-page__new-content">
      <button type="button" class="btn-osu-big btn-osu-big--user-page-edit" id="aboutNew"
              title="${escapeHtml(t('aboutNew.title'))}">${escapeHtml(t('aboutNew.edit'))}</button>
    </p>
    <p class="profile-extra-user-page__new-content profile-extra-user-page__new-content--icon">
      ${FA_EDIT}
    </p>
    <p class="profile-extra-user-page__new-content">${t('aboutNew.description')}</p>
  </div>`;
}

/** osu-web's pencil, shown once there is something to edit and the box is not already open. */
function aboutActions() {
  if (editingAbout || isStatic) return '';
  return `<div class="page-extra__actions">
    <button type="button" class="btn-circle btn-circle--page-toggle" id="aboutEditBtn"
            title="${escapeHtml(t('aboutNew.title'))}" aria-label="${escapeHtml(t('aboutNew.edit'))}">
      ${FA_PENCIL}
    </button>
  </div>`;
}

function renderAbout() {
  const html = bbcodeHtml(settings.aboutMe ?? '');
  $('aboutView').innerHTML = html ? `<div class="bbcode">${html}</div>` : aboutEmpty();
  $('aboutView').classList.toggle('about--empty', !html);
  // In a shared copy an empty me! is left out, tab and all: "click to write" is for its owner.
  document.documentElement.classList.toggle('static-copy--no-me', isStatic && !html);
  $('aboutView').title = editingAbout || isStatic ? '' : t('aboutView.title');

  // osu-web puts the pencil outside the content wrapper, and only once there is text: a blank
  // me! has the button in the middle of it instead.
  $('aboutActions').innerHTML = html ? aboutActions() : '';
  const edit = $('aboutEditBtn');
  if (edit) edit.onclick = openAboutEditor;
}

/** Write and Preview: osu-web's two states for the same box. */
function setAboutState(state) {
  $('aboutEdit').dataset.state = state;
  $('aboutPreviewToggle').textContent = state === 'preview' ? 'Write' : 'Preview';
  if (state === 'preview') {
    const html = bbcodeHtml($('aboutText').value);
    $('aboutPreview').innerHTML = html || '<div class="about__empty">Nothing to preview yet.</div>';
  } else {
    $('aboutText').focus();
  }
}

function openAboutEditor() {
  if (editingAbout || isStatic) return;
  editingAbout = true;
  $('aboutText').value = settings.aboutMe ?? '';
  updateAboutCount();
  $('aboutView').hidden = true;
  $('aboutEdit').hidden = false;
  setAboutState('write');
}

function closeAboutEditor() {
  editingAbout = false;
  $('aboutEdit').hidden = true;
  $('aboutView').hidden = false;
  renderAbout();
}

function updateAboutCount() {
  const used = $('aboutText').value.length;
  // Only worth mentioning as the limit gets close; a counter on an empty box is noise.
  $('aboutCount').textContent = used > ABOUT_LIMIT - 5000 ? `${fmt(ABOUT_LIMIT - used)} characters left` : '';
}

/**
 * osu-web's insert: the tags either side of the selection, which stays selected with them;
 * with nothing selected the cursor lands between the two. Typed through execCommand so the
 * browser's own undo still works, with setRangeText as the fallback.
 */
function insertBbcode(open, close = '') {
  const box = $('aboutText');
  const start = box.selectionStart;
  const end = box.selectionEnd;
  const selected = box.value.slice(start, end);
  box.focus();
  box.setSelectionRange(start, end);
  const text = open + selected + close;
  if (!document.execCommand('insertText', false, text)) box.setRangeText(text, start, end, 'end');
  if (start === end) box.setSelectionRange(start + open.length, start + open.length);
  else box.setSelectionRange(start, start + text.length);
  updateAboutCount();
}

/** Upload images and put each in the text where the cursor is. True if there were any. */
async function uploadAboutImages(files) {
  const images = [...files].filter((f) => f.type.startsWith('image/'));
  if (images.length === 0) return false;
  for (const file of images) {
    try {
      const r = await fetch('/api/about-image', { method: 'PUT', body: file });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error ?? t('common.uploadFailed'));
      insertBbcode(`[img]${d.url}[/img]`);
    } catch (err) {
      toast(`${file.name || t('me.thatImage')}: ${err.message}`);
    }
  }
  return true;
}

// Links, spoiler boxes and players in the page work as themselves; anywhere else edits.
$('aboutView').onclick = (e) => {
  if (e.target.closest('a, summary, audio, iframe')) return;
  openAboutEditor();
};
$('aboutText').oninput = updateAboutCount;
$('aboutCancel').onclick = closeAboutEditor;
$('aboutPreviewToggle').onclick = () =>
  setAboutState($('aboutEdit').dataset.state === 'preview' ? 'write' : 'preview');

$('aboutToolbar').addEventListener('click', (e) => {
  const button = e.target.closest('[data-bb]');
  if (!button) return;
  const box = $('aboutText');
  // With nothing selected, Image asks for a file; pasting and dropping one work as well.
  if (button.dataset.bb === 'image' && box.selectionStart === box.selectionEnd) {
    $('aboutImageFile').value = '';
    $('aboutImageFile').click();
    return;
  }
  const [open, close] = BBCODE_BUTTONS[button.dataset.bb];
  insertBbcode(open, close);
});

// osu-web's size select: choosing wraps the selection, then the select goes back to its label.
$('aboutSize').onchange = () => {
  const size = $('aboutSize').value;
  $('aboutSize').value = '';
  if (size) insertBbcode(`[size=${size}]`, '[/size]');
};

$('aboutImageFile').onchange = () => void uploadAboutImages($('aboutImageFile').files ?? []);

$('aboutText').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  if (!files.some((f) => f.type.startsWith('image/'))) return;
  e.preventDefault();
  void uploadAboutImages(files);
});
$('aboutText').addEventListener('dragover', (e) => {
  if ([...(e.dataTransfer?.items ?? [])].some((i) => i.kind === 'file')) e.preventDefault();
});
$('aboutText').addEventListener('drop', (e) => {
  const files = [...(e.dataTransfer?.files ?? [])];
  if (!files.some((f) => f.type.startsWith('image/'))) return;
  e.preventDefault();
  void uploadAboutImages(files);
});

$('aboutText').onkeydown = (e) => {
  // Escape leaves without saving; the page-wide Escape handler must not also fire.
  if (e.key === 'Escape') {
    e.stopPropagation();
    closeAboutEditor();
  }
};

$('aboutSave').onclick = async () => {
  $('aboutSave').disabled = true;
  try {
    const d = await postJson('/api/settings', { aboutMe: $('aboutText').value }, 'saving failed');
    settings = d.settings;
    closeAboutEditor();
    toast(t('common.savedShort'));
  } catch (err) {
    toast(err.message);
  } finally {
    $('aboutSave').disabled = false;
  }
};

/* ---------------------------------------------------------------- identity */

/*
 * Settings -> Profile holds who a profile is: Edit profile -- its name, flag, playstyle,
 * picture and banner -- then Import from osu!, then how profiles share favorites. Options ->
 * Profiles is only which one is tracking. The avatar and the name open Settings at Edit profile.
 *
 * Four sources for the picture and banner, in the order they cost the user anything: what osu!
 * is signed in as (read from its own config file, no network), a looked-up account, a file from
 * disk, or nothing at all -- which is the default, and shows osu!'s guest avatar.
 */

let identitySuggestions = { sessions: [], linked: null };
/** Which image an "Upload..." press is choosing a file for. */
let uploadKind = null;
let cropSourceFile = null;
let cropSourceUrl = null;
let cropImageSize = { width: 0, height: 0 };
let cropScale = 1;
let cropLeft = 0;
let cropTop = 0;
let cropPointer = null;
/** The profile Edit profile was last filled from, so switching profiles fills it again. */
let editing = { id: null, name: null };

const identityHint = (message, isError) => hint('identityHint', message, isError);
const identityAction = (payload) => postJson('/api/identity', payload);

/** At the header's addresses, which change with the profile and the picture (issue #34). */
function renderIdentityPreviews() {
  $('identityAvatar').innerHTML = profile?.avatarUrl
    ? `<img src="${escapeHtml(profile.avatarUrl)}" alt="">`
    : guestAvatar(profile?.name ?? '');
  $('identityCover').style.backgroundImage = profile?.coverUrl ? `url('${profile.coverUrl}')` : 'none';
  $('identityCover').classList.toggle('identity-image__preview--empty', !profile?.coverUrl);
  $('identityTeam').style.backgroundImage = profile?.teamFlagUrl ? `url('${profile.teamFlagUrl}')` : 'none';
  $('identityTeam').classList.toggle('identity-image__preview--empty', !profile?.teamFlagUrl);
  const coverMenuPreview = $('profileCoverMenuPreview');
  if (coverMenuPreview) {
    coverMenuPreview.hidden = !profile?.coverUrl;
    if (profile?.coverUrl) coverMenuPreview.src = profile.coverUrl;
    else coverMenuPreview.removeAttribute('src');
  }
  const coverRemove = $('coverPopupRemove');
  if (coverRemove) {
    coverRemove.hidden = !profile?.hasCover;
    coverRemove.disabled = !profile?.hasCover;
  }

  for (const kind of ['avatar', 'cover', 'team']) {
    const has = kind === 'avatar' ? profile?.hasAvatar : kind === 'cover' ? profile?.hasCover : Boolean(profile?.teamFlagUrl);
    $('profileEdit').querySelector(`[data-clear="${kind}"]`).disabled = !has;
    const crop = $('profileEdit').querySelector(`[data-crop="${kind}"]`);
    if (crop) crop.disabled = !has;
  }
}

/** The osu! account this profile is linked to, if any. */
function renderIdentitySuggestions() {
  const bits = [];
  if (identitySuggestions.linked) {
    bits.push(
      `<div class="identity-linked">
         ${t('identity.linkedTo', {
           name: escapeHtml(identitySuggestions.linked.username),
           id: String(identitySuggestions.linked.id),
         })}
         <button type="button" id="identityUnlink">${escapeHtml(t('identity.unlink'))}</button>
       </div>`,
    );
  }
  $('identityFound').innerHTML = bits.join('');
}

/* Font Awesome Free 5.15.4's `user-plus` and `bell` (solid), as osu-web's: CC BY 4.0, see THIRD-PARTY-NOTICES.md. */
const FOLLOWERS_ICON = '<svg viewBox="0 0 640 512" aria-hidden="true" focusable="false"><path fill="currentColor" d="M624 208h-64v-64c0-8.8-7.2-16-16-16h-32c-8.8 0-16 7.2-16 16v64h-64c-8.8 0-16 7.2-16 16v32c0 8.8 7.2 16 16 16h64v64c0 8.8 7.2 16 16 16h32c8.8 0 16-7.2 16-16v-64h64c8.8 0 16-7.2 16-16v-32c0-8.8-7.2-16-16-16zm-400 48c70.7 0 128-57.3 128-128S294.7 0 224 0 96 57.3 96 128s57.3 128 128 128zm89.6 32h-16.7c-22.2 10.2-46.9 16-72.9 16s-50.6-5.8-72.9-16h-16.7C60.2 288 0 348.2 0 422.4V464c0 26.5 21.5 48 48 48h352c26.5 0 48-21.5 48-48v-41.6c0-74.2-60.2-134.4-134.4-134.4z"/></svg>';
const MAPPING_FOLLOWERS_ICON = '<svg viewBox="0 0 448 512" aria-hidden="true" focusable="false"><path fill="currentColor" d="M224 512c35.32 0 63.97-28.65 63.97-64H160.03c0 35.35 28.65 64 63.97 64zm215.39-149.71c-19.32-20.76-55.47-51.99-55.47-154.29 0-77.7-54.48-139.9-127.94-155.16V32c0-17.67-14.32-32-31.98-32s-31.98 14.33-31.98 32v20.84C118.56 68.1 64.08 130.3 64.08 208c0 102.3-36.15 133.53-55.47 154.29-6 6.45-8.66 14.16-8.61 21.71.11 16.4 12.98 32 32.1 32h383.8c19.12 0 32-15.6 32.1-32 .05-7.55-2.61-15.27-8.61-21.71z"/></svg>';

/** osu-web's follower counters in the detail bar, without the follow buttons, for a linked profile. */
function renderProfileSocialCounts() {
  const root = $('profileSocialCounts');
  const linked = Number(settings.linkedUserId) > 0;
  const user = settings.linkedProfile ?? {};
  const counter = (key, value, label, accessibleLabel, icon) => {
    const count = Number(value);
    if (!linked || settings.profileLinks?.[key] === '' || value == null || !Number.isFinite(count)) return '';
    return `<div class="user-action-button user-action-button--profile-page profile-social-count" title="${escapeHtml(label)}" aria-label="${escapeHtml(accessibleLabel)}">
      <span class="user-action-button__icon-container">${icon}</span>
      <span class="user-action-button__counter">${fmt(count)}</span>
    </div>`;
  };
  root.innerHTML =
    counter('followers', user.followerCount, t('profile.followers'), t('profile.followersAccessible', { count: fmt(user.followerCount) }), FOLLOWERS_ICON) +
    counter('mappingFollowers', user.mappingFollowerCount, t('profile.mappingFollowers'), t('profile.mappingFollowersAccessible', { count: fmt(user.mappingFollowerCount) }), MAPPING_FOLLOWERS_ICON);
  root.hidden = root.innerHTML === '';
}

/** The Profile links fields in Edit profile, each kept only once it differs from what it would show anyway. */
const LINK_FIELDS = ['joinDate', 'location', 'interests', 'occupation', 'twitter', 'discord', 'website'];

/** What a Profile links field shows unedited: the linked account's, or for Joined the day an unlinked profile was made. */
function linkFallback(key) {
  if (Number(settings.linkedUserId) > 0) {
    const value = settings.linkedProfile?.[key] ?? '';
    return key === 'joinDate' ? String(value).slice(0, 10) : String(value);
  }
  return key === 'joinDate' && profile?.createdAt ? localDateTimeInput(profile.createdAt).slice(0, 10) : '';
}

function linkFallbackDevices() {
  return Number(settings.linkedUserId) > 0 && Array.isArray(settings.linkedProfile?.playstyle) ? settings.linkedProfile.playstyle : [];
}

/** The linked account's team, or nothing. */
const linkedTeamName = () => (Number(settings.linkedUserId) > 0 ? (settings.linkedProfile?.team?.name ?? '') : '');

/** Edit profile, filled from the profile being tracked. */
function renderProfileEdit() {
  editing = { id: profile?.id ?? null, name: profile?.name ?? null };
  const name = profile?.name ?? 'this profile';
  $('importProfileName').textContent = name;
  $('identityName').value = profile?.name ?? '';
  $('identityPreviousNames').value = effectivePreviousNames().join(', ');
  $('identityCountry').value = settings.country ?? '';
  $('identityTagline').value = settings.tagline ?? '';
  $('identityTeamName').value = settings.teamName ?? linkedTeamName();
  const legacyDevices = settings.profileLinks?.playstyle
    ? settings.profileLinks.playstyle.split(/,\s*/).map((value) => value.toLowerCase())
    : null;
  const devices = settings.profileDevices ?? legacyDevices ?? linkFallbackDevices();
  for (const box of $('identityDevices').querySelectorAll('input[type="checkbox"]')) {
    box.checked = Array.isArray(devices) && devices.includes(box.value);
  }
  $('identityDefaultMode').value = String(settings.profileDefaultMode ?? mode ?? 0);
  $('identityDefaultMode').dataset.touched = 'false';
  const linked = Number(settings.linkedUserId) > 0;
  $('identityLink-joinDateLabel').textContent = linked ? t('profileLinks.joined') : t('profileLinks.created');
  for (const key of LINK_FIELDS) $(`identityLink-${key}`).value = settings.profileLinks?.[key] ?? linkFallback(key);
  $('identityShow').hidden = !linked;
  for (const box of $('identityShow').querySelectorAll('input[value]')) {
    box.checked = settings.profileLinks?.[box.value] !== '';
  }
  // Only for an account in a team. Ticked is osu!'s own name and icon.
  $('identityShowTeamRow').hidden = linkedTeamName() === '';
  $('identityShowTeam').checked = settings.teamName == null;
  identityHint('\u00a0');
  renderIdentityPreviews();
}

/** The linked account, and what osu! is signed in as. Read locally: nothing is asked of osu!. */
async function loadSuggestions() {
  try {
    identitySuggestions = await identityAction({ action: 'suggestions' });
  } catch {
    // A convenience; typing a name always works.
    return;
  }
  renderIdentitySuggestions();
  renderImportSuggestions();
  renderImported();
}

/*
 * From loadState, while Settings is open. A profile switched, created or deleted elsewhere
 * changes which profile Settings -> Profile is about, so it is filled again. A rename of that
 * profile updates its name, unless the name field has been typed over.
 */
function refreshOpenProfiles() {
  if ($('settingsModal').hidden) return;
  if (profile?.id !== editing.id) {
    renderProfileEdit();
    resetImport();
    void loadSuggestions();
    return;
  }
  if (profile?.name !== editing.name) {
    if ($('identityName').value === editing.name) $('identityName').value = profile?.name ?? '';
    editing = { ...editing, name: profile?.name ?? null };
    $('importProfileName').textContent = profile?.name ?? 'this profile';
  }
}

$('avatar').onclick = () => openSettings('profile', { section: 'profileEdit' });
$('pname').onclick = () => openSettings('profile', { section: 'profileEdit' });
$('pname').onkeydown = (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    openSettings('profile', { section: 'profileEdit' });
  }
};

/*
 * The three text fields apply as each is changed, as the rest of Settings does. The name is a
 * rename -- the Profiles list's Rename does the same. Country and playstyle are this profile's
 * settings: the server cleans them and hands them back, and that is what is shown, so a
 * rejected country code comes back empty rather than appearing to have saved.
 */
async function saveIdentity() {
  const name = $('identityName').value.trim();
  if (!name) {
    identityHint(t('identity.needName'), true);
    return;
  }
  const country = $('identityCountry').value.trim();
  const tagline = $('identityTagline').value.trim();
  // As the account's, it keeps following it; cleared, there is no team.
  const typedTeam = $('identityTeamName').value.trim();
  const teamName = typedTeam === linkedTeamName() ? null : typedTeam;
  const rawPrev = $('identityPreviousNames').value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const fallbackPrev = previousNamesFallback();
  const previousUsernames = rawPrev.length === fallbackPrev.length && rawPrev.every((n, i) => n === fallbackPrev[i])
    ? null
    : rawPrev;
  const checkedDevices = [...$('identityDevices').querySelectorAll('input[type="checkbox"]:checked')].map((box) => box.value);
  const fallbackDevices = linkFallbackDevices();
  // Unchanged from the linked account's, it keeps following them.
  const profileDevices = checkedDevices.length === fallbackDevices.length && checkedDevices.every((d) => fallbackDevices.includes(d))
    ? null
    : checkedDevices;
  const profileDefaultMode = $('identityDefaultMode').dataset.touched === 'true' || settings.profileDefaultMode != null
    ? Number($('identityDefaultMode').value)
    : null;
  // Only what was changed is kept: the rest follows the linked account. A cleared field is hidden.
  const profileLinks = Object.fromEntries(LINK_FIELDS
    .map((key) => [key, $(`identityLink-${key}`).value.trim()])
    .filter(([key, value]) => value !== linkFallback(key)));
  for (const box of $('identityShow').querySelectorAll('input[value]')) {
    if (!box.checked) profileLinks[box.value] = '';
  }

  try {
    if (name !== profile?.name) await profileAction({ action: 'rename', id: profile.id, name });
    const d = await postJson('/api/settings', { country, tagline, teamName, previousUsernames, profileLinks, profileDevices, profileDefaultMode }, 'saving failed');
    settings = d.settings;
    await Promise.all([loadState(), loadProfile()]);
    // Only what the server may have changed: the other fields may be being typed in.
    editing = { id: profile?.id ?? null, name: profile?.name ?? null };
    $('importProfileName').textContent = profile?.name ?? '';
    $('identityCountry').value = settings.country ?? '';
    $('identityShowTeam').checked = settings.teamName == null;
    if (country !== '' && !d.settings.country) {
      identityHint(
        t('identity.badCountry'),
        true,
      );
    } else {
      identityHint(t('common.saved'));
    }
  } catch (err) {
    identityHint(err.message, true);
  }
}

for (const id of ['identityName', 'identityPreviousNames', 'identityCountry', 'identityTagline', 'identityTeamName', ...LINK_FIELDS.map((key) => `identityLink-${key}`)]) {
  $(id).onchange = () => void saveIdentity();
}
$('identityDevices').addEventListener('change', () => void saveIdentity());
$('identityShow').addEventListener('change', (event) => void (event.target.id === 'identityShowTeam' ? showTeam(event.target.checked) : saveIdentity()));

/** osu!'s team back with its own name and icon, or no team. */
async function showTeam(show) {
  try {
    settings = (await identityAction({ action: 'team', show })).settings;
    await loadState();
    $('identityTeamName').value = settings.teamName ?? linkedTeamName();
    renderIdentityPreviews();
    identityHint(t('common.saved'));
  } catch (err) {
    identityHint(err.message, true);
  }
}
$('identityDefaultMode').addEventListener('change', (event) => {
  event.target.dataset.touched = 'true';
  void saveIdentity();
});
$('identityRefresh').onclick = async () => {
  const button = $('identityRefresh');
  button.disabled = true;
  try {
    await postJson('/api/identity', { action: 'refresh-profile' }, 'could not refresh profile details');
    await loadState();
    renderProfileEdit();
    identityHint(t('common.saved'));
  } catch (err) {
    identityHint(t('profileLinks.refreshFailed', { error: err.message }), true);
  } finally {
    button.disabled = false;
  }
};

/* --- images ------------------------------------------------------------- */

$('profileEdit').addEventListener('click', async (e) => {
  const upload = e.target.closest('[data-upload]');
  if (upload) {
    uploadKind = upload.dataset.upload;
    $('identityFile').value = '';
    $('identityFile').click();
    return;
  }

  const crop = e.target.closest('[data-crop]');
  if (crop) {
    await cropExistingImage(crop.dataset.crop);
    return;
  }

  const clear = e.target.closest('[data-clear]');
  if (clear) {
    try {
      await identityAction({ action: 'clear-image', kind: clear.dataset.clear });
      await loadState();
      renderIdentityPreviews();
      await loadProfile();
      identityHint(t('identity.removed'));
    } catch (err) {
      identityHint(err.message, true);
    }
    return;
  }

  if (e.target.id === 'identityUnlink') {
    try {
      await identityAction({ action: 'unlink' });
      await loadState();
      renderProfileEdit();
      await Promise.all([loadProfile(), loadSuggestions()]);
      identityHint(t('identity.unlinked'));
    } catch (err) {
      identityHint(err.message, true);
    }
  }
});

/*
 * The file goes up as a raw PUT rather than a multipart form: there is one file and no
 * other fields, so multipart would only mean writing a parser for a body we already have.
 * The server sniffs the bytes -- the type the browser reports is not evidence.
 */
$('identityFile').onchange = async () => {
  const file = $('identityFile').files?.[0];
  const kind = uploadKind;
  if (!file || !kind) return;

  try {
    if (await isAnimatedImage(file)) {
      identityHint(t('imageCrop.animated'));
      await uploadIdentityImage(file, kind);
      return;
    }
    await openImageCrop(file, kind);
  } catch (err) {
    identityHint(err.message, true);
  }
};

/** Canvas cropping keeps a still frame only; animated sources are uploaded without alteration. */
async function isAnimatedImage(file) {
  const type = file.type.toLowerCase();
  if (type === 'image/gif' || /\.gif$/i.test(file.name)) return true;
  if (!['image/png', 'image/webp'].includes(type)) return false;
  const bytes = await file.slice(0, Math.min(file.size, 1024 * 1024)).arrayBuffer();
  const header = new TextDecoder().decode(bytes);
  return type === 'image/png' ? header.includes('acTL') : header.includes('ANIM') || header.includes('ANMF');
}

/** Opens a square avatar cropper, 2:1 team flag cropper, or 4:1 banner cropper. */
async function openImageCrop(file, kind) {
  if (!['avatar', 'cover', 'team'].includes(kind)) throw new Error('Unknown image type');
  if (await isAnimatedImage(file)) throw new Error(t('imageCrop.animated'));
  const url = URL.createObjectURL(file);
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
  } catch {
    URL.revokeObjectURL(url);
    throw new Error(t('common.uploadFailed'));
  }
  const frame = $('imageCropFrame');
  frame.classList.toggle('image-crop__frame--cover', kind === 'cover');
  frame.classList.toggle('image-crop__frame--team', kind === 'team');
  $('imageCropTitle').textContent = kind === 'cover' ? t('profileEdit.banner') : kind === 'team' ? t('profileEdit.teamIcon') : t('profileEdit.picture');
  const source = $('imageCropSource');
  source.src = url;
  try {
    await source.decode();
  } catch {
    source.removeAttribute('src');
    URL.revokeObjectURL(url);
    throw new Error(t('common.uploadFailed'));
  }
  cropSourceFile = file;
  cropSourceUrl = url;
  cropImageSize = { width: image.naturalWidth, height: image.naturalHeight };
  source.draggable = false;
  // The whole image fits at first, so Crop on a saved picture changes nothing until it is moved or zoomed.
  $('imageCropZoom').value = '1';
  $('imageCropApply').disabled = false;
  const cropModal = $('imageCropModal');
  if (kind === 'cover' && profileEditOpen()) {
    const coverEditor = $('profileEditPopup').querySelector('.profile-cover-change-popup');
    $('imageCropUploadSlot')?.append($('coverPopupUpload'));
    coverEditor.append(cropModal);
    cropModal.classList.add('image-crop-backdrop--inline');
  } else {
    document.body.append(cropModal);
    cropModal.classList.remove('image-crop-backdrop--inline');
  }
  cropModal.hidden = false;
  const base = Math.max(frame.clientWidth / image.naturalWidth, frame.clientHeight / image.naturalHeight);
  const initialScale = base * Number($('imageCropZoom').value);
  cropLeft = (frame.clientWidth - image.naturalWidth * initialScale) / 2;
  cropTop = (frame.clientHeight - image.naturalHeight * initialScale) / 2;
  cropPointer = null;
  layoutImageCrop();
  $('imageCropCancel').focus();
}

/** Re-open a saved picture in the cropper, including images copied by osu! import. */
async function cropExistingImage(kind) {
  const url = kind === 'avatar' ? profile?.avatarUrl : kind === 'cover' ? profile?.coverUrl : profile?.teamFlagUrl;
  if (!url) return;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(t('common.uploadFailed'));
    const blob = await response.blob();
    const extension = blob.type === 'image/png' ? 'png' : blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/gif' ? 'gif' : 'webp';
    uploadKind = kind;
    await openImageCrop(new File([blob], `profile-${kind}.${extension}`, { type: blob.type || 'image/webp' }), kind);
  } catch (err) {
    identityHint(err.message, true);
  }
}

function layoutImageCrop() {
  const frame = $('imageCropFrame');
  const source = $('imageCropSource');
  if (!cropImageSize.width || !frame.clientWidth || !frame.clientHeight) return;
  const zoom = Number($('imageCropZoom').value) || 1;
  const base = Math.max(frame.clientWidth / cropImageSize.width, frame.clientHeight / cropImageSize.height);
  const width = cropImageSize.width * base * zoom;
  const height = cropImageSize.height * base * zoom;
  cropLeft = Math.min(0, Math.max(frame.clientWidth - width, cropLeft));
  cropTop = Math.min(0, Math.max(frame.clientHeight - height, cropTop));
  source.style.width = `${width}px`;
  source.style.height = `${height}px`;
  source.style.left = `${cropLeft}px`;
  source.style.top = `${cropTop}px`;
  cropScale = base * zoom;
}

function closeImageCrop() {
  $('imageCropModal').hidden = true;
  if ($('imageCropModal').classList.contains('image-crop-backdrop--inline')) {
    $('profileCoverActions')?.append($('coverPopupUpload'));
    const coverEditor = $('profileEditPopup').querySelector('.profile-cover-change-popup');
    coverEditor.append($('imageCropModal'));
    $('imageCropModal').classList.remove('image-crop-backdrop--inline');
  } else {
    document.body.append($('imageCropModal'));
  }
  $('imageCropSource').removeAttribute('src');
  if (cropSourceUrl) URL.revokeObjectURL(cropSourceUrl);
  cropSourceUrl = null;
  cropSourceFile = null;
  cropImageSize = { width: 0, height: 0 };
  cropPointer = null;
}

$('imageCropCancel').onclick = closeImageCrop;
closeOnBackdrop($('imageCropModal'), closeImageCrop);
$('imageCropZoom').oninput = () => {
  const frame = $('imageCropFrame');
  const oldScale = cropScale;
  const base = Math.max(frame.clientWidth / cropImageSize.width, frame.clientHeight / cropImageSize.height);
  const nextScale = base * Number($('imageCropZoom').value);
  const ratio = nextScale / oldScale;
  cropLeft = frame.clientWidth / 2 - (frame.clientWidth / 2 - cropLeft) * ratio;
  cropTop = frame.clientHeight / 2 - (frame.clientHeight / 2 - cropTop) * ratio;
  layoutImageCrop();
};

$('imageCropFrame').addEventListener('pointerdown', (event) => {
  if (!cropSourceFile || event.button !== 0) return;
  event.preventDefault();
  cropPointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
  $('imageCropFrame').setPointerCapture(event.pointerId);
});
$('imageCropFrame').addEventListener('pointermove', (event) => {
  if (!cropPointer || cropPointer.id !== event.pointerId) return;
  cropLeft += event.clientX - cropPointer.x;
  cropTop += event.clientY - cropPointer.y;
  cropPointer.x = event.clientX;
  cropPointer.y = event.clientY;
  layoutImageCrop();
});
$('imageCropFrame').addEventListener('pointerup', () => { cropPointer = null; });
$('imageCropFrame').addEventListener('lostpointercapture', () => { cropPointer = null; });
$('imageCropFrame').addEventListener('pointercancel', () => { cropPointer = null; });
window.addEventListener('resize', layoutImageCrop);

$('imageCropApply').onclick = async () => {
  if (!cropSourceFile || !cropImageSize.width) return;
  const button = $('imageCropApply');
  button.disabled = true;
  try {
    const frame = $('imageCropFrame');
    const cover = uploadKind === 'cover';
    const team = uploadKind === 'team';
    const outputWidth = cover ? 1600 : team ? 1024 : 512;
    const outputHeight = cover ? 400 : team ? 512 : 512;
    const canvas = document.createElement('canvas');
    canvas.width = outputWidth;
    canvas.height = outputHeight;
    const context = canvas.getContext('2d');
    const sourceX = -cropLeft / cropScale;
    const sourceY = -cropTop / cropScale;
    const sourceWidth = frame.clientWidth / cropScale;
    const sourceHeight = frame.clientHeight / cropScale;
    context.drawImage($('imageCropSource'), sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, outputWidth, outputHeight);
    // PNG, so cropping again never loses detail.
    const blob = await new Promise((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error(t('common.uploadFailed'))), 'image/png'));
    const name = `${cropSourceFile.name.replace(/\.[^.]+$/, '').replace(/-cropped$/, '')}-cropped.png`;
    const cropped = new File([blob], name, { type: 'image/png' });
    closeImageCrop();
    await uploadIdentityImage(cropped, uploadKind);
  } catch (err) {
    button.disabled = false;
    identityHint(err.message, true);
  }
};

async function uploadIdentityImage(file, kind) {

  // Said in Profiles and in the cover's popup, whichever it was chosen from.
  const say = (message, isError) => {
    identityHint(message, isError);
    profileEditHint(message, isError);
  };
  say(t('identity.uploading', { file: file.name }));
  try {
    const r = await fetch(`/api/image/${kind}`, { method: 'PUT', body: file });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error ?? t('common.uploadFailed'));
    await loadState();
    renderIdentityPreviews();
    await loadProfile();
    say(t('common.saved'));
  } catch (err) {
    say(err.message, true);
  }
}

/* --- importing from an osu! account ------------------------------------ */

/*
 * Profiles -> Import from osu!: look an account up, then copy what was chosen from it. Nothing
 * happens until a button is pressed. It was once never a prompt at start-up, at the user's
 * request; later, at the user's request, a brand-new install shows this section once by itself
 * as the welcome (dotnet/App/ProfileWrites.cs), and closing that in any way ends it for good.
 * Avatar, banner, flag, me! and colour are ticked by default; favorites are not, because they add
 * to a list rather than replacing one thing. Mapped beatmaps are not either (#64): ticking them has
 * the app ask osu! for them once a day from then on, which is a choice, not a default.
 */
/*
 * Best performances and pinned scores start unticked, like favorites and unlike the five
 * decorative ones. They are the only part of an import that writes *plays*: they move pp,
 * accuracy and the play count, and a profile is meant to be a record of what was played
 * while it was tracking. Wanting that overruled is a decision worth ticking a box for.
 */
const IMPORT_DEFAULTS = {
  avatar: true, cover: true, country: true, aboutMe: true, profileHue: true, profileLinks: true, mappedBeatmaps: false,
  favorites: false, bestPerformances: false, pinnedScores: false, firstPlaces: false, medals: false,
};
const IMPORT_FAVORITES_ONLY = {
  avatar: false, cover: false, country: false, aboutMe: false, profileHue: false, profileLinks: false, mappedBeatmaps: false,
  favorites: true, bestPerformances: false, pinnedScores: false, firstPlaces: false, medals: false,
};

const importHint = (message, isError) => hint('importHint', message, isError);
/** The account the last Look up found, so Import copies from exactly that one. */
let importUser = null;

function importChoices() {
  const out = {};
  for (const box of $('importSection').querySelectorAll('[data-import]')) out[box.dataset.import] = box.checked;
  return out;
}

/** What pressing Import would do that is worth knowing first. */
function renderImportNote() {
  const choices = importChoices();
  const notes = [];
  if (choices.favorites) {
    notes.push(
      app.config?.sharedFavorites === false
        ? "Favorites are added to this profile's list."
        : t('import.favoritesShared'),
    );
  }
  if (choices.bestPerformances) {
    notes.push(
      t('import.bestPerformances'),
    );
  }
  if (choices.pinnedScores) {
    notes.push(t('import.pinnedScores'));
  }
  if (choices.firstPlaces) {
    notes.push(t('import.firstPlaces'));
  }
  if (choices.bestPerformances || choices.pinnedScores || choices.firstPlaces) {
    notes.push(t('import.noDuplicates'));
  }
  if (choices.medals) {
    notes.push(t('import.medals'));
  }
  $('importNote').textContent = notes.join(' ');
  // While it runs, the button stops it (#56).
  $('importGo').textContent = osuImportRunning() ? t('common.stop') : t('importGo');
  $('importGo').disabled = osuImportRunning() ? false : !Object.values(choices).some(Boolean);
}

const joinList = (items) =>
  items.length < 2
    ? items.join('')
    : t('filter.joinLast', { list: items.slice(0, -1).join(', '), last: items.at(-1) });

/** Nothing looked up, and the default ticks -- or favorites alone, from the favorites reminder. */
function resetImport({ favoritesOnly = false } = {}) {
  const choices = favoritesOnly ? IMPORT_FAVORITES_ONLY : IMPORT_DEFAULTS;
  for (const box of $('importSection').querySelectorAll('[data-import]')) box.checked = choices[box.dataset.import];
  $('importProfileName').textContent = profile?.name ?? 'this profile';
  $('importQuery').value = '';
  importUser = null;
  $('importFound').innerHTML = '';
  importHint('\u00a0');
  renderImportNote();
}

/** The linked account, or the one osu! is signed in as: neither costs a request. */
function renderImportSuggestions() {
  const found = identitySuggestions;
  if (found.linked && !$('importQuery').value) $('importQuery').value = found.linked.username;
  // An account already looked up is showing there; the suggestions would replace it.
  if (importUser) return;
  $('importFound').innerHTML = (found.sessions ?? [])
    .filter((session) => session.username !== found.linked?.username)
    .map(
      (session) => `<button type="button" class="identity-suggestion" data-query="${escapeHtml(session.username)}">
         Use <b>${escapeHtml(session.username)}</b>
         <span>signed in to osu!${escapeHtml(session.client)}</span>
       </button>`,
    )
    .join('');
}

/** What an import copied that Edit profile can't take out, each with its own Remove. */
function renderImported() {
  const counts = identitySuggestions.imported ?? {};
  const rows = [
    ['scores', t('imported.scores'), t('imported.scoresHint')],
    ['medals', t('imported.medals'), ''],
    ['firstPlaces', t('imported.firstPlaces'), ''],
    ['mappedBeatmaps', t('imported.mappedBeatmaps'), ''],
  ].filter(([kind]) => counts[kind] > 0);
  $('importedList').hidden = rows.length === 0;
  $('importedRows').innerHTML = rows
    .map(([kind, label, note]) => `<div class="share-option">
      <div class="share-option__detail">
        <b>${escapeHtml(label)} (${fmt(counts[kind])})</b>
        ${note ? `<div class="setting__hint">${escapeHtml(note)}</div>` : ''}
      </div>
      <button type="button" data-remove-imported="${kind}">${escapeHtml(t('profileEdit.remove'))}</button>
    </div>`)
    .join('');
}

$('importedRows').onclick = async (e) => {
  const button = e.target.closest('[data-remove-imported]');
  if (!button) return;
  const label = button.closest('.share-option').querySelector('b').textContent;
  if (!confirm(t('imported.ask', { what: label, name: profile?.name ?? '' }))) return;
  button.disabled = true;
  try {
    const d = await identityAction({ action: 'remove-imported', what: button.dataset.removeImported });
    identitySuggestions.imported = d.imported;
    renderImported();
    await Promise.all([loadState(), loadProfile()]);
    importHint(t('identity.removed'));
  } catch (err) {
    button.disabled = false;
    importHint(err.message, true);
  }
};

$('importSection').addEventListener('change', (e) => {
  if (e.target.closest('[data-import]')) renderImportNote();
});
$('importFound').addEventListener('click', (e) => {
  const suggestion = e.target.closest('[data-query]');
  if (!suggestion) return;
  $('importQuery').value = suggestion.dataset.query;
  $('importLookup').click();
});
$('importQuery').onkeydown = (e) => {
  if (e.key === 'Enter') $('importLookup').click();
};
$('importQuery').oninput = () => {
  importUser = null;
};

$('importLookup').onclick = async () => {
  const query = $('importQuery').value.trim();
  if (!query) {
    importHint(t('import.needQuery'), true);
    return;
  }

  $('importLookup').disabled = true;
  importHint(t('import.lookingUp', { query }));
  try {
    const { user } = await identityAction({ action: 'lookup', query });
    importUser = user;
    $('importQuery').value = user.username;
    const globalRank = Number(user.statistics?.global_rank ?? user.statistics?.rank);
    const rankLabel = Number.isFinite(globalRank) && globalRank > 0 ? `#${fmt(globalRank)}` : t('import.unranked');
    const socialCounts = [
      user.followerCount != null && Number.isFinite(Number(user.followerCount)) ? t('import.previewFollowers', { count: fmt(user.followerCount) }) : null,
      user.mappingFollowerCount != null && Number.isFinite(Number(user.mappingFollowerCount)) ? t('import.previewMappingFollowers', { count: fmt(user.mappingFollowerCount) }) : null,
      user.statistics?.replays_watched_by_others != null && Number.isFinite(Number(user.statistics.replays_watched_by_others)) ? t('import.previewReplaysWatched', { count: fmt(user.statistics.replays_watched_by_others) }) : null,
    ].filter(Boolean).join(' · ');
    // Shown before anything is copied: one press to look, another to import.
    $('importFound').innerHTML = `<div class="identity-candidate">
      <img class="identity-candidate__avatar" src="${escapeHtml(user.avatarUrl ?? '')}" alt="">
      <div class="identity-candidate__detail">
        <b>${escapeHtml(user.username)}</b>
        <span>${rankLabel}${user.countryCode ? ` &middot; ${escapeHtml(countryName(user.countryCode))}` : ''}
          &middot; ${escapeHtml(
            user.pageRaw
              ? t('import.hasMePage')
              : t('import.noMePage'),
          )}</span>
        ${socialCounts ? `<span>${socialCounts}</span>` : ''}
      </div>
    </div>`;
    importHint(t('import.found'));
  } catch (err) {
    importUser = null;
    $('importFound').innerHTML = '';
    importHint(err.message, true);
  } finally {
    $('importLookup').disabled = false;
  }
};

$('importGo').onclick = async () => {
  if (osuImportRunning()) {
    void stopJob('osu-import', $('importGo'));
    return;
  }
  const query = importUser ? String(importUser.id) : $('importQuery').value.trim();
  if (!query) {
    importHint(t('import.needAccount'), true);
    return;
  }
  const choices = importChoices();

  // The bar under it says how far it has got; this says how long to expect.
  const slow = choices.favorites || choices.bestPerformances || choices.pinnedScores || choices.firstPlaces;
  importHint(slow ? t('import.slow') : ' ');
  renderOsuImport({ active: true, step: 'account', mode: null, done: 0, total: 0, username: importUser?.username ?? null });
  try {
    const d = await identityAction({ action: 'import', query, ...choices });
    // Finished: the live feed says so too, but this answer can arrive first.
    renderOsuImport({ ...osuImportState, active: false });
    settings = d.settings;
    // Medals copied from osu! arrive by the dozen, and they are not the moment of unlocking any.
    if (choices.medals) forgetAnnouncedMedals();
    await Promise.all([loadState(), loadProfile()]);
    renderAbout();
    const copied = d.done.length ? `Imported ${joinList(d.done)} from ${d.user.username}` : `Linked to ${d.user.username}`;
    const what = d.stopped ? `${t('common.stopped')} ${copied}` : copied;
    if (d.failures.length) {
      importHint(`${what}, but ${d.failures.join('; ')}`, true);
      return;
    }
    toast(`${what}.`);
    if (welcoming) {
      closeWelcome();
      return;
    }
    // In Profiles, Edit profile above shows what was just copied, and the new link.
    renderProfileEdit();
    void loadSuggestions();
    importHint(`${what}.`);
  } catch (err) {
    // Refused because one is already running elsewhere: that one's bar stays.
    if (!/already running/.test(err.message)) renderOsuImport({ ...osuImportState, active: false });
    importHint(err.message, true);
  } finally {
    renderImportNote();
  }
};

/* --- the one-time welcome ----------------------------------------------- */

/** True while the welcome is showing, so leaving it in any way ends the welcome for good. */
let welcoming = false;

/*
 * The welcome borrows Import from osu! out of Profiles rather than keeping a copy of it: one
 * set of controls and one set of handlers. The section goes back where it came from when the
 * welcome closes.
 */
/**
 * The language row at the top of the welcome.
 *
 * Pre-selected from what the browser asks for, because on a first launch that is almost
 * always right -- somebody whose browser is in Polish wants the page in Polish, and should
 * have to do nothing to get it. Applied the moment it changes, including to the welcome
 * itself, so the rest of the dialog is read in the language just picked.
 */
function fillWelcomeLanguage() {
  const select = $('welcomeLang');
  const guess = currentLocale() === 'en' ? matchLocale(navigator.languages) ?? 'en' : currentLocale();
  select.innerHTML = availableLocales()
    .map((l) => `<option value="${l.code}" lang="${l.code}">${escapeHtml(l.native)}</option>`)
    .join('');
  select.value = guess;
  select.onchange = () => void chooseLanguage(select.value);
  // The guess is applied straight away rather than waiting for a change event that will
  // never come if it was already right.
  if (guess !== currentLocale()) void chooseLanguage(guess);
}

/**
 * The original-language switch under the language row.
 *
 * Applied as it is changed, like the language above it, so the choice is made against a page
 * that is already showing the result rather than described in a sentence.
 */
function fillWelcomeOriginal() {
  const box = $('welcomeOriginal');
  box.checked = preferOriginalMetadata();
  box.onchange = () => chooseOriginalMetadata(box.checked);
}

async function openWelcome() {
  welcoming = true;
  fillWelcomeLanguage();
  fillWelcomeOriginal();
  $('welcomeSlot').append($('importSection'));
  $('importHeading').hidden = true;
  resetImport();
  $('welcomeModal').hidden = false;
  $('importQuery').focus();
  await loadSuggestions();
}

function closeWelcome() {
  if (!welcoming) return;
  welcoming = false;
  $('welcomeModal').hidden = true;
  $('importHeading').hidden = false;
  $('sharedSection').before($('importSection'));
  renderOsuImport(osuImportState);
  // Whatever the language row ended on is the answer, including when the answer was to
  // leave it alone: `language` has to stop being empty, or "never chosen" stays true.
  if (!knownLocale(app.config?.language)) void chooseLanguage($('welcomeLang').value);
  // However it was left -- Skip, the x, Escape, the backdrop, or an import -- it is not
  // offered again. A save that fails only means it is offered once more next time.
  postJson('/api/welcome', {}).catch(() => {});
}

$('welcomeSkip').onclick = closeWelcome;
$('welcomeDismiss').onclick = closeWelcome;
closeOnBackdrop($('welcomeModal'), closeWelcome);

/* --- every profile ------------------------------------------------------ */

/*
 * Belongs to the install rather than a profile, so it goes to config.json -- straight away, the
 * way a switch does: nothing else in Profiles waits for a Save either.
 */
$('sharedFavorites').onchange = async () => {
  const shareFavorites = $('sharedFavorites').checked;
  try {
    const c = await postJson('/api/app-config', { sharedFavorites: shareFavorites }, 'saving that failed');
    app = { ...app, config: c.config };
    renderImportNote();
    renderFavoritesClear();
    await loadProfile();
    toast(
      shareFavorites
        ? t('favorites.shared')
        : t('favorites.perProfile'),
    );
  } catch (err) {
    $('sharedFavorites').checked = !shareFavorites;
    toast(err.message);
  }
};

/** Remove all favorite beatmaps: every profile's while they are shared, this profile's otherwise. */
function renderFavoritesClear() {
  const shared = app.config?.sharedFavorites !== false;
  // Two literal calls, not one chosen by a condition: the i18n check can only see a literal.
  const everyProfile = t('favorites.clearEveryProfile');
  const thisProfile = t('favorites.clearThisProfile');
  $('favoritesClearHint').textContent = shared ? everyProfile : thisProfile;
  $('favoritesClear').disabled = favoriteCount === 0;
}

$('favoritesClear').onclick = async () => {
  const shared = app.config?.sharedFavorites !== false;
  const ask = shared
    ? t('favorites.clearAskShared')
    : t('favorites.clearAskProfile', { name: profile?.name ?? '' });
  if (!confirm(`${ask}\n\n${t('favorites.clearWarning')}`)) return;
  $('favoritesClear').disabled = true;
  try {
    await postJson('/api/favorites', { action: 'clear', confirm: true }, 'removing them failed');
    toast(t('favorites.cleared'));
    await loadProfile();
  } catch (err) {
    toast(err.message);
  } finally {
    renderFavoritesClear();
  }
};

/* ---------------------------------------------------------------- settings */

const settingsHint = (message, isError) => hint('settingsHint', message, isError);

/** The control for one field. `settings` holds the cleaned values the server handed back. */
function settingControl(f) {
  const id = `set-${f.key}`;
  if (f.type === 'toggle') {
    return `<input type="checkbox" id="${id}"${settings[f.key] ? ' checked' : ''}>`;
  }
  if (f.type === 'checkboxes') {
    const stored = new Set(settings[f.key] ?? []);
    // `invert`: the setting lists the boxes left unticked.
    const ticked = (value) => stored.has(value) !== Boolean(f.invert);
    return `<div class="checkgroup" id="${id}" role="group" aria-labelledby="${id}-title">${f.options
      .map(
        ([value, label]) =>
          `<label class="checkgroup__item">
            <input type="checkbox" value="${escapeHtml(value)}"${ticked(value) ? ' checked' : ''}>
            <span>${escapeHtml(label())}</span>
          </label>`,
      )
      .join('')}</div>`;
  }
  if (f.type === 'rows') {
    const all = settings[f.allKey] === true;
    return `<span class="rows-setting">
      <input type="number" id="${id}" min="1" max="${PAGE_ALL}" step="1" required inputmode="numeric"
        list="${id}-presets" value="${Number(settings[f.key]) || PAGE_STEP}"${all ? ' disabled' : ''}
        aria-label="${escapeHtml(f.label())}">
      <datalist id="${id}-presets"><option value="25"></option><option value="50"></option><option value="100"></option></datalist>
      <label class="rows-setting__all">
        <input type="checkbox" id="set-${f.allKey}"${all ? ' checked' : ''}>
        <span>${escapeHtml(t('setting.showMoreAll'))}</span>
      </label>
    </span>`;
  }
  if (f.type === 'choice') {
    return `<select id="${id}">${f.options
      .map(
        ([value, label]) =>
          `<option value="${escapeHtml(value)}"${
            settings[f.key] === value ? ' selected' : ''
          }>${escapeHtml(label())}</option>`,
      )
      .join('')}</select>`;
  }
  return `<input type="text" id="${id}" value="${escapeHtml(String(settings[f.key] ?? ''))}"
      maxlength="${f.maxlength}" placeholder="${escapeHtml(f.placeholder ?? '')}">`;
}

function readSettingControl(f) {
  const el = $(`set-${f.key}`);
  if (f.type === 'toggle') return el.checked;
  if (f.type === 'checkboxes') {
    return [...el.querySelectorAll(f.invert ? 'input:not(:checked)' : 'input:checked')].map((i) => i.value);
  }
  if (f.type === 'rows') return el.valueAsNumber;
  return el.value;
}

/**
 * A field whose `dependsOn` toggle is off is dimmed rather than hidden: it still explains
 * what turning the toggle on would do, which is most of why someone opens this dialog.
 */
function applySettingDependencies() {
  // All at once makes the number moot while it is ticked, and says so by dimming it.
  for (const f of SETTINGS_FIELDS) {
    if (f.allKey) $(`set-${f.key}`).disabled = $(`set-${f.allKey}`).checked;
  }
  for (const f of SETTINGS_FIELDS) {
    if (!f.dependsOn) continue;
    const enabled = Boolean($(`set-${f.dependsOn}`)?.checked);
    const el = $(`set-${f.key}`);
    el.disabled = !enabled;
    el.closest('.setting').classList.toggle('setting--inactive', !enabled);
  }

  /*
   * With osu!stable alone there is no source for a beatmap's status, so every beatmap counts
   * and these boxes cannot change anything. Dimmed and disabled rather than hidden: the
   * reason is worth reading, and it is the same treatment a dependent setting gets.
   */
  if (counting?.countUnresolved && counting?.statusFromStable) {
    // osu!stable is read as it runs: statuses arrive from the game, so the boxes apply to what it has seen.
    const hint = $('set-includeUnrankedMaps').closest('.setting').querySelector('.setting__hint');
    const note = ` ${t('setting.statusFromStable')}`;
    if (!hint.textContent.includes(note.trim())) hint.textContent += note;
  } else if (counting?.countUnresolved) {
    const field = $('set-includeUnrankedMaps');
    for (const box of field.querySelectorAll('input')) box.disabled = true;
    const setting = field.closest('.setting');
    setting.classList.add('setting--inactive');
    const hint = setting.querySelector('.setting__hint');
    const note = ` ${t('setting.noStatusSource')}`;
    if (!hint.textContent.includes(note.trim())) hint.textContent += note;
  }
}

function renderSettingsFields() {
  // `rows` and `checkboxes` hold labels of their own, and labels cannot nest: an outer one
  // sends a click on its title, or between the boxes, to the first box inside it (#61).
  const group = (f) => f.type === 'rows' || f.type === 'checkboxes';
  const wrapper = (f) => (group(f) ? 'div' : 'label');
  // Every one of these is kept per profile, which the tag says; the rest of the dialog is the install's.
  const scope = `<span class="setting__scope">${escapeHtml(t('settings.thisProfile'))}</span>`;
  for (const f of SETTINGS_FIELDS) {
    const slot = document.querySelector(`#settingsModal [data-setting="${f.key}"]`);
    if (!slot) continue;
    slot.innerHTML = `<${wrapper(f)} class="field${f.type === 'checkboxes' ? ' field--stacked' : ''}">
        <span id="set-${f.key}-title">${escapeHtml(f.label())}${scope}</span>
        ${settingControl(f)}
      </${wrapper(f)}>
      <div class="setting__hint">${escapeHtml(f.hint?.() ?? '')}</div>`;
  }
  applySettingDependencies();
}

/**
 * The list of scores removed from the profile, so a removal can be undone.
 *
 * Fetched when the dialog opens rather than carried in /api/state: it is usually empty, and
 * a profile that has removed a hundred scores should not send them with every poll.
 */
/** What an empty list says, so a section that is always there never looks broken. */
const emptyList = (message) => `<div class="setting__hint">${escapeHtml(message)}</div>`;

async function renderRemovedScores() {
  $('removedCount').textContent = fmt(hiddenScoreCount);
  $('removedRestorePicked').hidden = true;
  renderSettingsNav();
  $('removedDeleteAll').hidden = hiddenScoreCount === 0;
  if (hiddenScoreCount === 0) {
    $('removedList').innerHTML = emptyList(t('removedScores.none'));
    return;
  }

  $('removedList').innerHTML = `<div class="setting__hint">${escapeHtml(
    t('common.loading'),
  )}</div>`;

  try {
    const d = await scoreAction({ action: 'list-hidden' });
    $('removedList').innerHTML = d.hidden
      .map((h) => {
        // A removed unfinished play has no grade, accuracy or pp to describe, only what it was.
        const incomplete = h.kind === 'incomplete';
        const ids = incomplete ? h.ids.join(',') : String(h.id);
        const meta = incomplete
          ? `${escapeHtml(
              h.unsubmitted
                ? t('play.notSubmitted')
                : t('play.didntFinish'),
            )}${
              h.attempts > 1
                ? ` &middot; ${escapeHtml(t('play.attempts', {
                    n: fmt(h.attempts),
                  }))}`
                : ''
            }`
          : `${escapeHtml(h.grade)} &middot; ${pct(h.accuracy)} &middot;
              ${escapeHtml(h.modsLabel)}${h.pp != null ? ` &middot; ${fmtPp(h.pp)}pp` : ''}`;
        return `<div class="removed-row">
          <input type="checkbox" data-pick="${ids}" data-kind="${incomplete ? 'incomplete' : 'score'}" aria-label="${escapeHtml(t('scoreList.selectScore'))}">
          <div class="removed-row__detail">
            <div class="u-ellipsis">${escapeHtml(original(h.title, h.titleOriginal))}${
              h.version ? ` <span class="removed-row__version">[${escapeHtml(h.version)}]</span>` : ''
            }</div>
            <div class="removed-row__meta">${meta}</div>
          </div>
          <button type="button" data-restore="${ids}" data-kind="${incomplete ? 'incomplete' : 'score'}">${escapeHtml(t('removed.putBack'))}</button>
          <button type="button" class="removed-row__delete" data-delete="${ids}" data-kind="${incomplete ? 'incomplete' : 'score'}"
                  title="${escapeHtml(t('removed.deletePermanently'))}" aria-label="${escapeHtml(t('removed.deletePermanently'))}">
            <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="7" width="9" height="2" rx="1" fill="currentColor"/></svg>
          </button>
        </div>`;
      })
      .join('');
  } catch (err) {
    $('removedList').innerHTML = `<div class="setting__hint">${escapeHtml(err.message)}</div>`;
  }
}

/**
 * Deleting cannot be undone, so it takes a second press: the first turns the button into
 * the question, and it goes back after a few seconds if the answer never comes. Nothing
 * blocks the page the way a confirm() box would.
 */
function armed(button, question) {
  if (button.dataset.armed === '1') return true;
  button.dataset.armed = '1';
  button.dataset.label = button.innerHTML;
  button.classList.add('is-armed');
  button.textContent = question;
  setTimeout(() => {
    if (!button.isConnected || button.dataset.armed !== '1') return;
    button.dataset.armed = '0';
    button.classList.remove('is-armed');
    button.innerHTML = button.dataset.label;
  }, 4000);
  return false;
}

async function deleteRemoved(payload, button) {
  button.disabled = true;
  try {
    const d = await scoreAction(payload);
    /*
     * Four whole sentences rather than a noun and a plural suffix stitched together. English
     * gets away with "1 score"/"2 scores"; most languages do not, and a capital letter
     * applied to the first character of a translated word is a guess at somebody else's
     * orthography.
     */
    const incomplete = payload.kind === 'incomplete';
    const count = { n: fmt(d.deleted) };
    toast(
      d.deleted === 1
        ? incomplete
          ? t('removed.deletedOnePlay')
          : t('removed.deletedOneScore')
        : incomplete
          ? t('removed.deletedPlays', count)
          : t('removed.deletedScores', count),
    );
    await Promise.all([loadState(), loadProfile()]);
    await renderRemovedScores();
  } catch (err) {
    settingsHint(err.message, true);
    button.disabled = false;
  }
}

$('removedDeleteAll').onclick = () => {
  const button = $('removedDeleteAll');
  if (!armed(button, t('removed.deleteAllConfirm', {
    n: fmt(hiddenScoreCount),
  }))) {
    return;
  }
  void deleteRemoved({ action: 'delete-all-removed' }, button);
};

/** A removed row's button, as the request it makes: a score by id, an unfinished play by its attempts. */
const removedTarget = (button, ids) => {
  const list = ids.split(',').map(Number);
  return button.dataset.kind === 'incomplete' ? { kind: 'incomplete', ids: list } : { id: list[0] };
};

/** Removed scores ticked (#59): Put back selected shows once there are any. */
function pickedRemoved() {
  return [...$('removedList').querySelectorAll('input[data-pick]:checked')];
}

$('removedList').addEventListener('change', () => {
  $('removedRestorePicked').hidden = pickedRemoved().length === 0;
});

$('removedRestorePicked').onclick = async () => {
  const boxes = pickedRemoved();
  const ids = (kind) => boxes.filter((b) => b.dataset.kind === kind).flatMap((b) => b.dataset.pick.split(',').map(Number));
  const scores = ids('score');
  const plays = ids('incomplete');
  $('removedRestorePicked').disabled = true;
  try {
    // Scores and unfinished plays are put back each their own way, and only scores move the pp.
    const d = scores.length > 0 ? await scoreAction({ action: 'restore', ids: scores }) : null;
    if (plays.length > 0) await scoreAction({ action: 'restore', kind: 'incomplete', ids: plays });
    toast(withTotalChange(t('bulk.restored', { n: fmt(boxes.length) }), d));
    await Promise.all([loadState(), loadProfile()]);
    await renderRemovedScores();
  } catch (err) {
    settingsHint(err.message, true);
  } finally {
    $('removedRestorePicked').disabled = false;
    $('removedRestorePicked').hidden = pickedRemoved().length === 0;
  }
};

$('removedList').onclick = async (e) => {
  const doomed = e.target.closest('[data-delete]');
  if (doomed) {
    if (armed(doomed, t('removed.deleteConfirm'))) {
      void deleteRemoved({ action: 'delete', ...removedTarget(doomed, doomed.dataset.delete) }, doomed);
    }
    return;
  }
  const button = e.target.closest('[data-restore]');
  if (!button) return;
  button.disabled = true;
  try {
    const d = await scoreAction({ action: 'restore', ...removedTarget(button, button.dataset.restore) });
    toast(withTotalChange(button.dataset.kind === 'incomplete' ? 'Play put back' : 'Score put back', d));
    await Promise.all([loadState(), loadProfile()]);
    await renderRemovedScores();
  } catch (err) {
    settingsHint(err.message, true);
    button.disabled = false;
  }
};

/**
 * Plays the app turned away, so a missing play has an answer and one turned away by mistake can
 * be tracked anyway.
 *
 * Fetched when the dialog opens, like Removed scores: an import can put hundreds here. Narrowed
 * by reason on the page, because an import walks osu!'s folders and every replay watched there
 * is somebody else's -- the few declined by the filter should not be buried under them.
 */
let declined = [];

const DECLINE_REASONS = ['filtered', 'another-player', 'unparseable'];

const declineReasonLabel = (reason) =>
  reason === 'filtered'
    ? t('declined.byFilter')
    : reason === 'another-player'
      ? t('declined.byOtherPlayer')
      : t('declined.unreadable');

function declineMeta(d) {
  const why =
    d.reason === 'filtered'
      ? t('declined.filteredOn', { criterion: d.criterion ?? '' })
      : d.reason === 'another-player'
        ? t('declined.byOtherPlayer')
        : t('declined.unreadable');
  const source =
    d.source === 'import'
      ? t('declined.fromImport')
      : d.source === 'catch-up'
        ? t('declined.fromCatchUp')
        : t('declined.fromLive');
  const parts = [why];
  if (d.kind === 'incomplete') parts.push(t('declined.unfinished'));
  if (d.mode != null && MODE_NAMES[d.mode]) parts.push(MODE_NAMES[d.mode]);
  parts.push(source, timeAgo(d.declinedAt));
  // Whose replay it was, first, as a leaderboard names a score's player: the one fact that
  // tells a watched replay from your own at a glance. An unfinished play has none to name.
  const player = d.player ? `<span class="removed-row__player">${escapeHtml(d.player)}</span> &middot; ` : '';
  return player + parts.map(escapeHtml).join(' &middot; ');
}

function renderDeclinedList() {
  const reason = $('declinedReason').value || 'all';
  const shown = reason === 'all' ? declined : declined.filter((d) => d.reason === reason);
  $('declinedList').innerHTML = shown
    .map((d) => {
      const title = d.title === null ? d.fileName ?? t('declined.unreadable') : original(d.title, d.titleOriginal);
      return `<div class="removed-row">
        <div class="removed-row__detail">
          <div class="u-ellipsis">${escapeHtml(title)}</div>
          <div class="removed-row__meta">${declineMeta(d)}</div>
        </div>
        ${d.reason === 'another-player' && d.kind === 'score' && d.player
          ? `<button type="button" data-its-me="${d.id}" title="${escapeHtml(t('declined.itsMeTitle'))}">${escapeHtml(t('declined.itsMe'))}</button>`
          : ''}
        <button type="button" data-track="${d.id}" data-reason="${escapeHtml(d.reason)}">${escapeHtml(t('declined.trackAnyway'))}</button>
        <button type="button" class="removed-row__delete" data-delete-declined="${d.id}"
                title="${escapeHtml(t('removed.deletePermanently'))}" aria-label="${escapeHtml(t('removed.deletePermanently'))}">
          <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="7" width="9" height="2" rx="1" fill="currentColor"/></svg>
        </button>
      </div>`;
    })
    .join('');
}

function showDeclinedCount() {
  $('declinedCount').textContent = fmt(declinedPlayCount);
  renderSettingsNav();
  $('declinedDeleteAll').hidden = declinedPlayCount === 0;
  if (declinedPlayCount > 0) return false;
  $('declinedReasonField').hidden = true;
  $('declinedList').innerHTML = emptyList(t('declinedPlays.none'));
  return true;
}

async function renderDeclinedPlays() {
  if (showDeclinedCount()) return;
  $('declinedList').innerHTML = emptyList(t('common.loading'));
  try {
    const r = await fetch('/api/declined');
    const d = await r.json();
    if (!r.ok) throw new Error(d.error ?? 'that did not work');
    declined = d.plays;
    declinedPlayCount = declined.length;
    if (showDeclinedCount()) return;

    // The reason picker only once there is more than one reason to pick between.
    const present = DECLINE_REASONS.filter((r) => declined.some((d) => d.reason === r));
    const select = $('declinedReason');
    const before = select.value;
    select.innerHTML = [
      `<option value="all">${escapeHtml(t('declined.allReasons'))} (${fmt(declined.length)})</option>`,
      ...present.map(
        (r) => `<option value="${r}">${escapeHtml(declineReasonLabel(r))} (${fmt(
          declined.filter((d) => d.reason === r).length,
        )})</option>`,
      ),
    ].join('');
    select.value = present.includes(before) ? before : 'all';
    $('declinedReasonField').hidden = present.length < 2;
    renderDeclinedList();
  } catch (err) {
    $('declinedList').innerHTML = `<div class="setting__hint">${escapeHtml(err.message)}</div>`;
  }
}

$('declinedReason').onchange = renderDeclinedList;

/** Delete plays not tracked for good -- one, or all of them -- as Removed scores does. */
async function deleteDeclined(payload, button) {
  button.disabled = true;
  try {
    const d = await postJson('/api/declined', payload);
    toast(d.deleted === 1 ? t('removed.deletedOnePlay') : t('removed.deletedPlays', { n: fmt(d.deleted) }));
    declinedPlayCount = d.declinedPlays ?? 0;
    await renderDeclinedPlays();
  } catch (err) {
    settingsHint(err.message, true);
  } finally {
    // The button survives only when it is Delete all, which stays for the next time.
    button.disabled = false;
  }
}

$('declinedDeleteAll').onclick = () => {
  const button = $('declinedDeleteAll');
  if (!armed(button, t('removed.deleteAllConfirm', { n: fmt(declinedPlayCount) }))) return;
  void deleteDeclined({ action: 'delete-all' }, button);
};

$('declinedList').onclick = async (e) => {
  const doomed = e.target.closest('[data-delete-declined]');
  if (doomed) {
    if (armed(doomed, t('removed.deleteConfirm'))) {
      void deleteDeclined({ action: 'delete', id: Number(doomed.dataset.deleteDeclined) }, doomed);
    }
    return;
  }
  // A name osu! changed: osu! is asked, once, whether this name and the one signed in here are
  // the same account. On a yes every play refused under it is judged again, and arrives as a
  // play does.
  const mine = e.target.closest('[data-its-me]');
  if (mine) {
    mine.disabled = true;
    try {
      const d = await postJson('/api/declined', { action: 'its-me', id: Number(mine.dataset.itsMe) });
      toast(t('declined.itsMeDone', { name: d.account, n: fmt(d.tracked) }));
      declinedPlayCount = d.declinedPlays ?? declinedPlayCount;
      await renderDeclinedPlays();
    } catch (err) {
      settingsHint(err.message, true);
      mine.disabled = false;
    }
    return;
  }
  const button = e.target.closest('[data-track]');
  if (!button) return;
  // Somebody else's play takes a second press: tracking it as yours is the one way this list
  // can put into a profile what the owner check was right to keep out.
  if (button.dataset.reason === 'another-player' && !armed(button, t('declined.trackOtherConfirm'))) return;
  button.disabled = true;
  try {
    const d = await postJson('/api/declined', { action: 'track', id: Number(button.dataset.track) });
    // A play tracked is announced by the stream, like any play that arrives; the rest say why not.
    const status = d.result?.status;
    if (status === 'already') toast(t('declined.already'));
    else if (status === 'missing') toast(t('declined.missing'));
    else if (status === 'unparseable') toast(t('declined.stillUnreadable'));
    declinedPlayCount = d.declinedPlays ?? declinedPlayCount;
    await renderDeclinedPlays();
  } catch (err) {
    settingsHint(err.message, true);
    button.disabled = false;
  }
};

/** The page Settings shows, kept while the page is open so the dialog reopens where it was left. */
let settingsPage = 'profile';
const SETTINGS_PAGES = ['profile', 'scores', 'appearance', 'tracking', 'share', 'system'];

/** The install's settings, from config.json: what the controls show, and what a failed save goes back to. */
function fillInstallSettings() {
  $('openBrowserSetting').checked = app.config?.openBrowser !== false;
  $('originalMetadataSetting').checked = preferOriginalMetadata();
  clearColourCode($('hueSettingCode'));
  $('starRatingSetting').value = app.config?.starRating !== true ? 'off' : app.config?.starRatingBadge === true ? 'badge' : 'text';
  $('judgementsSetting').checked = app.config?.judgements === true;
  $('scoreBackgroundsSetting').checked = app.config?.scoreBackgrounds === true;
  $('scoreThumbnailsSetting').checked = app.config?.scoreThumbnails === true;
  fillCoverLook(coverLook(app.config));
  $('otherClientModsSetting').checked = app.config?.otherClientMods === true;
  $('rankTiersSetting').checked = app.config?.rankTiers === true;
  $('showCountryRankSetting').checked = app.config?.showCountryRank !== false;
  $('globalRankSourceSetting').value = app.config?.globalRankSource ?? 'dumps';
  $('showOnlineStatsSetting').checked = app.config?.showOnlineStats === true;
  renderTweaks();
  $('stickySectionTabsSetting').checked = app.config?.stickySectionTabs === true;
  for (const [key, id] of [
    ['profileBehavior', 'profileBehaviorSetting'],
    ['ppCalcBehavior', 'ppCalcBehaviorSetting'],
    ['backfillBehavior', 'backfillBehaviorSetting'],
    ['filterBehavior', 'filterBehaviorSetting'],
  ]) {
    $(id).checked = app.config?.[key] === 'settings';
  }
  $('lowerGradesSetting').value = ['off', 'always'].includes(app.config?.lowerGrades) ? app.config.lowerGrades : 'hover';
  const customName = app.config?.customFont ? app.config.customFontName ?? '' : '';
  $('fontCustomOption').textContent = customName;
  $('fontCustomOption').hidden = !app.config?.customFont;
  $('aboutFontCustomOption').hidden = !app.config?.customFont;
  $('aboutFontCustomOption').textContent = $('fontCustomOption').textContent;
  $('aboutFontSetting').value = app.config?.aboutFont === 'custom' && !app.config?.customFont ? 'inter' : (app.config?.aboutFont ?? 'inter');
  $('fontSetting').value = pageFont() === 'custom' && !app.config?.customFont ? 'nunito' : pageFont();
  $('ppDecimalsSetting').value = String(app.config?.ppDecimals ?? 0);
  $('autoUpdateSetting').checked = app.config?.autoUpdate === true;
  $('updateRankEstimatesSetting').checked = app.config?.updateRankEstimates !== false;
  $('readStableMemorySetting').checked = app.config?.readStableMemory !== false;
  renderStableReading();
}

/** Where reading osu!stable stands (Tracker/StableWatcher.cs), from the last state; null with no osu!stable here. */
let stableReading = null;

/** Settings -> Tracking's osu!stable switch: shown with an osu!stable install, and what it is doing. */
function renderStableReading() {
  $('stableMemoryRow').hidden = stableReading === null;
  const on = app.config?.readStableMemory !== false;
  $('stableMemoryState').hidden = !on || stableReading === null || stableReading === 'off';
  const says = {
    reading: () => t('stableReading.reading'),
    waiting: () => t('stableReading.waiting'),
    unrecognised: () => t('stableReading.unrecognised'),
    unsupported: () => t('stableReading.unsupported'),
  }[stableReading];
  $('stableMemoryState').textContent = on && says ? says() : '';
}

/** The counts beside Removed scores and Plays not tracked, and the mark beside Tracking. */
function renderSettingsNav() {
  $('navRemovedCount').textContent = fmt(hiddenScoreCount);
  $('navDeclinedCount').textContent = fmt(declinedPlayCount);
  $('navFilterMark').hidden = !filterNarrowing;
}

/** Each page fetches what it shows when it is shown, so a page nobody opens costs nothing. */
function showSettingsPage(page) {
  settingsPage = SETTINGS_PAGES.includes(page) ? page : 'profile';
  if (settingsPage === 'profile') renderProfiles();
  for (const item of $('settingsNav').querySelectorAll('[data-settings-page]')) {
    const active = item.dataset.settingsPage === settingsPage;
    item.classList.toggle('settings-nav__item--active', active);
    if (active) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  for (const section of $('settingsPages').querySelectorAll('.settings-page')) {
    section.hidden = section.dataset.page !== settingsPage;
  }
  $('settingsPages').scrollTop = 0;
  // The cover's import notice shows whenever Import from osu! is out of sight.
  renderOsuImport(osuImportState);
  if (settingsPage === 'tracking') void loadOsuFolders();
  if (settingsPage === 'scores') void loadPpSource();
  if (settingsPage === 'tracking') {
    void renderRemovedScores();
    void renderDeclinedPlays();
  }
  if (settingsPage === 'share') {
    renderSharePage();
    void showDataFolder();
    void loadCloud();
  }
  if (settingsPage === 'system') void loadStartup();
}

/**
 * `page` is one of SETTINGS_PAGES. `section`, an element id, is scrolled to: the avatar and the
 * name open Profile at Edit profile, the favorites reminder at Import from osu! with only
 * favorites ticked.
 */
function openSettings(page = settingsPage, { section = null, favoritesOnly = false } = {}) {
  // A shared copy is read-only.
  if (isStatic) return;
  setMenuOpen(false);
  renderSettingsFields();
  fillInstallSettings();
  void loadCustomCss();
  void loadOsuApi();
  renderSettingsNav();
  renderFilterStatus();
  renderProfileEdit();
  // An import from osu! that is running is left as it is, with its bar showing.
  if (!osuImportRunning()) resetImport({ favoritesOnly });
  $('sharedFavorites').checked = app.config?.sharedFavorites !== false;
  renderFavoritesClear();
  void loadSuggestions();
  settingsHint(' ');
  $('settingsModal').hidden = false;
  showSettingsPage(page);
  if (section) $(section).scrollIntoView({ block: 'start' });
  $('settingsNav').querySelector('.settings-nav__item--active')?.focus({ preventScroll: true });
}

/** Closing only hides it. An import from osu! that is running carries on, shown in the cover's corner. */
const closeSettings = () => {
  $('settingsModal').hidden = true;
  renderOsuImport(osuImportState);
};

$('optSettings').onclick = () => openSettings();
$('settingsClose').onclick = closeSettings;
closeOnBackdrop($('settingsModal'), closeSettings);
$('settingsNav').onclick = (e) => {
  const item = e.target.closest('[data-settings-page]');
  if (item) showSettingsPage(item.dataset.settingsPage);
};

/** Ask the updater for a fresh release check from Settings -> System. */
$('updateCheckBtn').onclick = async () => {
  const button = $('updateCheckBtn');
  button.disabled = true;
  settingsHint(t('update.checkingForUpdates'));
  try {
    const update = await postJson('/api/update', {}, 'checking for updates failed');
    app = { ...app, update };
    renderUpdate();
    if (update.available && update.blocked == null) {
      settingsHint(t('update.found', { version: update.latestVersion }));
      openUpdate();
    } else if (update.blocked) {
      settingsHint(update.blocked, true);
    } else if (update.error) {
      settingsHint(update.error, true);
    } else {
      settingsHint(t('update.noneAvailable'));
    }
  } catch (err) {
    settingsHint(err.message, true);
  } finally {
    button.disabled = false;
  }
};

/** Said in the dialog's status line, not as a toast: a change is made often, and the line is where the eye is. */
const settingSaved = () => settingsHint(t('setting.saved'));

/** The settings that change which scores count and what they are worth, and so may leave some to recalculate. */
const PRICING_SETTINGS = new Set(['includeUnrankedMods', 'unrankedModPp', 'includeUnrankedMaps']);

/*
 * A profile setting applies as it is changed: that one key goes up, the server coerces it and
 * hands every setting back, and the page is drawn again with it.
 */
$('settingsPages').addEventListener('change', async (e) => {
  const slot = e.target.closest('[data-setting]');
  if (!slot) return;
  const f = SETTINGS_FIELDS.find((field) => field.key === slot.dataset.setting);
  if (!f) return;
  applySettingDependencies();

  // A number of rows the server would quietly put back to 25 is said here instead.
  const control = $(`set-${f.key}`);
  if (f.type === 'rows' && !control.disabled && !control.checkValidity()) {
    settingsHint(t('setting.showMoreInvalid', { max: fmt(PAGE_ALL) }), true);
    return;
  }

  const patch = { [f.key]: readSettingControl(f) };
  if (f.allKey) patch[f.allKey] = $(`set-${f.allKey}`).checked;
  try {
    const d = await postJson('/api/settings', patch, 'saving failed');
    settings = d.settings;
    // The eligibility settings change every number on the page, not just the header.
    await Promise.all([loadState(), loadProfile()]);
    settingSaved();
    if (PRICING_SETTINGS.has(f.key)) offerRecompute();
  } catch (err) {
    settingsHint(err.message, true);
    renderSettingsFields();
  }
});

/** Whether this page has run the one-time Torus check (`torusCheck` in web/js/font.js). */
let torusChecked = false;

/** An installed Torus becomes the font once, saved for every tab and browser (#55). */
function checkInstalledTorus() {
  if (isStatic || torusChecked) return;
  const patch = torusCheck(app.config);
  if (!patch) return;
  torusChecked = true;
  if (patch.font) setPageFont(patch.font);
  postJson('/api/app-config', patch)
    .then((c) => (app = { ...app, config: c.config }))
    // Not saved: the next start checks again.
    .catch(() => {});
}

/**
 * An install setting, saved to data/config.json as it is changed. `redraw` reloads the page's
 * data, for the settings that change how scores and the profile are drawn.
 */
async function saveInstallSetting(patch, { redraw = true } = {}) {
  try {
    const c = await postJson('/api/app-config', patch, 'saving that failed');
    app = { ...app, config: c.config };
    if (redraw) await Promise.all([loadState(), loadProfile()]);
    settingSaved();
  } catch (err) {
    settingsHint(err.message, true);
    fillInstallSettings();
  }
}

/*
 * "Open in browser on start" belongs to the install rather than the profile: it decides what
 * happens before any profile is on screen.
 */
$('openBrowserSetting').onchange = () =>
  void saveInstallSetting({ openBrowser: $('openBrowserSetting').checked }, { redraw: false });

// The same answer as the switch in the flag menu, saved and redrawn the same way.
$('originalMetadataSetting').onchange = () => {
  chooseOriginalMetadata($('originalMetadataSetting').checked);
  settingSaved();
};

// The same profile colour as the banner pencil, also reachable from Settings -> Appearance.
$('profileHueSetting').oninput = () => {
  clearColourCode($('hueSettingCode'));
  pickHueSetting(Number($('profileHueSetting').value));
};
$('profileHueSetting').onchange = () => void saveHueSetting();
$('hueSettingCode').oninput = () => {
  const hue = typedHue($('hueSettingCode'));
  // Not a colour, or not yet: back to the saved one.
  pickHueSetting(hue ?? undefined);
};
$('hueSettingCode').onchange = () => {
  if (!colourCodeRefused($('hueSettingCode'), settingsHint)) void saveHueSetting();
};
$('profileHueResetSetting').onclick = () => {
  clearColourCode($('hueSettingCode'));
  pickHueSetting(null);
  void saveHueSetting();
};

// The star rating on score rows: hidden, or shown as text or as osu!'s badge (issue #38). A hidden
// star rating keeps how it would be shown.
$('starRatingSetting').onchange = () => {
  const choice = $('starRatingSetting').value;
  const starRating = choice !== 'off';
  const patch = { starRating };
  if (starRating) patch.starRatingBadge = choice === 'badge';
  // The note said where this is; changing it is as good as closing the note.
  if (starRating !== (app.config?.starRating === true)) dismissStarRatingNotice();
  void saveInstallSetting(patch);
};

// How score rows and the profile look (issues #30, #31 and #37), and other clients' mods where mods are picked.
// And whether the rank curves keep themselves current from data.ppy.sh (docs/rank-self-update.md).
for (const key of ['judgements', 'scoreBackgrounds', 'scoreThumbnails', 'otherClientMods', 'rankTiers', 'showCountryRank', 'showOnlineStats', 'updateRankEstimates']) {
  $(`${key}Setting`).onchange = () => void saveInstallSetting({ [key]: $(`${key}Setting`).checked });
}
// Reading osu!stable: its status line follows the switch, and the reader's own state a moment later.
$('readStableMemorySetting').onchange = async () => {
  await saveInstallSetting({ readStableMemory: $('readStableMemorySetting').checked });
  renderStableReading();
  setTimeout(() => void loadState().catch(() => {}), 3500);
};
$('lowerGradesSetting').onchange = () => void saveInstallSetting({ lowerGrades: $('lowerGradesSetting').value });
$('globalRankSourceSetting').onchange = () => void saveInstallSetting({ globalRankSource: $('globalRankSourceSetting').value });

/*
 * Settings -> Tracking -> osu! API: the player's own OAuth application. The app checks it with osu!
 * before keeping it, and never hands the secret back, so the box is empty once it is connected.
 */
async function loadOsuApi() {
  try {
    const r = await fetch('/api/osu-api');
    if (r.ok) renderOsuApi(await r.json());
  } catch {
    /* the app is stopping */
  }
}

function renderOsuApi(state) {
  $('osuApiConnect').hidden = state.connected && !state.refused;
  $('osuApiConnected').hidden = !state.connected;
  $('osuApiState').textContent = state.refused ? t('osuApi.refused') : t('osuApi.connected', { id: state.clientId });
  $('osuApiState').classList.toggle('is-error', state.refused);
}

$('osuApiForm').onsubmit = async (e) => {
  e.preventDefault();
  $('osuApiSave').disabled = true;
  settingsHint(t('osuApi.checking'));
  try {
    renderOsuApi(await postJson('/api/osu-api', { clientId: $('osuApiId').value, clientSecret: $('osuApiSecret').value }));
    $('osuApiForm').reset();
    settingSaved();
    await loadProfile();
  } catch (err) {
    settingsHint(err.message, true);
  } finally {
    $('osuApiSave').disabled = false;
  }
};
$('osuApiDisconnect').onclick = async () => {
  try {
    renderOsuApi(await postJson('/api/osu-api', { action: 'disconnect' }));
    settingSaved();
    await loadProfile();
  } catch (err) {
    settingsHint(err.message, true);
  }
};

/*
 * Settings -> Appearance -> Custom CSS: data/custom.css, read when Settings opens and saved with
 * Save, then loaded again by every open page (web/js/custom-css.js).
 */
async function loadCustomCss() {
  try {
    const r = await fetch('/api/custom-css');
    if (r.ok) $('customCssSetting').value = (await r.json()).css ?? '';
  } catch {
    /* the app stopped; the page says so elsewhere */
  }
}

$('customCssSave').onclick = async () => {
  $('customCssSave').disabled = true;
  try {
    const r = await fetch('/api/custom-css', { method: 'PUT', body: $('customCssSetting').value });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error ?? t('common.uploadFailed'));
    reloadCustomCss();
    settingSaved();
  } catch (err) {
    settingsHint(err.message, true);
  } finally {
    $('customCssSave').disabled = false;
  }
};

// A tab key in the box indents, as an editor does, rather than leaving it.
$('customCssSetting').addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
  e.preventDefault();
  document.execCommand('insertText', false, '  ');
});
// The section links kept at the top (#57): only the page's look, so nothing is drawn again.
$('stickySectionTabsSetting').onchange = () => {
  const stickySectionTabs = $('stickySectionTabsSetting').checked;
  applyStickySectionTabs({ stickySectionTabs });
  void saveInstallSetting({ stickySectionTabs }, { redraw: false });
};

/* --- Tangy's tweaks ------------------------------------------------------ */

const tweakBoxes = () => [...$('tweaksList').querySelectorAll('[data-tweak]')];

function renderTweaks() {
  const on = tweaksOn(app.config?.tweaks);
  for (const box of tweakBoxes()) box.checked = on.includes(box.dataset.tweak);
}

/** The page changes behind the dialog at once; what is ticked is kept. */
function saveTweaks() {
  const on = tweakBoxes().filter((box) => box.checked).map((box) => box.dataset.tweak);
  const tweaks = tweaksWith(app.config?.tweaks, on);
  app = { ...app, config: { ...app.config, tweaks } };
  applyTweaks(tweaks);
  void saveInstallSetting({ tweaks }, { redraw: false });
}

function tickAllTweaks(checked) {
  for (const box of tweakBoxes()) box.checked = checked;
  saveTweaks();
}

function closeTweaks() {
  $('tweaksModal').hidden = true;
  $('tweaksOpen').focus();
}

$('tweaksOpen').onclick = () => {
  renderTweaks();
  $('tweaksModal').hidden = false;
  tweakBoxes()[0].focus();
};
$('tweaksList').addEventListener('change', saveTweaks);
$('tweaksAll').onclick = () => tickAllTweaks(true);
$('tweaksNone').onclick = () => tickAllTweaks(false);
$('tweaksClose').onclick = closeTweaks;
closeOnBackdrop($('tweaksModal'), closeTweaks);

// Each Options shortcut can open its card directly or take the longer route through Settings.
for (const [key, id] of [
  ['profileBehavior', 'profileBehaviorSetting'],
  ['ppCalcBehavior', 'ppCalcBehaviorSetting'],
  ['backfillBehavior', 'backfillBehaviorSetting'],
  ['filterBehavior', 'filterBehaviorSetting'],
]) {
  $(id).onchange = () => void saveInstallSetting({ [key]: $(id).checked ? 'settings' : 'card' }, { redraw: false });
}

// How many decimals pp is shown with (issue #42), from its arrows or typed. Applied before the
// redraw, so the page is drawn with it rather than with what it was.
$('ppDecimalsSetting').onchange = () => {
  const box = $('ppDecimalsSetting');
  if (!box.checkValidity()) {
    settingsHint(t('installSettings.ppDecimalsInvalid', { max: fmt(MAX_PP_DECIMALS) }), true);
    return;
  }
  setPpDecimals(box.valueAsNumber);
  void saveInstallSetting({ ppDecimals: box.valueAsNumber });
};

/*
 * A score row's background (issue #45): its dim and blur, each a slider with its number beside
 * it, shown only while the backgrounds are on. Rows follow the slider as it moves; the value is
 * saved when it is let go or typed. Nothing is redrawn: the rows read both as variables.
 */
const COVER_CONTROLS = {
  dim: { slider: 'scoreBackgroundDimSlider', box: 'scoreBackgroundDimSetting', key: 'scoreBackgroundDim' },
  blur: { slider: 'scoreBackgroundBlurSlider', box: 'scoreBackgroundBlurSetting', key: 'scoreBackgroundBlur' },
};

/** The controls as `look` has them, and the dim and blur shown only with the backgrounds on. */
function fillCoverLook(look) {
  for (const [name, c] of Object.entries(COVER_CONTROLS)) {
    $(c.slider).value = String(look[name]);
    $(c.box).value = String(look[name]);
    setSliderFill($(c.slider));
  }
  $('scoreBackgroundOptions').hidden = !$('scoreBackgroundsSetting').checked;
}

/** The track filled up to the thumb, as the pp calculator's sliders are. */
function setSliderFill(slider) {
  const span = Number(slider.max) - Number(slider.min);
  slider.style.setProperty('--fill', `${span > 0 ? ((Number(slider.value) - Number(slider.min)) / span) * 100 : 0}%`);
}

/** What the controls say now, as a look; null when a box holds no number in range. */
function coverLookShown() {
  const look = {};
  for (const [name, c] of Object.entries(COVER_CONTROLS)) {
    if (!$(c.box).checkValidity()) return null;
    look[name] = $(c.box).valueAsNumber;
  }
  return look;
}

for (const [name, c] of Object.entries(COVER_CONTROLS)) {
  $(c.slider).oninput = () => {
    $(c.box).value = $(c.slider).value;
    setSliderFill($(c.slider));
    const look = coverLookShown();
    if (look) applyCoverLook(look);
  };
  // Arrow keys change a slider a step at a time: only the step it stops on is saved.
  let saving = 0;
  $(c.slider).onchange = () => {
    clearTimeout(saving);
    saving = setTimeout(() => void saveInstallSetting({ [c.key]: Number($(c.slider).value) }, { redraw: false }), 300);
  };
  $(c.box).onchange = () => {
    const look = coverLookShown();
    if (!look) {
      settingsHint(name === 'dim' ? t('installSettings.scoreBackgroundDimInvalid') : t('installSettings.scoreBackgroundBlurInvalid', { max: fmt(MAX_COVER_BLUR) }), true);
      return;
    }
    $(c.slider).value = String(look[name]);
    setSliderFill($(c.slider));
    applyCoverLook(look);
    void saveInstallSetting({ [c.key]: look[name] }, { redraw: false });
  };
}

$('scoreBackgroundsSetting').addEventListener('change', () => {
  $('scoreBackgroundOptions').hidden = !$('scoreBackgroundsSetting').checked;
});

// The typeface. Switching it restyles the page at once.
$('fontSetting').onchange = () => {
  const font = $('fontSetting').value;
  if (font === 'choose') {
    // Custom... only asks for a file: the list shows what is in use until one is chosen.
    fillInstallSettings();
    $('customFontFile').value = '';
    $('customFontFile').click();
    return;
  }
  if (setPageFont(font)) void saveInstallSetting({ font }, { redraw: false });
};

// me!'s own typeface.
$('aboutFontSetting').onchange = () => {
  const aboutFont = $('aboutFontSetting').value;
  applyAboutFont({ aboutFont });
  void saveInstallSetting({ aboutFont }, { redraw: false });
};

// A font file, tried in this browser first: one it cannot draw is never sent.
$('customFontFile').onchange = async () => {
  const file = $('customFontFile').files?.[0];
  if (!file) return;
  try {
    await new FontFace('osu! local profiles probe', await file.arrayBuffer()).load();
  } catch {
    settingsHint(t('installSettings.fontUnreadable'), true);
    return;
  }
  try {
    const r = await fetch(`/api/custom-font?name=${encodeURIComponent(file.name)}`, { method: 'PUT', body: file });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error ?? t('common.uploadFailed'));
    app = { ...app, config: d.config };
    applyConfigFont(app.config);
    applyStickySectionTabs(app.config);
    fillInstallSettings();
    settingSaved();
  } catch (err) {
    settingsHint(err.message, true);
  }
};

/* ------------------------------------------------------------ score actions */

/*
 * Pinning, ordering pins, and removing a score from the profile.
 *
 * Removing never deletes: the replay is still on disk, so a deleted row would come back on
 * the next ingest -- and with its dedupe key gone, it would come back looking new. The
 * server hides it instead, and the Settings dialog can put it back.
 */

let pinnedIds = [];

/* ------------------------------------------------------- favorite beatmaps */

/*
 * Favouriting is the profile's own list, never written to osu!. Adding asks osu.ppy.sh for
 * the set's details once (star ratings, modes, badges); offline the favourite is still kept
 * and its card is drawn from what is on this machine.
 */

/** Every favourited set id, for labelling the row menus. */
let favoriteSetIds = new Set();

async function favoriteAction(action, beatmapsetId) {
  if (!beatmapsetId) return;
  try {
    const d = await postJson('/api/favorites', { action, beatmapsetId });
    favoriteSetIds = new Set(d.favorites);
    toast(
      action === 'remove'
        ? t('favorites.removed')
        : d.detailsError
          ? t('favorites.addedOffline', { error: d.detailsError })
          : t('favorites.added'),
    );
    await loadProfile();
  } catch (err) {
    toast(err.message);
  }
}

// The heart on a card: favourite or unfavourite it.
document.addEventListener('click', (e) => {
  const unfav = e.target.closest('[data-unfavorite]');
  if (unfav) {
    e.preventDefault();
    void favoriteAction('remove', Number(unfav.dataset.unfavorite));
    return;
  }
  const fav = e.target.closest('[data-favorite]');
  if (!fav) return;
  e.preventDefault();
  void favoriteAction('add', Number(fav.dataset.favorite));
});

const scoreAction = (payload) => postJson('/api/scores', payload);

/**
 * A toast with what a removal or a restore did to the total pp (#62): said when the scores were all
 * in one ruleset and it moved, since one ruleset's pp means nothing beside another's.
 */
function withTotalChange(message, d) {
  const changes = Object.values(d?.ppChange ?? {});
  const change = changes.length === 1 ? fmtPpChange(changes[0]) : '';
  return change ? `${message} (${t('live.totalChange', { change })})` : message;
}

function closePlayMenu() {
  $('playMenu').hidden = true;
  $('playMenu').dataset.id = '';
  $('playMenu').dataset.ids = '';
  $('playMenu').dataset.key = '';
}

/** Which row a menu belongs to. Kind and id together: an incomplete play's id can equal a score's. */
const menuKey = (button) => `${button.dataset.kind ?? 'score'}:${button.dataset.id}`;

/**
 * Open the shared popover beside the button that asked for it.
 *
 * Positioned in page coordinates, so it scrolls with the row it belongs to -- in window
 * coordinates it stayed put on screen while the page scrolled away under it. Clamped to the
 * right edge, because the row is inside a panel that would otherwise clip it.
 *
 * A score row gets everything; an unfinished play has no score, so it offers the beatmap and
 * removing the play. Favouriting is offered wherever there is a beatmapset -- a
 * never-submitted map has none, and nothing to show a card for.
 */
function openPlayMenu(button) {
  // A shared copy offers only View Details, which an unfinished play does not have.
  if (isStatic && (button.dataset.kind ?? 'score') !== 'score') return;
  const menu = $('playMenu');
  const id = Number(button.dataset.id);
  const isScore = (button.dataset.kind ?? 'score') === 'score';
  const pinned = button.dataset.pinned === '1';
  const index = pinnedIds.indexOf(id);
  const setId = Number(button.dataset.set) || null;
  const favourite = setId !== null && favoriteSetIds.has(setId);
  // The score card's own menu: it is already the details, and has the download as a button.
  const inCard = button.dataset.context === 'card';

  menu.dataset.id = String(id);
  menu.dataset.kind = isScore ? 'score' : 'incomplete';
  menu.dataset.ids = button.dataset.ids ?? String(id);
  menu.dataset.key = menuKey(button);
  menu.dataset.set = setId === null ? '' : String(setId);
  menu.dataset.context = inCard ? 'card' : 'row';
  menu.querySelector('[data-act="pin"]').hidden = !isScore || pinned;
  menu.querySelector('[data-act="unpin"]').hidden = !isScore || !pinned;
  // osu-web's order: pin, View Details, Download Replay -- the last only when the score has
  // a replay, which an unfinished play never does.
  menu.querySelector('[data-act="details"]').hidden = !isScore || inCard;
  menu.querySelector('[data-act="replay"]').hidden = !isScore || inCard || button.dataset.replay !== '1';
  // The card has it as a button. An unfinished play opens its beatmap, when it has one.
  menu.dataset.md5 = button.dataset.md5 ?? '';
  menu.querySelector('[data-act="pp-calc"]').hidden = isStatic || inCard || (!isScore && menu.dataset.md5 === '');
  // The score's own page on osu!, for any score osu! has -- in a shared copy too.
  menu.dataset.osuUrl = isScore ? (button.dataset.osuUrl ?? '') : '';
  menu.querySelector('[data-act="osu"]').hidden = menu.dataset.osuUrl === '';
  // Sharing the score is the details card's: its link is its own page, and the image is it.
  for (const act of ['copy-link', 'save-image', 'copy-image']) {
    menu.querySelector(`[data-act="${act}"]`).hidden = !inCard;
  }
  // Reordering only means something for a pin that has somewhere to go, in the list itself.
  menu.querySelector('[data-act="move-up"]').hidden = !isScore || inCard || !pinned || index <= 0;
  menu.querySelector('[data-act="move-down"]').hidden =
    !isScore || inCard || !pinned || index < 0 || index >= pinnedIds.length - 1;
  menu.querySelector('[data-act="favorite"]').hidden = setId === null || favourite;
  menu.querySelector('[data-act="unfavorite"]').hidden = setId === null || !favourite;
  // Removable from a row, either kind; the card's own score is removed from its row too.
  menu.querySelector('[data-act="hide"]').hidden = false;
  menu.querySelector('[data-sep="hide"]').hidden = setId === null && !isScore;

  menu.hidden = false;
  const box = button.getBoundingClientRect();
  const width = menu.offsetWidth;
  const left = Math.max(8, Math.min(box.right - width, window.innerWidth - width - 8));
  menu.style.left = `${left + window.scrollX}px`;
  menu.style.top = `${box.bottom + 4 + window.scrollY}px`;
}

document.addEventListener('click', (e) => {
  const button = e.target.closest('[data-play-menu]');
  if (button) {
    e.stopPropagation();
    const open = !$('playMenu').hidden && $('playMenu').dataset.key === menuKey(button);
    closePlayMenu();
    if (!open) openPlayMenu(button);
    return;
  }
  if (!e.target.closest('#playMenu')) closePlayMenu();
});

// Its left edge is clamped to the window, which a resize moves.
window.addEventListener('resize', closePlayMenu);

$('playMenu').onclick = async (e) => {
  const button = e.target.closest('[data-act]');
  if (!button) return;
  const id = Number($('playMenu').dataset.id);
  const setId = Number($('playMenu').dataset.set);
  const fromCard = $('playMenu').dataset.context === 'card';
  const kind = $('playMenu').dataset.kind;
  const ids = ($('playMenu').dataset.ids ?? '').split(',').map(Number).filter(Number.isInteger);
  const act = button.dataset.act;
  closePlayMenu();

  // An unfinished play: every attempt the row stands for leaves the list and the play count.
  if (act === 'hide' && kind === 'incomplete') {
    try {
      await scoreAction({ action: 'hide', kind, ids });
      toast(
        ids.length === 1
          ? t('play.removed')
          : t('play.removedAttempts', { n: fmt(ids.length) }),
      );
      await Promise.all([loadProfile(), loadState()]);
    } catch (err) {
      toast(err.message);
    }
    return;
  }

  if (act === 'details') {
    void openScoreCard(id);
    return;
  }
  if (act === 'replay') {
    void downloadReplay(id);
    return;
  }
  if (act === 'pp-calc') {
    // An unfinished play has no score to read: its beatmap, in the ruleset on show, as a perfect play.
    if (kind === 'incomplete') void openPpCalculatorFor({ md5: $('playMenu').dataset.md5, mode });
    else void openScoreInPpCalculator(id);
    return;
  }
  if (act === 'osu') {
    const url = $('playMenu').dataset.osuUrl;
    // Only ever osu!'s own score pages: the server builds these, and nothing else may open.
    if (url && url.startsWith('https://osu.ppy.sh/scores/')) window.open(url, '_blank', 'noopener');
    return;
  }
  if (act === 'copy-link') {
    void copyScoreLink(id);
    return;
  }
  if (act === 'save-image') {
    void saveScoreImage(id);
    return;
  }
  if (act === 'copy-image') {
    void copyScoreImage(id);
    return;
  }
  if (act === 'favorite' || act === 'unfavorite') {
    await favoriteAction(act === 'favorite' ? 'add' : 'remove', setId);
    return;
  }

  try {
    if (act === 'move-up' || act === 'move-down') {
      const from = pinnedIds.indexOf(id);
      const to = act === 'move-up' ? from - 1 : from + 1;
      if (from < 0 || to < 0 || to >= pinnedIds.length) return;
      const next = [...pinnedIds];
      next.splice(to, 0, ...next.splice(from, 1));
      await scoreAction({ action: 'reorder', ids: next });
    } else {
      const d = await scoreAction({ action: act, id });
      if (act === 'hide') toast(withTotalChange(t('play.removed'), d));
      if (act === 'pin') toast(t('play.pinned'));
    }
    // A removed score has no details left to show; a pinned one's card has to say so.
    if (fromCard) {
      if (act === 'hide') closeScoreCard();
      else void openScoreCard(id);
    }
    await Promise.all([loadProfile(), loadState()]);
  } catch (err) {
    toast(err.message);
  }
};

/* ------------------------------------------------------------ score card */

/*
 * View Details. osu! opens a score in a page of its own; here it is a card over the profile,
 * so closing it leaves the page exactly as it was -- scrolled to the same row, with the same
 * sections expanded. Built by web/js/score-card.js from `/api/scores/<id>`.
 */
let scoreCardId = null;

async function openScoreCard(id) {
  const opening = scoreCardId !== id;
  scoreCardId = id;
  if (opening) {
    $('scoreCard').innerHTML = '<div class="score-modal__loading">Loading&hellip;</div>';
    $('scoreModal').hidden = false;
    $('scoreClose').focus();
  }
  try {
    const r = await fetch(`/api/scores/${id}`);
    const d = await r.json();
    if (!r.ok) throw new Error(d.error ?? t('play.notLoaded'));
    // Closed, or another score opened, while this one was on its way.
    if (scoreCardId !== id) return;
    $('scoreCard').innerHTML = scoreCard(d.score, cardOwner(d.owner), d.calculator);
  } catch (err) {
    if (scoreCardId !== id) return;
    closeScoreCard();
    toast(err.message);
  }
}

function closeScoreCard() {
  scoreCardId = null;
  $('scoreModal').hidden = true;
  $('scoreCard').innerHTML = '';
  if (!$('playMenu').hidden && $('playMenu').dataset.context === 'card') closePlayMenu();
}

$('scoreClose').onclick = closeScoreCard;
// A click beside the card -- on the backdrop itself, not anything on it -- closes it.
closeOnBackdrop($('scoreModal'), closeScoreCard);
// The menu is placed in page coordinates, so it cannot follow the card, which scrolls by itself.
$('scoreModal').querySelector('.score-modal').addEventListener('scroll', () => {
  if (!$('playMenu').hidden) closePlayMenu();
});

/*
 * A click anywhere on a score row opens its card, as a row on osu! opens the score's page. The
 * row's own links and buttons keep their jobs, and a drag that selected text is not a click.
 */
document.addEventListener('click', (e) => {
  const row = e.target.closest('.play-detail[data-score-id]');
  if (!row || e.defaultPrevented) return;
  if (e.target.closest('a, button, input, [data-play-menu], .play-detail__grip')) return;
  if (window.getSelection()?.toString()) return;
  void openScoreCard(Number(row.dataset.scoreId));
});

document.addEventListener('click', (e) => {
  const link = e.target.closest('[data-replay-download]');
  if (!link) return;
  e.preventDefault();
  void downloadReplay(Number(link.dataset.replayDownload));
});

/*
 * Dragging to reorder pins. Native HTML5 drag and drop, no library: the list is short, and
 * the menu's Move up / Move down does the same job for anyone not using a mouse.
 */
let draggingId = null;

$('pinnedPlays').addEventListener('dragstart', (e) => {
  const row = e.target.closest('[data-score-id]');
  if (!row) return;
  draggingId = Number(row.dataset.scoreId);
  row.classList.add('play-detail--dragging');
  e.dataTransfer.effectAllowed = 'move';
  // Firefox will not start a drag without data on the transfer.
  e.dataTransfer.setData('text/plain', row.dataset.scoreId);
});

$('pinnedPlays').addEventListener('dragover', (e) => {
  if (draggingId === null) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
});

$('pinnedPlays').addEventListener('drop', async (e) => {
  if (draggingId === null) return;
  e.preventDefault();
  const target = e.target.closest('[data-score-id]');
  const id = draggingId;
  draggingId = null;

  const from = pinnedIds.indexOf(id);
  const to = target ? pinnedIds.indexOf(Number(target.dataset.scoreId)) : pinnedIds.length - 1;
  if (from < 0 || to < 0 || from === to) {
    await loadProfile();
    return;
  }

  const next = [...pinnedIds];
  next.splice(to, 0, ...next.splice(from, 1));
  try {
    await scoreAction({ action: 'reorder', ids: next });
  } catch (err) {
    toast(err.message);
  }
  await loadProfile();
});

$('pinnedPlays').addEventListener('dragend', () => {
  draggingId = null;
  for (const el of $('pinnedPlays').querySelectorAll('.play-detail--dragging')) {
    el.classList.remove('play-detail--dragging');
  }
});

/* --------------------------------------------------------------- recompute */

/*
 * Scores tracked before the eligibility settings existed were never given a pp value for
 * anything osu! would not rank -- there was no reason to calculate one. So turning a
 * setting on can leave older plays missing from a section they now belong in, which looks
 * like a bug rather than a gap. Offer the fix at the moment it becomes relevant, and only
 * when there is actually something to fix.
 */
let recomputing = false;

function offerRecompute() {
  if (recomputing || staleScores === 0) return;
  if (!settings.includeUnrankedMods) return;

  const count = { n: fmt(staleScores) };
  const ok = confirm(
    `${plural(
      staleScores,
      () => t('recompute.staleOne', count),
      () => tOwn('recompute.staleFew', count),
      () => t('recompute.staleMany', count),
    )}\n\n` +
      `${t('recompute.ask')}\n\n` +
      t('recompute.nothingDeleted'),
  );
  if (!ok) return;
  void runRecompute();
}

/*
 * Which osu! release prices this profile's scores. After an update that brings an osu! pp
 * rework, scores priced before it are still on the old algorithm -- ranked and weighted
 * against new ones -- so Settings says how many, and offers to recalculate them all from
 * their replays with the calculator that is running now.
 */
function renderPpCalculator() {
  const v = ppCalculator.version;
  $('footerPp').hidden = v === null;
  // A rosu-pp rework (#66) is named as itself, not as an osu! release.
  $('footerPp').textContent = v ? (v.startsWith('rosu-pp ') ? `pp: ${v}` : `pp: osu! ${v}`) : '';
  $('ppCalculatorVersion').textContent = !v
    ? t('recompute.noCalculator')
    : v.startsWith('rosu-pp ')
      ? t('ppRosu.inUse', { rework: reworkName(v) })
    : v.startsWith('source ')
      ? t('ppSource.inUse', { version: sourceCommit(v) })
      : t('recompute.calculatorVersion', { version: v });
  const n = ppCalculator.outdated;
  $('ppCalculatorOutdated').hidden = !v || n === 0;
  const outdated = { n: fmt(n) };
  $('ppCalculatorOutdated').textContent = plural(
    n,
    () => t('recompute.outdatedOne', outdated),
    () => tOwn('recompute.outdatedFew', outdated),
    () => t('recompute.outdatedMany', outdated),
  );
  $('ppCalculatorAll').hidden = !v;
  // A recalculation of every score started here can be stopped (#56); a switch of calculator cannot.
  const stoppable = ppCalculator.recalculationStoppable === true;
  $('ppRecalculate').textContent = stoppable ? t('common.stop') : t('ppRecalculate');
  $('ppRecalculate').disabled = !stoppable && (recomputing || ppCalculator.recalculating === true);
  renderPpSource();
}

/*
 * The player's own osu! source, in place of the release (roadmap 5.70). `ppCalculator.source`
 * says what is in use and under way; `ppSourceNow` is what the folder would be labelled if it
 * were built now, asked for when Settings opens (it costs a call to git), so the page can offer
 * a rebuild once the source has changed. `ppSourceOutdated`, asked for with it: built by an earlier
 * version of the app, whose helper code can't answer all the pp calculator asks, so a rebuild too.
 */
let ppSourceNow = null;
let ppSourceOutdated = false;

async function loadPpSource() {
  if (!ppCalculator.source) return;
  try {
    const r = await fetch('/api/pp-source');
    if (!r.ok) return;
    const d = await r.json();
    ppCalculator = { ...ppCalculator, source: d };
    ppSourceNow = d.now ?? null;
    ppSourceOutdated = d.outdated === true;
    ppSourceBuilds = Array.isArray(d.builds) ? d.builds : [];
    ppRosu = d.rosu ?? null;
    renderPpSource();
  } catch {
    /* the panel shows what it already had */
  }
}

function renderPpSource() {
  const s = ppCalculator.source;
  $('ppSource').hidden = !s;
  if (!s) return;
  // A rosu-pp rework in use is not a folder: the folder box is for a source.
  const rework = s.source.startsWith('rosu-pp:');
  const inUse = s.source !== '' && !rework;
  const path = $('ppSourcePath');
  // The folder in use, unless the player is typing another one in.
  if (inUse && document.activeElement !== path && !path.value) path.value = s.source;

  const status = $('ppSourceStatus');
  status.classList.toggle('is-error', Boolean(s.error) && !s.building);
  let text = '';
  if (s.building) {
    text = t('ppSource.building', { source: s.building.source });
  } else if (s.error && !rosuAsked) {
    // A rosu-pp build or switch says why it failed in its own section, not as the source's.
    text = t('ppSource.failed', { error: s.error });
  } else if (inUse && ppSourceNow && s.version && ppSourceNow !== s.version) {
    // What is in use is said above, by the calculator's own line; this is only what is new.
    text = t('ppSource.changed');
  } else if (inUse && ppSourceOutdated) {
    text = t('ppSource.outdated');
  }
  status.hidden = text === '';
  status.textContent = text;
  if (s.building?.line) {
    const line = document.createElement('span');
    line.className = 'pp-source__line';
    line.textContent = s.building.line;
    status.append(line);
  }

  const busy = Boolean(s.building) || recomputing || ppCalculator.recalculating === true;
  const same = inUse && path.value.trim() !== '' && samePath(path.value, s.source);
  const button = $('ppSourceUse');
  if (button.dataset.armed !== '1') {
    button.textContent = same ? t('ppSource.rebuild') : t('ppSourceUse');
  }
  // In use and unchanged: there is nothing to build.
  button.disabled = busy || path.value.trim() === ''
    || (same && (!ppSourceNow || ppSourceNow === s.version) && !ppSourceOutdated && !s.error);
  $('ppSourceRelease').hidden = s.source === '';
  $('ppSourceRelease').disabled = busy;
  renderPpSourceBuilds(busy);
  renderPpRosu(s, busy);
}

/*
 * rosu-pp's osu!standard reworks (#66): built on this computer with Rust, never shipped. Get Rust
 * when cargo isn't here, Build, then a rework to Use, which recalculates every score as a source does.
 */
let ppRosu = null;

function renderPpRosu(s, busy) {
  const r = ppRosu;
  $('ppRosu').hidden = !r;
  if (!r) return;
  const building = s.building?.source === 'rosu-pp';
  const current = s.source.startsWith('rosu-pp:') ? s.source.slice('rosu-pp:'.length) : null;

  $('ppRosuGetRust').hidden = r.cargo;
  $('ppRosuBuild').hidden = !r.cargo;
  $('ppRosuBuild').disabled = busy;
  if ($('ppRosuBuild').dataset.armed !== '1') {
    $('ppRosuBuild').textContent = r.built ? t('ppRosu.buildAgain') : t('ppRosu.build');
  }

  const status = $('ppRosuStatus');
  const failed = !building && rosuAsked && Boolean(s.error);
  status.classList.toggle('is-error', failed);
  let text = '';
  if (building) text = t('ppRosu.building');
  else if (failed) text = t('ppRosu.failed', { error: s.error });
  else if (!r.cargo) text = t('ppRosu.needsRust');
  else if (r.built && r.outdated) text = t('ppRosu.outdated');
  status.hidden = text === '';
  status.textContent = text;
  if (building && s.building.line) {
    const line = document.createElement('span');
    line.className = 'pp-source__line';
    line.textContent = s.building.line;
    status.append(line);
  }

  const select = $('ppRosuRework');
  if (select.options.length !== r.reworks.length) {
    // Newest first, by the month each went live.
    select.innerHTML = [...r.reworks].reverse().map((date) => `<option value="${escapeHtml(date)}">${escapeHtml(reworkName(date))}</option>`).join('');
    if (current) select.value = current;
  }
  $('ppRosuPick').hidden = !r.built || r.outdated;
  const use = $('ppRosuUse');
  if (use.dataset.armed !== '1') use.textContent = select.value === current ? t('ppRosu.inUseShort') : t('ppRosu.use');
  use.disabled = busy || select.value === current;
}

/** Whether this page asked for the last rosu-pp build or switch, so its failure is this page's to say. */
let rosuAsked = false;

$('ppRosuRework').onchange = () => renderPpSource();

$('ppRosuBuild').onclick = async () => {
  rosuAsked = true;
  try {
    const d = await postJson('/api/pp-source', { buildRosu: true }, 'could not build rosu-pp');
    ppCalculator = { ...ppCalculator, source: d };
  } catch (err) {
    ppCalculator = { ...ppCalculator, source: { ...ppCalculator.source, error: err.message } };
  }
  renderPpSource();
};

$('ppRosuUse').onclick = () => {
  rosuAsked = true;
  void switchPpSource($('ppRosuUse'), `rosu-pp:${$('ppRosuRework').value}`, t('ppSource.confirmUse'));
};

/** The builds kept (#54), from the last time Settings asked: switched to or deleted with a second press. */
let ppSourceBuilds = [];

function renderPpSourceBuilds(busy) {
  $('ppSourceBuilds').hidden = ppSourceBuilds.length === 0;
  $('ppSourceBuildList').innerHTML = ppSourceBuilds
    .map((b) => {
      const name = escapeHtml(b.name);
      const meta = [b.source, new Date(b.builtAt).toLocaleDateString(currentLocale())]
        .concat(b.outdated ? [t('ppSource.buildOutdated')] : [])
        .map(escapeHtml)
        .join(' &middot; ');
      const use = b.inUse
        ? `<span class="pp-source__in-use">${escapeHtml(t('ppSource.buildInUse'))}</span>`
        : `<button type="button" data-use-build="${name}"${busy || b.outdated ? ' disabled' : ''}>${escapeHtml(t('ppSource.useBuild'))}</button>`;
      return `<div class="removed-row">
        <div class="removed-row__detail">
          <div class="u-ellipsis">${escapeHtml(sourceCommit(b.version))}</div>
          <div class="removed-row__meta u-ellipsis" title="${escapeHtml(b.source)}">${meta}</div>
        </div>
        ${use}
        <button type="button" class="removed-row__delete" data-forget-build="${name}"${b.inUse || busy ? ' disabled' : ''}
                title="${escapeHtml(t('ppSource.deleteBuild'))}" aria-label="${escapeHtml(t('ppSource.deleteBuild'))}">
          <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="7" width="9" height="2" rx="1" fill="currentColor"/></svg>
        </button>
      </div>`;
    })
    .join('');
}

$('ppSourceBuildList').onclick = async (e) => {
  const use = e.target.closest('[data-use-build]');
  const forget = e.target.closest('[data-forget-build]');
  const button = use ?? forget;
  if (!button || button.disabled) return;
  // Switching recalculates every score, and deleting can't be undone: each takes a second press.
  if (!armed(button, use ? t('ppSource.confirmUse') : t('removed.deleteConfirm'))) return;
  rosuAsked = false;
  button.disabled = true;
  try {
    if (use) {
      const d = await postJson('/api/pp-source', { build: use.dataset.useBuild }, 'could not switch the calculator');
      ppCalculator = { ...ppCalculator, source: d };
    } else {
      const d = await postJson('/api/pp-source', { forget: forget.dataset.forgetBuild }, 'could not delete it');
      ppCalculator = { ...ppCalculator, source: d };
      ppSourceBuilds = Array.isArray(d.builds) ? d.builds : ppSourceBuilds;
    }
  } catch (err) {
    ppCalculator = { ...ppCalculator, source: { ...ppCalculator.source, error: err.message } };
  }
  renderPpSource();
};

/** A source's label without its prefix, where the sentence around it already says "source". */
const sourceCommit = (version) => version.replace(/^source /, '');

/** The same folder, however it was typed: case and trailing slashes aside. */
const samePath = (a, b) => {
  const norm = (p) => p.trim().replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
};

$('ppSourcePath').oninput = () => renderPpSource();

/** Switching recalculates every score in every profile, so it takes a second press to mean it. */
async function switchPpSource(button, source, question) {
  if (!armed(button, question)) return;
  button.dataset.armed = '0';
  button.classList.remove('is-armed');
  try {
    const d = await postJson('/api/pp-source', { source }, 'could not switch the calculator');
    ppCalculator = { ...ppCalculator, source: d };
  } catch (err) {
    ppCalculator = { ...ppCalculator, source: { ...ppCalculator.source, error: err.message } };
  }
  renderPpSource();
}

// The source's own buttons: what fails next is the source's to say.
$('ppSourceUse').onclick = () => {
  rosuAsked = false;
  void switchPpSource($('ppSourceUse'), $('ppSourcePath').value.trim(), t('ppSource.confirmUse'));
};
$('ppSourceRelease').onclick = () => {
  rosuAsked = false;
  void switchPpSource($('ppSourceRelease'), '', t('ppSource.confirmRelease'));
};

$('ppRecalculate').onclick = () => {
  if (ppCalculator.recalculationStoppable === true) {
    void stopJob('recalculation', $('ppRecalculate'));
    return;
  }
  closeSettings();
  void runRecompute(true);
};

/** What a finished recalculation did, for its toast. */
function recomputeDone(d) {
  const updated = { n: fmt(d.updated) };
  return (
    plural(
      d.updated,
      () => t('recompute.doneOne', updated),
      () => tOwn('recompute.doneFew', updated),
      () => t('recompute.doneMany', updated),
    ) +
    (d.gainedPp > 0
      ? t('recompute.gained', { n: fmtPp(d.gainedPp) })
      : '') +
    (d.skipped > 0
      ? t('recompute.skipped', { n: fmt(d.skipped) })
      : '')
  );
}

/*
 * `all` is every score of every profile, and is announced by the `recompute` event it sends
 * to every open page (see below) rather than here -- the same run starts by itself after an
 * update that brings a new calculator, with no page having asked for it.
 */
async function runRecompute(all = false) {
  recomputing = true;
  if (all) ppCalculator = { ...ppCalculator, recalculationStoppable: true };
  toast(t('recompute.running'));
  try {
    const d = await postJson('/api/recompute', { confirm: true, all }, 'recompute failed');
    if (!all) toast(recomputeDone(d));
  } catch (err) {
    toast(t('recompute.failed', { error: err.message }));
  } finally {
    recomputing = false;
    await Promise.all([loadState(), loadProfile()]);
  }
}

/* ---------------------------------------------------------------- profiles */

let profiles = [];

const profileHint = (message, isError) => {
  hint('profileHint', message, isError);
  hint('settingsProfileHint', message, isError);
};

/** A row's up and down arrows, which move it one place in the list. None with one profile. */
function profileMoveButtons(p, index) {
  if (profiles.length < 2) return '';
  const arrow = (by, label, first) => `<button type="button" data-act="move" data-by="${by}" data-id="${p.id}"
      title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"${first ? ' disabled' : ''}>
      <svg viewBox="0 0 448 512" aria-hidden="true"><path fill="currentColor" d="${CHEVRON_UP_PATH}"${
        by > 0 ? ` transform="${CHEVRON_FLIP}"` : ''
      }/></svg></button>`;
  return `<div class="profile-row__move">
    ${arrow(-1, t('profiles.moveUp'), index === 0)}
    ${arrow(1, t('profiles.moveDown'), index === profiles.length - 1)}
  </div>`;
}

function renderProfiles() {
  const html = profiles
    .map((p, index) => {
      const count = { n: fmt(p.scoreCount) };
      const plays =
        p.scoreCount === 1
          ? t('profiles.onePlay', count)
          : t('profiles.plays', count);
      const since = new Date(p.trackingSince).toLocaleDateString(currentLocale());
      // The only profile cannot be deleted: the app must always have somewhere to write.
      const canDelete = profiles.length > 1;
      const deleteLabel = canDelete ? t('profiles.delete') : t('profiles.onlyProfile');
      return `<div class="profile-row${p.active ? ' profile-row--active' : ''}"${p.active ? ' aria-current="true"' : ''}>
        ${profileMoveButtons(p, index)}
        ${p.active ? `<div class="profile-row__name">${escapeHtml(p.name)}<span class="profile-row__meta">${plays} &middot; ${escapeHtml(
            t('profiles.since', { date: since }),
          )}</span></div>` : `<button type="button" class="profile-row__name" data-act="switch" data-id="${p.id}" aria-label="${escapeHtml(t('profiles.switchTo'))}: ${escapeHtml(p.name)}">${escapeHtml(p.name)}<span class="profile-row__meta">${plays} &middot; ${escapeHtml(
            t('profiles.since', { date: since }),
          )}</span></button>`}
        <div class="profile-row__actions">
          <label class="profile-row__track">
            <span>${escapeHtml(t('profiles.track'))}</span>
            <input type="checkbox" data-act="tracking" data-id="${p.id}"${p.tracking || p.active ? ' checked' : ''}${
              p.active ? ' disabled' : ''
            } aria-label="${escapeHtml(`${t('profiles.track')} ${p.name}`)}">
          </label>
          <button type="button" class="danger profile-row__delete" data-act="delete" data-id="${p.id}"
                  aria-label="${escapeHtml(deleteLabel)}"
                  title="${escapeHtml(deleteLabel)}"${canDelete ? '' : ' disabled'}>
            <svg viewBox="0 0 448 512" aria-hidden="true" focusable="false"><path fill="currentColor" d="M432 32H312l-9.4-18.7A24 24 0 0 0 281.1 0H166.8a23.72 23.72 0 0 0-21.4 13.3L136 32H16A16 16 0 0 0 0 48v32a16 16 0 0 0 16 16h416a16 16 0 0 0 16-16V48a16 16 0 0 0-16-16zM53.2 467a48 48 0 0 0 47.9 45h245.8a48 48 0 0 0 47.9-45L416 128H32z"/></svg>
          </button>
        </div>
      </div>`;
    })
    .join('');
  $('profileList').innerHTML = html;
  $('settingsProfileList').innerHTML = html;
}

async function profileAction(payload) {
  const data = await postJson('/api/profiles', payload);
  if (data.profiles) {
    profiles = data.profiles;
    renderProfiles();
  }
  return data;
}

/** Open the profile switcher in the chosen presentation. Identity editing stays in Settings. */
function openProfiles() {
  // A shared copy is read-only.
  if (isStatic) return;
  setMenuOpen(false);
  $('newProfileName').value = '';
  $('profileCreateChoice').hidden = true;
  $('settingsNewProfileName').value = '';
  $('settingsProfileCreateChoice').hidden = true;
  profileHint(' ');
  renderProfiles();
  if (app.config?.profileBehavior === 'settings') openSettings('profile');
  else {
    $('profilesModal').hidden = false;
    $('profilesClose').focus();
  }
}

$('optProfiles').onclick = () => openProfiles();
$('profilesClose').onclick = () => { $('profilesModal').hidden = true; };
$('profilesEdit').onclick = () => {
  $('profilesModal').hidden = true;
  openSettings('profile');
};
closeOnBackdrop($('profilesModal'), () => { $('profilesModal').hidden = true; });
async function handleProfileListClick(e, list) {
  // Each row's name switches to it; the arrows and the trash are buttons of their own.
  const button = e.target.closest('[data-act]');
  if (!button || button.disabled || !['move', 'delete', 'switch'].includes(button.dataset.act)) return;
  const id = Number(button.dataset.id);
  const profile = profiles.find((p) => p.id === id);
  if (!profile) return;

  try {
    if (button.dataset.act === 'move') {
      const by = Number(button.dataset.by);
      await profileAction({ action: 'move', id, by });
      // The list is drawn again: focus stays on the arrow just used, or its pair at an end.
      const arrows = [...list.querySelectorAll(`[data-act="move"][data-id="${id}"]`)];
      (arrows.find((a) => Number(a.dataset.by) === by && !a.disabled) ?? arrows.find((a) => !a.disabled))?.focus();
      return;
    }

    if (button.dataset.act === 'switch' && !profile.active) {
      // A switch tracks only the profile switched to: with others ticked, that is worth a warning.
      const othersTicked = profiles.some((p) => p.tracking && !p.active);
      await profileAction({ action: 'switch', id });
      toast(othersTicked ? t('profiles.trackingReset', { name: profile.name }) : t('profiles.nowTracking', { name: profile.name }));
      await Promise.all([loadState(), loadProfile()]);
      renderProfileEdit();
      profileHint(t('profiles.switched', { name: profile.name }));
      return;
    }

    if (button.dataset.act === 'delete') {
      const doomed = { name: profile.name, n: profile.scoreCount };
      const warning =
        profile.scoreCount > 0
          ? `${
              profile.scoreCount === 1
                ? t('profiles.deleteOneAsk', doomed)
                : t('profiles.deleteManyAsk', doomed)
            }\n\n${t('profiles.deleteWarning')}`
          : t('profiles.deleteEmptyAsk', doomed);
      if (!confirm(warning)) return;
      const data = await profileAction({ action: 'delete', id, confirm: true });
      toast(t('profiles.deletedToast', {
        name: profile.name,
        n: fmt(data.deletedScores),
      }));
      await Promise.all([loadState(), loadProfile()]);
      renderProfileEdit();
      profileHint(t('profiles.deleted', { name: profile.name }));
    }
  } catch (err) {
    profileHint(err.message, true);
  }
}

$('profileList').onclick = (e) => void handleProfileListClick(e, $('profileList'));
$('settingsProfileList').onclick = (e) => void handleProfileListClick(e, $('settingsProfileList'));

/** A row's Track box: which profiles live plays are recorded into, from either list. */
async function handleProfileTrackingChange(e, list) {
  const input = e.target.closest('input[data-act="tracking"]');
  if (!input) return;
  const ids = [...list.querySelectorAll('input[data-act="tracking"]:checked')].map((checkbox) =>
    Number(checkbox.dataset.id),
  );
  try {
    await profileAction({ action: 'tracking', ids });
    profileHint(' ');
  } catch (err) {
    input.checked = !input.checked;
    profileHint(err.message, true);
  }
}
$('profileList').onchange = (e) => void handleProfileTrackingChange(e, $('profileList'));
$('settingsProfileList').onchange = (e) => void handleProfileTrackingChange(e, $('settingsProfileList'));

/*
 * Create asks how the new profile starts (#51): fresh, or as a copy of a profile, the one in use
 * picked to begin with. Renaming is Edit profile's, so the list itself only switches and deletes.
 */
function beginProfileCreate(manager) {
  const name = $(manager.name).value.trim();
  if (!name) {
    profileHint(t('profiles.needName'), true);
    $(manager.name).focus();
    return;
  }
  $(manager.copyFrom).innerHTML = profiles
    .map((p) => `<option value="${p.id}"${p.active ? ' selected' : ''}>${escapeHtml(p.name)}</option>`)
    .join('');
  $(manager.choice).hidden = false;
  $(manager.startFresh).focus();
}

const PROFILE_MANAGERS = [
  { name: 'newProfileName', create: 'profileCreate', choice: 'profileCreateChoice', copyFrom: 'profileCopyFrom', startFresh: 'profileStartFresh', duplicate: 'profileDuplicate' },
  { name: 'settingsNewProfileName', create: 'settingsProfileCreate', choice: 'settingsProfileCreateChoice', copyFrom: 'settingsProfileCopyFrom', startFresh: 'settingsProfileStartFresh', duplicate: 'settingsProfileDuplicate' },
];
for (const manager of PROFILE_MANAGERS) {
  $(manager.create).onclick = () => beginProfileCreate(manager);
  $(manager.startFresh).onclick = () => void createProfile(null, manager);
  $(manager.duplicate).onclick = () => void createProfile(Number($(manager.copyFrom).value), manager);
  $(manager.name).onkeydown = (e) => { if (e.key === 'Enter') $(manager.create).click(); };
  $(manager.name).oninput = () => { $(manager.choice).hidden = true; };
}

/** A new profile, fresh or a copy of `copyFrom` (an id), switched to at once. */
async function createProfile(copyFrom, manager) {
  const name = $(manager.name).value.trim();
  if (!name) return;
  for (const id of [manager.startFresh, manager.duplicate]) $(id).disabled = true;
  try {
    const othersTicked = profiles.some((p) => p.tracking && !p.active);
    await profileAction({ action: 'create', name, ...(copyFrom === null ? {} : { copyFrom }) });
    $(manager.name).value = '';
    $(manager.choice).hidden = true;
    toast(othersTicked ? t('profiles.trackingReset', { name }) : t('profiles.createdToast', { name }));
    await Promise.all([loadState(), loadProfile()]);
    renderProfileEdit();
    profileHint(t('profiles.created', { name }));
  } catch (err) {
    profileHint(err.message, true);
  } finally {
    for (const id of [manager.startFresh, manager.duplicate]) $(id).disabled = false;
  }
}

/* ------------------------------------------------------- export and backup */

/*
 * Both are plain downloads, from Share & export and Settings -> System. Navigating rather than fetching lets the browser handle the
 * save dialog and the filename from content-disposition, and keeps a 20MB database out
 * of the page's memory.
 */
/* Export to a spreadsheet: the browser saves what the server sends as an attachment. */
$('shareCsv').onclick = () => {
  // In the language the page is in: the export's headers follow it.
  window.location.href = `/api/export/scores.csv?lang=${encodeURIComponent(currentLocale())}`;
  toast(t('backup.exportingAs', { format: '.csv' }));
};
$('shareXlsx').onclick = () => {
  window.location.href = `/api/export/profile.xlsx?lang=${encodeURIComponent(currentLocale())}`;
  toast(t('backup.exportingAs', { format: '.xlsx' }));
};

$('shareExport').onclick = () => {
  window.location.href = '/api/export';
  toast(t('backup.exporting'));
};

$('shareBackup').onclick = () => {
  window.location.href = '/api/backup';
  toast(t('backup.backingUp'));
};

$('openDataFolder').onclick = async () => {
  try {
    await postJson('/api/data-folder/open', {}, t('backup.openFailed'));
  } catch (err) {
    settingsHint(err.message, true);
  }
};

/*
 * Restore, in two steps: the file is uploaded and checked, the page says which profiles it
 * holds, and only a yes applies it. Applying restarts the app, because the backup is swapped
 * in before the database opens (dotnet/App/Backup.cs), and this page reloads once it is back.
 */
$('shareRestore').onclick = () => {
  $('restoreFile').value = '';
  $('restoreFile').click();
};

$('restoreFile').onchange = async () => {
  const file = $('restoreFile').files?.[0];
  if (!file) return;
  $('shareRestore').disabled = true;
  settingsHint(t('restore.checking'));
  try {
    const r = await fetch('/api/restore', { method: 'PUT', body: file });
    const staged = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(staged.error ?? t('restore.failed'));

    const lines = staged.profiles.map((p) => {
      const values = { name: p.name, n: fmt(p.plays) };
      return plural(
        p.plays,
        () => t('restore.profileOne', values),
        () => tOwn('restore.profileFew', values),
        () => t('restore.profileMany', values),
      );
    });
    if (!confirm(`${t('restore.ask')}\n\n${lines.join('\n')}\n\n${t('restore.nothingDeleted')}`)) {
      await fetch('/api/restore', { method: 'DELETE' });
      settingsHint(t('restore.cancelled'));
      return;
    }

    const before = await (await fetch('/api/app')).json();
    const applied = await postJson('/api/restore/apply', {}, t('restore.failed'));
    if (!applied.restarting) {
      settingsHint(t('restore.restartYourself'));
      return;
    }
    settingsHint(t('restore.restarting'));
    await reloadWhenRestarted(before.pid);
  } catch (err) {
    settingsHint(err.message, true);
  } finally {
    $('shareRestore').disabled = false;
  }
};

/** Reload once a different process answers, or call `notBack` after a minute. */
async function reloadWhenRestarted(pid, notBack = () => settingsHint(t('restore.restartYourself'))) {
  for (let waited = 0; waited < 60; waited += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      const now = await (await fetch('/api/app')).json();
      if (now.pid !== pid) {
        location.reload();
        return;
      }
    } catch {
      /* not back yet */
    }
  }
  notBack();
}

/*
 * Settings -> System -> Reset (issue #48). Each is asked once, then applied by restarting, as a
 * restore is: it happens before the database opens (dotnet/App/AppReset.cs). The page's own
 * state in this browser goes with the settings, so it starts as a new install's does.
 */
const APP_RESET_ASK = {
  settings: () => t('appReset.askSettings'),
  profiles: () => t('appReset.askProfiles'),
  index: () => t('appReset.askIndex'),
  app: () => t('appReset.askApp'),
};

for (const button of document.querySelectorAll('[data-app-reset]')) {
  button.addEventListener('click', async () => {
    const part = button.dataset.appReset;
    if (!confirm(`${APP_RESET_ASK[part]()}\n\n${t('appReset.cannotBeUndone')}`)) return;
    const buttons = document.querySelectorAll('[data-app-reset]');
    for (const b of buttons) b.disabled = true;
    try {
      const before = await (await fetch('/api/app')).json();
      const staged = await postJson('/api/reset', { parts: [part], confirm: true }, t('appReset.failed'));
      if (part === 'settings' || part === 'app') {
        try {
          localStorage.clear();
          sessionStorage.clear();
        } catch {
          /* storage blocked: nothing kept to clear */
        }
      }
      if (!staged.restarting) {
        settingsHint(t('appReset.restartYourself'));
        return;
      }
      settingsHint(t('appReset.restarting'));
      await reloadWhenRestarted(before.pid, () => settingsHint(t('appReset.restartYourself')));
    } catch (err) {
      settingsHint(err.message, true);
    } finally {
      for (const b of buttons) b.disabled = false;
    }
  });
}

/* ------------------------------------------------------ import past plays */

/*
 * The range to import, as the server takes it: `since` 0 for the earliest play on this
 * computer, `until` null for now. Either end, ticked, stands open; untouched, its date is used.
 */
const sinceValue = () =>
  $('backfillFromEarliest').checked ? 0 : new Date($('backfillSince').value).getTime();
const untilValue = () =>
  $('backfillToNow').checked ? null : new Date($('backfillUntil').value).getTime();

/** What is wrong with the range, or null when it can be checked. */
function rangeProblem() {
  const since = sinceValue();
  const until = untilValue();
  if (!Number.isFinite(since) || (until !== null && !Number.isFinite(until))) return t('backfill.badDate');
  if (until !== null && until <= since) return t('backfill.badRange');
  return null;
}

/**
 * Show each end as it stands: a ticked end hides its date, so every date on screen is one the
 * import will use. All lights up whenever the range is everything, however it got there.
 */
function renderRange() {
  const earliest = $('backfillFromEarliest').checked;
  const now = $('backfillToNow').checked;
  $('backfillSince').hidden = earliest;
  $('backfillUntil').hidden = now;
  $('backfillEverything').hidden = !earliest;
  if (earliest && now) markPreset('all');
  else if (earliest || !now) markPreset(null);
}

/** Any change to the cutoff invalidates the preview, so its counts and choices go. */
function resetBackfillPreview(message) {
  $('backfillSummary').innerHTML = message;
  $('backfillSources').hidden = true;
  $('backfillSources').innerHTML = '';
  renderBackfillButtons();
}

/** Every kind of past play: what Import brings in when no preview has offered a choice. */
const ALL_SOURCES = ['replays', 'unfinished', 'attempts'];

/** The kinds a preview offered that are still ticked, or null with no preview on screen. */
function tickedSources() {
  if ($('backfillSources').hidden) return null;
  return [...$('backfillSources').querySelectorAll('input[data-source]:checked')];
}

/** A preview or a batch of replay files in progress, which hold the buttons meanwhile. */
let backfillChecking = false;
let backfillFilesImporting = false;

/**
 * The dialog's buttons. Import needs no preview: it is held only while something is running,
 * or when nothing could be imported (every kind unticked).
 */
function renderBackfillButtons() {
  const running = importRunning();
  const busy = running || backfillChecking || backfillFilesImporting;
  const ticked = tickedSources();
  const total = ticked === null ? null : ticked.reduce((sum, box) => sum + Number(box.dataset.count), 0);
  // While an import runs, from a range or from files, the button stops it (#56).
  const stoppable = running || backfillFilesImporting;
  $('backfillCheck').disabled = busy;
  $('backfillConfirm').disabled = stoppable ? backfillStopping : busy || total === 0;
  $('backfillChooseFiles').disabled = backfillFilesImporting;
  $('backfillConfirm').textContent = stoppable
    ? t('common.stop')
    : total > 0
      ? t('backfill.importN', { n: fmt(total) })
      : t('backfill.import');
  // While it runs, closing the dialog cancels nothing, so the button does not say Cancel.
  $('backfillCancel').textContent = running ? t('backfill.close') : t('backfillCancel');
}

/**
 * Each kind of past play a preview found, a ticked box with its count. Replays, unfinished plays
 * osu! counted and attempts osu! could not submit are separate choices because they are separate
 * decisions: last week's offline retries say nothing about wanting last week's replays too.
 */
function renderBackfillSources(counts) {
  const kinds = [
    ['replays', t('backfill.finishedPlays'), counts.replays],
    ['unfinished', t('backfill.unfinishedPlays'), counts.unfinished],
    ['attempts', t('backfill.unsubmittedPlays'), counts.attempts],
  ].filter(([, , n]) => n > 0);
  $('backfillSources').innerHTML = kinds
    .map(
      ([kind, label, n]) =>
        `<label class="checkgroup__item"><input type="checkbox" data-source="${kind}" data-count="${n}" checked> ${escapeHtml(label)} (${fmt(n)})</label>`,
    )
    .join('');
  $('backfillSources').hidden = kinds.length === 0;
  renderBackfillButtons();
}

$('backfillSources').onchange = renderBackfillButtons;

/** Whether this import should be judged by the play tracking filter. */
const backfillApplyFilter = () => $('backfillFiltered').checked;

/*
 * Every osu! install is looked in. Which clients and player names an import takes is the play
 * tracking filter's to say (its Clients and Player names), which the callout above the box opens.
 */

/**
 * What ticking the box would actually do, said under it: a filter that is set and narrowing
 * something, applied or not, or none at all, when the box changes nothing.
 */
function renderBackfillFilterHint() {
  const hint = $('backfillFilterHint');
  if (!filterNarrowing) {
    hint.textContent = t('backfill.noFilterSet');
    return;
  }
  hint.textContent = backfillApplyFilter() ? t('backfill.filterApplies') : t('backfill.filterOff');
}

$('backfillFiltered').onchange = () => {
  renderBackfillFilterHint();
  // The counts came from the other answer, so they are no longer the ones this would import.
  resetBackfillPreview(t('backfill.filterChanged'));
};

/* The way to the filter itself. One dialog at a time, so this closes on the way. */
$('backfillOpenFilter').onclick = () => {
  closeBackfill();
  void openFilter();
};

/** A preset: the last `hours` up to now, or with 'all' every play there is. */
function applyPreset(hours) {
  $('backfillFromEarliest').checked = hours === 'all';
  $('backfillToNow').checked = true;
  if (hours !== 'all') $('backfillSince').value = localDateTimeInput(Date.now() - hours * 3600_000);
  markPreset(hours);
  renderRange();
}

function openBackfill() {
  setMenuOpen(false);
  // Opened again while an import runs: as it was left, with the progress showing.
  if (importRunning()) {
    $('backfillModal').hidden = false;
    renderImporting(importState);
    $('backfillConfirm').scrollIntoView({ block: 'nearest' });
    $('backfillCancel').focus({ preventScroll: true });
    return;
  }
  applyPreset(3);
  $('backfillUntil').value = '';
  // Ticked every time it opens: an import agreeing with live tracking is the default, and a
  // decision to bypass the filter should be made for the import in front of you.
  $('backfillFiltered').checked = true;
  renderBackfillFilterHint();
  resetBackfillPreview(t('backfill.pickATime'));
  $('backfillModal').hidden = false;
  // From the top: Cancel is at the bottom, and focusing it would scroll the dialog there.
  $('backfillModal').querySelector('.modal').scrollTop = 0;
  $('backfillCancel').focus({ preventScroll: true });
}

/** Closing only hides it. An import that is running carries on, shown in the cover's corner. */
function closeBackfill() {
  $('backfillModal').hidden = true;
  if (importState) renderImporting(importState);
}

/** Light the preset the range came from: a number of hours, 'all', or null for none. */
function markPreset(hours) {
  for (const b of $('backfillPresets').querySelectorAll('button')) {
    b.classList.toggle('active', hours === 'all' ? 'all' in b.dataset : Number(b.dataset.hours) === hours);
  }
}

$('optBackfill').onclick = () => {
  if (app.config?.backfillBehavior === 'settings') openSettings('tracking', { section: 'settingsBackfillOpen' });
  else openBackfill();
};
$('settingsBackfillOpen').onclick = openBackfill;
$('backfillCancel').onclick = closeBackfill;
closeOnBackdrop($('backfillModal'), closeBackfill);

$('backfillPresets').onclick = (e) => {
  const b = e.target.closest('[data-hours], [data-all]');
  if (!b) return;
  applyPreset('all' in b.dataset ? 'all' : Number(b.dataset.hours));
  resetBackfillPreview(t('backfill.cutoffChanged'));
};

/* A date typed by hand is a range of your own, so no preset is lit any more. */
$('backfillSince').onchange = $('backfillUntil').onchange = () => {
  markPreset(null);
  resetBackfillPreview(t('backfill.cutoffChanged'));
};

$('backfillFromEarliest').onchange = () => {
  // Opening From again starts where it was, or at a day ago if it never had a date.
  if (!$('backfillFromEarliest').checked && !$('backfillSince').value) {
    $('backfillSince').value = localDateTimeInput(Date.now() - 24 * 3600_000);
  }
  renderRange();
  resetBackfillPreview(t('backfill.cutoffChanged'));
};

$('backfillToNow').onchange = () => {
  // An end is picked starting from now: the one moment certain to be after any From.
  if (!$('backfillToNow').checked && !$('backfillUntil').value) {
    $('backfillUntil').value = localDateTimeInput(Date.now());
  }
  renderRange();
  resetBackfillPreview(t('backfill.cutoffChanged'));
};

$('backfillCheck').onclick = async () => {
  const problem = rangeProblem();
  if (problem) {
    resetBackfillPreview(problem);
    return;
  }
  const since = sinceValue();
  const until = untilValue();

  backfillChecking = true;
  renderBackfillButtons();
  $('backfillSummary').textContent = t('backfill.scanning');
  try {
    const d = await postJson(
      '/api/backfill/preview',
      { since, until, applyFilter: backfillApplyFilter() },
      'preview failed',
    );

    /*
     * The tracking filter applies to an import too, so the preview has to account for it: the
     * answer to "why would only three of forty come in" is the filter, and switching it off is
     * the way to import everything.
     */
    // The star rating is the one criterion the preview does not check -- it costs a call to
    // osu!'s calculator per play -- so when it is set, the count is an upper bound and says so.
    const unchecked = d.starsUnchecked
      ? ` ${t('backfill.starsUnchecked')}`
      : '';

    // lazer's logs: the unfinished plays osu! counted and the attempts it could not submit.
    const log = d.log ?? { unfinished: 0, attempts: 0, alreadyTracked: 0, unresolved: 0, filtered: 0 };
    const found = d.importable + log.unfinished + log.attempts;
    const tracked = d.duplicates + log.alreadyTracked;
    const declined = d.filtered + log.filtered;
    /*
     * A count and its noun, as one translated sentence per noun and number. Gluing an "s"
     * onto a translated word is an English habit that produces nonsense everywhere else.
     *
     * Written out at each site rather than behind a helper taking key names: a key that is
     * not a literal argument to `t()` is one scripts/build-i18n.mjs cannot see, and a key
     * nothing can see is a key nobody notices has gone missing.
     */
    const replays = (n) =>
      n === 1 ? t('backfill.oneReplay', { n: fmt(n) }) : t('backfill.manyReplays', { n: fmt(n) });
    const plays = (n) =>
      n === 1 ? t('backfill.onePlay', { n: fmt(n) }) : t('backfill.manyPlays', { n: fmt(n) });
    const unfinishedPlays = (n) =>
      n === 1
        ? t('backfill.oneUnfinished', { n: fmt(n) })
        : t('backfill.manyUnfinished', { n: fmt(n) });
    /*
     * The tracking filter applies to an import too, so the preview says what it would decline:
     * the answer to "why only three of forty" is the filter, and switching it off imports them.
     */
    const filtered =
      declined > 0
        ? ` ${t('backfill.wouldBeFiltered', { n: fmt(declined) })}`
        : '';
    /*
     * Replays somebody else set. osu! caches the ones you watch in the same folders as the
     * ones you play, so a scan finds both -- and an import that brings in fewer plays than
     * the folder holds has to say why, or it just looks broken. Naming the players is the
     * quickest way to recognise them as replays you watched.
     */
    const others = d.otherPlayers ?? [];
    const otherTotal = others.reduce((n, p) => n + p.count, 0);
    const otherNames = others
      .slice(0, 3)
      .map((p) => p.name)
      .join(', ');
    const watched =
      otherTotal > 0
        ? ` ${t('backfill.othersFound', {
          replays: replays(otherTotal),
        })}` +
          `${
            otherNames
              ? ` (${otherNames}${
                  others.length > 3
                    ? t('backfill.andMore', { n: others.length - 3 })
                    : ''
                })`
              : ''
          }` +
          ` ${t('backfill.othersExplained')}`
        : '';

    if (found === 0) {
      resetBackfillPreview(
        tracked > 0 || declined > 0
          ? `${escapeHtml(t('backfill.nothingToImport'))}${escapeHtml(
              tracked > 0
                ? ` ${t('backfill.alreadyTracked', {
                  plays: plays(tracked),
                })}`
                : '',
            )}${escapeHtml(filtered)}${escapeHtml(watched)}`
          : `${escapeHtml(t('backfill.nonePlaysFound', { n: fmt(d.scanned) }))}${escapeHtml(watched)}`,
      );
      return;
    }

    const span =
      d.earliest && d.latest
        ? ` ${t('backfill.span', {
          from: new Date(d.earliest).toLocaleString(currentLocale()),
          to: new Date(d.latest).toLocaleString(currentLocale()),
        })}`
        : '';
    const dupes =
      tracked > 0
        ? ` ${t('backfill.leftAlone', { n: fmt(tracked) })}`
        : '';
    // A logged play on a beatmap no longer installed has no mode to be filed under.
    const unresolved =
      log.unresolved > 0
        ? ` ${t('backfill.unresolved', {
          plays: unfinishedPlays(log.unresolved),
        })}`
        : '';
    $('backfillSummary').innerHTML =
      t('backfill.foundHeadline', {
        plays: escapeHtml(plays(found)),
      }) +
      `${escapeHtml(span)}${escapeHtml(dupes)}${escapeHtml(filtered)}${escapeHtml(watched)}${escapeHtml(
        unresolved,
      )}${escapeHtml(unchecked)} ${escapeHtml(t('backfill.untick'))}`;
    renderBackfillSources({ replays: d.importable, unfinished: log.unfinished, attempts: log.attempts });
  } catch (err) {
    resetBackfillPreview(t('backfill.checkFailed', {
      error: escapeHtml(err.message),
    }));
  } finally {
    backfillChecking = false;
    renderBackfillButtons();
  }
};

/*
 * Import, with or without a preview first. Without one, every kind of past play comes in, as a
 * preview would have offered them all ticked. What it brought in is said by the `backfill`
 * event, so a page reloaded meanwhile hears it too.
 */
$('backfillConfirm').onclick = async () => {
  if (importRunning() || backfillFilesImporting) {
    backfillStopping = true;
    renderBackfillButtons();
    if (importRunning()) void stopJob('import');
    return;
  }
  const problem = rangeProblem();
  if (problem) {
    resetBackfillPreview(problem);
    return;
  }
  const since = sinceValue();
  const until = untilValue();
  const sources = tickedSources()?.map((box) => box.dataset.source) ?? ALL_SOURCES;
  // Shown as running at once; the server's own progress follows.
  renderImporting({ active: true, phase: 'scanning', scanned: 0, files: 0, done: 0, total: 0, origin: 'import' });
  try {
    await postJson(
      '/api/backfill',
      { since, until, confirm: true, sources, applyFilter: backfillApplyFilter() },
      'import failed',
    );
    closeBackfill();
  } catch (err) {
    resetBackfillPreview(t('backfill.importFailed', {
      error: escapeHtml(err.message),
    }));
    // Closed meanwhile, so the dialog's summary would go unseen.
    if ($('backfillModal').hidden) toast(t('backfill.importFailed', { error: err.message }));
    // Refused, or failed part-way: whether anything is still running is the server's to say.
    await loadState();
  }
};

/*
 * Replay files, chosen or dropped: downloaded ones, say, that osu! no longer has.
 *
 * Imported one at a time as they upload, each through the same checks as a range (the server's
 * /api/replays), with the filter box above deciding the filter's say. Choosing the files is
 * the decision, so there is no preview to confirm; what came of them is said in the summary,
 * and what was turned away is under Plays not tracked, where it can be tracked anyway.
 */
const isReplayFile = (file) => /\.osr$/i.test(file.name);

async function importReplayFiles(files) {
  const replays = files.filter(isReplayFile);
  const tally = { added: 0, already: 0, filtered: 0, others: 0, unreadable: 0, notReplays: files.length - replays.length };
  if (replays.length === 0) {
    resetBackfillPreview(escapeHtml(t('files.noneWereReplays')));
    return;
  }

  backfillFilesImporting = true;
  backfillStopping = false;
  renderBackfillButtons();
  try {
    for (const [i, file] of replays.entries()) {
      // Stop (#56): the files sent so far stay imported.
      if (backfillStopping) break;
      $('backfillSummary').textContent = t('files.importing', { n: fmt(i + 1), total: fmt(replays.length) });
      const r = await fetch(`/api/replays${backfillApplyFilter() ? '' : '?applyFilter=0'}`, { method: 'POST', body: file });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) tally.unreadable++;
      else if (d.status === 'added') tally.added++;
      else if (d.status === 'filtered') tally.filtered++;
      else if (d.reason === 'another-player') tally.others++;
      else if (d.reason === 'unparseable') tally.unreadable++;
      else tally.already++;
    }
  } catch (err) {
    resetBackfillPreview(t('backfill.importFailed', { error: escapeHtml(err.message) }));
    return;
  } finally {
    backfillFilesImporting = false;
    renderBackfillButtons();
  }

  /*
   * One sentence per outcome, each written out for the counts it can have -- see the note on
   * `replays` in the Check handler for why a noun is never pluralised by gluing on an "s".
   */
  const parts = [
    replays.length > 1
      ? t('files.importedOf', { n: fmt(tally.added), total: fmt(replays.length) })
      : tally.added === 1
        ? t('files.importedTheOne')
        : t('files.notImported'),
  ];
  if (tally.already > 0) parts.push(t('files.already', { n: fmt(tally.already) }));
  if (tally.filtered > 0) parts.push(t('files.filtered', { n: fmt(tally.filtered) }));
  if (tally.others > 0) parts.push(t('files.others', { n: fmt(tally.others) }));
  if (tally.filtered + tally.others > 0) parts.push(t('files.seeNotTracked'));
  if (tally.unreadable > 0) parts.push(t('files.unreadable', { n: fmt(tally.unreadable) }));
  if (tally.notReplays > 0) parts.push(t('files.notReplays', { n: fmt(tally.notReplays) }));
  // Through resetBackfillPreview: a range checked before is no longer what it would import.
  resetBackfillPreview(escapeHtml(parts.join(' ')));
  if (tally.added > 0) {
    toast(
      plural(
        tally.added,
        () => t('backfill.importedOne', { n: fmt(tally.added) }),
        () => tOwn('backfill.importedFew', { n: fmt(tally.added) }),
        () => t('backfill.importedMany', { n: fmt(tally.added) }),
      ),
    );
  }
  await Promise.all([loadProfile(), loadState()]);
}

$('backfillChooseFiles').onclick = () => $('backfillFileInput').click();
$('backfillFileInput').onchange = () => {
  const files = [...$('backfillFileInput').files];
  // Cleared, so choosing the same files again is still a change.
  $('backfillFileInput').value = '';
  if (files.length > 0) void importReplayFiles(files);
};

/*
 * Dropping, anywhere on the dialog or the dimmed page behind it. Only a drag that carries files
 * lights it up, and the dialog says what letting go will do; the browser's own handling --
 * opening the file in the tab -- is prevented only for those.
 */
{
  const modal = $('backfillModal');
  const panel = modal.querySelector('.modal');
  const carriesFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  let depth = 0;
  const lit = (on) => {
    panel.dataset.dropLabel = t('files.dropToImport');
    panel.classList.toggle('is-dropping', on);
  };
  modal.addEventListener('dragenter', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    depth++;
    lit(true);
  });
  modal.addEventListener('dragover', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  modal.addEventListener('dragleave', (e) => {
    if (!carriesFiles(e)) return;
    // Enter and leave fire for every child crossed, so only the last leave turns it off.
    depth = Math.max(0, depth - 1);
    if (depth === 0) lit(false);
  });
  modal.addEventListener('drop', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    depth = 0;
    lit(false);
    if ($('backfillChooseFiles').disabled) return;
    void importReplayFiles([...e.dataTransfer.files]);
  });
}

/*
 * Import past plays -> Import from a score link.
 *
 * Checked, then imported: the check shows what the score is and whose, and nothing is written
 * until Import is pressed for that same link. Somebody else's score takes a second press, as
 * Track anyway does. The score is then priced here and announced like any play that arrives.
 */
let checkedLink = null;

const linkSummary = (html) => {
  $('scoreLinkSummary').innerHTML = html;
};

function openScoreLink() {
  $('scoreLinkInput').value = '';
  checkedLink = null;
  $('scoreLinkImport').disabled = true;
  linkSummary(escapeHtml(t('scoreLinkModal.pasteFirst')));
  $('scoreLinkModal').hidden = false;
  $('scoreLinkInput').focus();
}

const closeScoreLink = () => {
  $('scoreLinkModal').hidden = true;
};

$('backfillScoreLink').onclick = openScoreLink;
$('scoreLinkCancel').onclick = closeScoreLink;
closeOnBackdrop($('scoreLinkModal'), closeScoreLink);
// A different link is a different score: Import waits for it to be checked.
$('scoreLinkInput').oninput = () => {
  checkedLink = null;
  $('scoreLinkImport').disabled = true;
};
$('scoreLinkInput').onkeydown = (e) => {
  if (e.key === 'Enter') $('scoreLinkCheck').click();
};

$('scoreLinkCheck').onclick = async () => {
  const link = $('scoreLinkInput').value.trim();
  if (!link) return;
  $('scoreLinkCheck').disabled = true;
  linkSummary(escapeHtml(t('scoreLink.checking')));
  try {
    const d = await postJson('/api/score-link/check', { link });
    const facts = [
      d.grade,
      pct(d.accuracy),
      `${fmt(d.maxCombo)}x`,
      d.mods,
      d.osuPp != null ? t('scoreLink.osuPp', { pp: fmtPp(d.osuPp) }) : null,
      new Date(d.playedAt).toLocaleString(currentLocale()),
    ].filter(Boolean);
    const notes = [];
    if (d.already) notes.push(t('scoreLink.already'));
    else if (d.yours === false) notes.push(t('scoreLink.notYours', { player: d.player }));
    linkSummary(
      `<b>${escapeHtml(original(d.title, d.titleOriginal))}</b><br>` +
        `${escapeHtml(facts.join(' · '))}<br>` +
        `${escapeHtml(t('scoreLink.setBy', { player: d.player || t('live.someoneElse') }))}` +
        (notes.length ? `<br><span class="warn-text">${escapeHtml(notes.join(' '))}</span>` : ''),
    );
    checkedLink = link;
    $('scoreLinkImport').disabled = d.already;
    $('scoreLinkImport').dataset.others = d.yours === false ? '1' : '0';
  } catch (err) {
    linkSummary(escapeHtml(err.message));
  } finally {
    $('scoreLinkCheck').disabled = false;
  }
};

$('scoreLinkImport').onclick = async () => {
  const button = $('scoreLinkImport');
  if (checkedLink === null) return;
  if (button.dataset.others === '1' && !armed(button, t('scoreLink.importOthers'))) return;
  button.disabled = true;
  $('scoreLinkCheck').disabled = true;
  linkSummary(escapeHtml(t('scoreLink.importing')));
  try {
    const d = await postJson('/api/score-link', { link: checkedLink });
    if (d.status === 'added') {
      closeScoreLink();
      // With its replay when this computer still had the one osu! wrote, which then stands in
      // for the one built from the link.
      const imported = {
        title: original(d.score.title, d.score.titleOriginal),
        pp: d.score.pp != null ? fmtPp(d.score.pp) : '-',
      };
      resetBackfillPreview(
        escapeHtml(d.replay ? t('scoreLink.importedWithReplay', imported) : t('scoreLink.imported', imported)),
      );
      await Promise.all([loadProfile(), loadState()]);
    } else {
      linkSummary(escapeHtml(t('scoreLink.already')));
    }
  } catch (err) {
    linkSummary(escapeHtml(err.message));
    button.disabled = false;
  } finally {
    $('scoreLinkCheck').disabled = false;
  }
};

/*
 * Import past plays -> Manually enter a score (web/js/manual-entry.js). What is added is shown
 * in the import dialog, and the profile read again.
 */
$('backfillManual').onclick = () =>
  openManual(async (d) => {
    resetBackfillPreview(
      escapeHtml(t('manual.added', {
        title: original(d.score.title, d.score.titleOriginal),
        pp: d.score.pp != null ? fmtPp(d.score.pp) : '-',
      })),
    );
    await Promise.all([loadProfile(), loadState()]);
  });

/* ---------------------------------------------------- play tracking filter */

/*
 * Options -> Play tracking filter, and Settings -> Tracking. The dialog itself lives in
 * web/js/tracking-filter.js; this is only the wiring, and the marks that say a filter is on.
 *
 * The marks matter more than they look: the filter is the one setting whose effect cannot be
 * undone later, so a profile that has one on must be able to see that from the Options menu
 * rather than by wondering where a play went. `filterNarrowing` comes from the server, which
 * asks dotnet/App/Settings/TrackingFilter.cs -- the page does not decide that for itself.
 */
function renderFilterMenu() {
  const button = $('optFilter');
  button.classList.toggle('menu__marked', Boolean(filterNarrowing));
  button.title = filterNarrowing ? t('filter.menuOn') : t('filter.menuOff');
  renderFilterStatus();
}

/** Under the filter's name in Settings -> Tracking, and the mark beside Tracking. */
function renderFilterStatus() {
  $('filterStatus').textContent = filterNarrowing ? t('filter.menuOn') : t('filter.menuOff');
  $('navFilterMark').hidden = !filterNarrowing;
}

/** Over Settings, which stays open beneath it. */
async function openFilter() {
  // The names its Player names lists (roadmap 5.84). Without them it still opens, with the
  // names already ticked or added.
  const found = await identityAction({ action: 'names' }).catch(() => null);
  openTrackingFilter({
    filter: settings.trackingFilter,
    ownNames: settings.ownNames,
    found,
    hasLazer: installKinds.includes('lazer'),
    clientsWithOwnMods,
    otherClientMods: app.config?.otherClientMods === true,
    otherClientModsNote: app.config?.otherClientModsNote !== false,
    onDismissClientModsNote: async () => {
      try {
        const c = await postJson('/api/app-config', { otherClientModsNote: false }, 'saving that failed');
        app = { ...app, config: c.config };
      } catch (err) {
        toast(err.message);
      }
    },
    playsFiltered,
    onSaved: async (saved) => {
      settings = saved;
      await loadState();
    },
  });
}

$('settingsFilterOpen').onclick = () => void openFilter();
// The quicker way to it, alone rather than over Settings.
$('optFilter').onclick = () => {
  setMenuOpen(false);
  if (app.config?.filterBehavior === 'settings') openSettings('tracking', { section: 'filterRow' });
  else void openFilter();
};


/* Options -> pp calculator. The dialog lives in web/js/pp-calculator.js. */

/** Whether the calculator starts a play with Classic: this profile's, changed from the calculator itself. */
async function savePpCalcClassic(on) {
  settings = { ...settings, ppCalcClassic: on };
  try {
    const d = await postJson('/api/settings', { ppCalcClassic: on }, 'saving that failed');
    settings = d.settings;
  } catch (err) {
    toast(err.message);
  }
}

$('optPpCalc').onclick = () => {
  setMenuOpen(false);
  if (app.config?.ppCalcBehavior === 'settings') openSettings('scores', { section: 'settingsOpenPpCalculator' });
  else openPpCalculator(mode);
};
$('settingsOpenPpCalculator').onclick = () => openPpCalculator(mode);

/**
 * A score in the calculator, from its menu or its card: its beatmap, mods and judgements. The
 * card closes first, since the calculator is the next thing to read and Escape closes the top one.
 */
async function openScoreInPpCalculator(id) {
  try {
    const r = await fetch(`/api/scores/${id}`);
    const d = await r.json();
    if (!r.ok) throw new Error(d.error ?? t('play.notLoaded'));
    if (!$('scoreModal').hidden) closeScoreCard();
    await openPpCalculatorFor(scorePlay(d.score));
  } catch (err) {
    toast(err.message);
  }
}

document.addEventListener('click', (e) => {
  const button = e.target.closest('[data-pp-calc]');
  if (!button || isStatic) return;
  e.preventDefault();
  void openScoreInPpCalculator(Number(button.dataset.ppCalc));
});

$('filterCancel').onclick = closeTrackingFilter;
$('filterReset').onclick = resetTrackingFilter;
$('filterSave').onclick = () => void saveTrackingFilter();
closeOnBackdrop($('filterModal'), closeTrackingFilter);

/* --------------------------------------------------------- reset profile */

let resetting = false;

function openReset() {
  setMenuOpen(false);
  const plays = stats?.playcount ?? 0;
  $('resetSummary').textContent =
    plays > 0
      ? plays === 1
        ? t('reset.oneWarning', { n: fmt(plays) })
        : t('reset.manyWarning', { n: fmt(plays) })
      : t('reset.nothingWarning');
  $('resetModal').hidden = false;
  $('resetCancel').focus();
}

function closeReset() {
  if (resetting) return;
  $('resetModal').hidden = true;
}

// From Settings -> Profile, under Edit profile, since it only touches the profile being tracked.
// Settings closes first, so the question is not asked from behind it.
$('profileReset').onclick = () => {
  closeSettings();
  openReset();
};
$('resetCancel').onclick = closeReset;
// Clicking the dimmed background cancels; clicking inside the dialog does not.
closeOnBackdrop($('resetModal'), closeReset);

$('resetConfirm').onclick = async () => {
  if (resetting) return;
  resetting = true;
  $('resetConfirm').disabled = true;
  $('resetCancel').disabled = true;
  $('resetConfirm').textContent = 'Erasing...';
  try {
    const data = await postJson('/api/profile/reset', { confirm: true }, 'reset failed');
    toast(
      plural(
        data.deleted,
        () => t('reset.doneOne', { n: fmt(data.deleted) }),
        () => tOwn('reset.doneFew', { n: fmt(data.deleted) }),
        () => t('reset.doneMany', { n: fmt(data.deleted) }),
      ),
    );
  } catch (err) {
    toast(t('reset.failed', { error: err.message }));
  } finally {
    resetting = false;
    $('resetConfirm').disabled = false;
    $('resetCancel').disabled = false;
    $('resetConfirm').textContent = 'Erase and start fresh';
    $('resetModal').hidden = true;
    await Promise.all([loadProfile(), loadState()]);
  }
};

/* ------------------------------------------------------------------- SSE */

/*
 * One EventSource per tab, and a browser allows only six connections to an origin at once
 * (HTTP/1.1). A stream held open by every tab therefore spends the whole budget: at six tabs
 * nothing is left for the page itself, and a reload hangs forever with no error to show for
 * it. So only a *visible* tab keeps its stream; a hidden one gives the connection back and
 * picks a fresh one up when it returns, reloading to cover whatever it missed meanwhile.
 */
const handlers = {};
const on = (type, fn) => {
  handlers[type] = fn;
};

let es = null;

function openEvents() {
  if (es || quitHere) return;
  es = new EventSource('/api/events');
  for (const [type, fn] of Object.entries(handlers)) es.addEventListener(type, fn);
  /*
   * The stream is the first thing to notice the app going -- quit from its tray icon, or
   * restarting for an update. EventSource retries on its own, so the notice goes as soon as a
   * retry connects, and the page re-reads whatever changed while it was away.
   */
  es.addEventListener('error', () => {
    if (!document.hidden) showStopped(false);
  });
  es.addEventListener('open', () => {
    if ($('stoppedNotice').hidden) return;
    $('stoppedNotice').hidden = true;
    loadState();
    loadProfile();
  });
}

function closeEvents() {
  es?.close();
  es = null;
}
/**
 * A play declined for another profile ticked Track: said with that profile's name, since it was
 * turned away there and nowhere on this page says so (AGENTS.md: every declined play is announced).
 * A play recorded there needs no word: the profile in view always records it too.
 */
function inProfile(play, text) {
  if (play.profileId == null || play.profileId === profile?.id) return text;
  const name = profiles.find((p) => p.id === play.profileId)?.name;
  return name ? t('live.inProfile', { name, text }) : text;
}

on('online-rank', () => {
  void loadProfile();
  if (!$('settingsModal').hidden) void loadOsuApi();
});

on('score', (e) => {
  const s = JSON.parse(e.data);
  if (s.profileId != null && s.profileId !== profile?.id) {
    loadState();
    return;
  }
  // A play can now carry pp without counting toward the profile. Saying which keeps the
  // toast from reading as "+120pp" when the total underneath it has not moved.
  const counted = s.ranked || (settings.includeUnrankedMods && s.mapRanked);
  const shownPp = counting?.preferStrippedPp && s.ppNomod != null ? s.ppNomod : s.pp;
  const pp =
    shownPp == null
      ? ''
      : `${fmtPp(shownPp)}pp${counted ? '' : ` ${t('live.notCounted')}`}`;
  // What it did to the total, when it moved it (#62).
  const change = fmtPpChange(s.profilePpChange);
  const total = change ? t('live.totalChange', { change }) : '';
  toast(
    `${s.grade} ${pct(s.accuracy)} ${pp} ${total} - ${original(s.title, s.titleOriginal)}`.replace(/\s+/g, ' '),
  );
  if (s.mode === mode) {
    loadProfile();
    refreshScoreList();
  }
  loadState();
});
/*
 * A play that was started and never finished. It moves the play count and the charts, so
 * the page has to reload -- but there is nothing to put in a toast beyond which map it was,
 * and no grade or accuracy, because lazer keeps none of that for a play it discards.
 */
on('incomplete', (e) => {
  const play = JSON.parse(e.data);
  if (play.profileId != null && play.profileId !== profile?.id) {
    loadState();
    return;
  }
  // An attempt osu! could not submit may not count at all, depending on the setting, so the
  // toast says which kind it was rather than reading like a counted play.
  toast(
    play.unsubmitted
      ? t('live.notSubmitted', { title: original(play.title, play.titleOriginal) })
      : t('live.didntFinish', { title: original(play.title, play.titleOriginal) }),
  );
  if (play.mode === mode) loadProfile();
  loadState();
});
/*
 * A play the tracking filter declined. Announced, because nothing else will ever mention it:
 * no row is written, so a silent drop is indistinguishable from tracking having stopped. The
 * criterion is named, so a filter set one notch too tight says which notch.
 */
on('filtered', (e) => {
  const play = JSON.parse(e.data);
  toast(inProfile(play, t('live.notTracked', {
    criterion: play.criterion,
    title: original(play.title, play.titleOriginal),
  })));
  loadState();
});
/*
 * A replay turned away as someone else's, or because it could not be read. Announced for the
 * same reason: nothing is written, and a play of your own refused by mistake would otherwise
 * just never appear. The name is the one in the replay, so a wrong one is recognisable.
 */
on('refused', (e) => {
  const play = JSON.parse(e.data);
  toast(inProfile(play,
    play.reason === 'another-player'
      ? t('live.otherPlayer', {
          player: play.player || t('live.someoneElse'),
          title: original(play.title, play.titleOriginal),
        })
      : t('live.unreadable'),
  ));
  loadState();
});
on('tracking', (e) => setTracking(JSON.parse(e.data).tracking));
on('reset', () => {
  loadProfile();
  loadState();
});
/*
 * An import can add dozens of scores at once, so it refreshes the page rather than announcing
 * each one the way a live play does, and says once what it brought in. Said here rather than
 * by the Import button, so a page reloaded or a dialog closed while it ran still hears it.
 */
on('backfill', (e) => {
  const d = JSON.parse(e.data);
  const total = d.imported + (d.unfinished ?? 0) + (d.attempts ?? 0);
  toast(
    (d.stopped ? `${t('common.stopped')} ` : '') +
    plural(
      total,
      () => t('backfill.importedOne', { n: fmt(total) }),
      () => tOwn('backfill.importedFew', { n: fmt(total) }),
      () => t('backfill.importedMany', { n: fmt(total) }),
    ) +
      (d.filtered > 0
        ? t('backfill.importedFiltered', {
            n: fmt(d.filtered),
          })
        : ''),
  );
  loadProfile();
  loadState();
});
// How far an import of past plays has got, from this page or any other.
on('importing', (e) => renderImporting(JSON.parse(e.data)));
on('osu-import', (e) => renderOsuImport(JSON.parse(e.data)));
/*
 * The same, for the import a launch runs by itself when the profile asks it to. Announced,
 * unlike the one above: nobody pressed a button for this one, so scores appearing without a
 * word would read as the app doing something it was not asked to.
 */
on('caught-up', (e) => {
  const r = JSON.parse(e.data);
  const added = r.imported + r.unfinished + r.attempts;
  if (added > 0) {
    toast(
      plural(
        added,
        () => t('catchUp.doneOne'),
        () => tOwn('catchUp.doneFew', { n: fmt(added) }),
        () => t('catchUp.doneMany', { n: fmt(added) }),
      ),
    );
  }
  loadProfile();
  loadState();
});
on('profiles', () => {
  loadProfile();
  loadState();
});
on('tracking-profiles', () => loadState());
// Settings only change the header, but a second tab open on the same profile should not
// be left showing the old country.
on('indexing', (e) => renderIndexing(JSON.parse(e.data)));
on('settings', () => loadState());
on('identity', () => loadState());
// A second tab should read the install's options as they now are.
// Custom CSS saved, here or in another tab.
on('custom-css', () => reloadCustomCss());
on('app-config', (e) => {
  const before = app.config ?? {};
  app = { ...app, config: JSON.parse(e.data) };
  applyConfigFont(app.config);
  applyStickySectionTabs(app.config);
  applyCoverLook(coverLook(app.config));
  renderUpdate();
  // Changed in another tab: redraw the score rows, the rank's colour and the grade counts.
  const redraw = ['starRating', 'starRatingBadge', 'judgements', 'scoreBackgrounds', 'scoreThumbnails', 'rankTiers', 'showCountryRank', 'showOnlineStats', 'lowerGrades'].some((key) => before[key] !== app.config?.[key]);
  if (redraw) void loadProfile();
});
// Pin, unpin and remove all change what the page should be showing.
// Another tab favouriting or unfavouriting changes this one's cards and menus.
on('favorites', () => loadProfile());
// Metadata enrichment is deliberately asynchronous after local favorite imports. Refresh at a
// modest cadence while the queue drains, then once more when it becomes idle, so placeholder
// cards turn into full osu! cards without reloading the page for every individual request.
let favoriteMetadataRefreshAt = 0;
on('favorite-metadata', (e) => {
  const status = JSON.parse(e.data);
  const now = Date.now();
  if (status.pending === 0 || now - favoriteMetadataRefreshAt >= 5000) {
    favoriteMetadataRefreshAt = now;
    loadProfile();
  }
});
// The linked account's own beatmapsets, asked for again (#64).
on('beatmapsets', () => loadProfile());
// Medals copied from osu!: shown, never announced as unlocked -- see forgetAnnouncedMedals.
on('medals', () => {
  forgetAnnouncedMedals();
  loadProfile();
});
on('scores', () => {
  loadProfile();
  loadState();
  refreshScoreList();
});
/*
 * The beatmaps Recalculate every score downloads. osu! is asked once a second at most
 * (dotnet/App/Clients/OsuWeb.cs), so a big one takes minutes: a toast every few seconds. An
 * import from osu! has its own progress, `osu-import`.
 */
let osuProgressToastAt = 0;
on('osu-progress', (e) => {
  const p = JSON.parse(e.data);
  if (p.step !== 'beatmaps') return;
  const text = t('progress.beatmaps', { done: fmt(p.done), total: fmt(p.total) });
  const now = Date.now();
  if (now - osuProgressToastAt < 5000 && p.done !== p.total) return;
  osuProgressToastAt = now;
  toast(text);
});
// A recompute can run for a while on a large profile; report progress rather than looking
// frozen. The final `recompute` event is handled by whoever started it.
on('recompute-progress', (e) => renderRecalcNotice(JSON.parse(e.data)));
/*
 * A newer release, found by the daily check while the app has been running. Said once, since
 * the button that appears is easy to miss on a page that has been open for days.
 */
on('update', (e) => {
  const before = app.update ?? {};
  const { found, ...update } = JSON.parse(e.data);
  app = { ...app, update };
  renderUpdate();
  if (found && !$('updateBtn').hidden) toast(t('update.found', { version: update.latestVersion }));
  // Downloaded by Auto-update or When I quit: said once, since nothing else on screen changes.
  else if (update.ready && update.ready !== before.ready && update.installOnQuit) {
    toast(t('update.installsOnQuit', { version: update.ready }));
  }
});
// Every profile's scores recalculated: from Settings, or by itself after an update.
/*
 * A build of the player's osu! source, and the switch after it: every open page follows along.
 * Once it has finished -- built and in use, or not -- the calculator the page names is read again.
 */
on('pp-source', (e) => {
  const d = JSON.parse(e.data);
  const finished = ppCalculator.source?.building && !d.building;
  ppCalculator = { ...ppCalculator, source: { ...ppCalculator.source, ...d } };
  renderPpSource();
  if (finished || (!d.building && d.error === null)) {
    void loadState();
    if (!$('settingsModal').hidden) void loadPpSource();
  }
});
on('recompute', (e) => {
  const d = JSON.parse(e.data);
  renderRecalcNotice(null);
  if (!d.everyProfile) return;
  toast((d.stopped ? `${t('common.stopped')} ` : '') + recomputeDone(d));
  void Promise.all([loadState(), loadProfile()]);
});

/* --- language ------------------------------------------------------------ */

/**
 * Get the page into the right language before anything is drawn in the wrong one.
 *
 * Three answers, in order, and the order is the point: what this browser last chose (in
 * `localStorage`, so it survives a reload and is available *now*), what the app's config
 * says (authoritative, but it arrives with the first API response, after first paint), and
 * what the browser's own `Accept-Language` implies. The last is only a guess, so it is
 * offered on the first launch rather than applied silently.
 */
async function startLanguage() {
  /*
   * Always loaded, even for English. `en.json` is not only the fallback -- it is where the
   * English lives for every string the *scripts* build, which the HTML has no copy of.
   * Skipping it when the answer was already English left `t('folders.inUse')` with nowhere
   * to look, and the page rendered its own key on a badge.
   */
  await useLocale(storedLocale() ?? DEFAULT_LOCALE);
  bindLanguagePicker(() => {
    // Everything the scripts drew is in the old language; the HTML has already been
    // re-translated in place by useLocale.
    renderAll();
  });
}

/**
 * Redraw everything the page builds itself, after the language changes underneath it.
 *
 * The HTML has already been re-translated in place by `useLocale`; this is the rest -- every
 * card, label and heading the scripts wrote, which is most of the page and is still in the
 * language it was drawn in.
 */
function renderAll() {
  refreshLanguageButton();
  void loadState();
  void loadProfile();
}

/**
 * The language the app has stored, applied once it arrives.
 *
 * `loadState` brings the config, which is after the first paint -- so this only does
 * anything when the app's answer differs from what this browser had remembered, which
 * happens on a machine's second browser, or after the choice was made elsewhere.
 */
async function applyConfigLanguage() {
  const wanted = app.config?.language;
  if (!knownLocale(wanted) || wanted === currentLocale()) return;
  await useLocale(wanted);
  renderAll();
}

/**
 * The app's answer on original-language metadata, applied once it arrives.
 *
 * The same arrangement as `applyConfigLanguage`, and for the same reason: this browser's own
 * `localStorage` is what the page started in, and the config -- which comes with the first
 * API response, after the first paint -- is what the *app* was told. It only does anything on
 * a second browser, or after the switch was thrown somewhere else.
 *
 * A config that has never said -- an older `config.json` -- leaves this browser's answer
 * alone rather than overruling it with a default.
 */
function applyConfigOriginalMetadata() {
  const wanted = app.config?.originalMetadata;
  if (typeof wanted !== 'boolean' || !setPreferOriginalMetadata(wanted)) return;
  refreshLanguageButton();
  void loadProfile();
}

/* ------------------------------------------------------------------ boot */

applyExportMode();
// Not a shared copy, nor the page Share's image is taken from. An open dialog or a me! draft would
// be lost with its tab; what an update brought is only there to read.
if (!isStatic && !document.body.classList.contains('export-mode')) {
  joinTabs({ busy: () => editingAbout || document.querySelector('.backdrop:not([hidden], #whatsNewModal)') !== null });
}
bindOsuFolders();
await startLanguage();
await loadState();
applySectionOrder();
await loadProfile();
// Tells the screenshot renderer the page has finished drawing itself, fonts included: until
// Nunito has loaded, its text is not drawn at all (font-display: block).
await document.fonts.ready;
document.body.dataset.rendered = 'true';

// A score's own page sends its calculator button here: /?ppcalc=<score id>, taken off the address once read.
const ppCalcScore = isStatic ? null : Number(new URLSearchParams(location.search).get('ppcalc'));
if (ppCalcScore) {
  const address = new URL(location.href);
  address.searchParams.delete('ppcalc');
  history.replaceState(history.state, '', address);
  void openScoreInPpCalculator(ppCalcScore);
}

// Back from Google's sign-in: /?drive=connected or /?drive=failed&reason=..., shown in System -> Back up.
const driveReturn = isStatic ? null : new URLSearchParams(location.search).get('drive');
if (driveReturn) {
  const address = new URL(location.href);
  driveResult = driveReturn === 'connected' ? null : (address.searchParams.get('reason') ?? driveReturn);
  address.searchParams.delete('drive');
  address.searchParams.delete('reason');
  history.replaceState(history.state, '', address);
  openSettings('share', { section: 'driveOption' });
}

// A brand-new install is offered the account import once. Never on a shared copy, and never
// under ?export=1, which is what the Share image is rendered from.
if (welcomeOffered && !isStatic && !document.body.classList.contains('export-mode')) {
  void openWelcome();
}

/*
 * A filter whose keywords were carried over into beatmap rules (roadmap 5.74), and not saved
 * since: said once per browser session, until the filter is saved. Nothing about what it
 * tracks changed, so a toast is enough; the dialog says it too.
 */
if (!isStatic && settings.trackingFilter?.enabled && settings.trackingFilter?.fromKeywords) {
  let told = false;
  try {
    told = sessionStorage.getItem('osu-local-profiles.rules-notice') === '1';
    sessionStorage.setItem('osu-local-profiles.rules-notice', '1');
  } catch {
    /* site data blocked: say it anyway */
  }
  if (!told) toast(t('filter.rulesFromKeywords'));
}

openEvents();

/*
 * `visibilitychange` covers a background tab, `pagehide` a tab being navigated away or put
 * into the back/forward cache -- neither releases the connection on its own.
 */
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    closeEvents();
    return;
  }
  openEvents();
  // Events that arrived while the stream was shut are simply gone; re-read rather than
  // leave the tab showing whatever it had when it was hidden.
  loadState();
  loadProfile();
});
window.addEventListener('pagehide', closeEvents);
window.addEventListener('pageshow', (e) => {
  if (e.persisted) openEvents();
});

setInterval(loadState, 15000);
