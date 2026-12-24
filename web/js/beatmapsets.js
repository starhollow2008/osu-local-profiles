/**
 * Favorite Beatmaps: osu-web's beatmapset card, and the difficulty popup under it.
 *
 * Built from osu-web's `beatmapset-panel` and `beatmaps-popup` -- the layout, sizes, colours
 * and wording are theirs (see docs/roadmap.md 5.20); the markup and the icons are drawn here.
 * osu! draws its icons from Font Awesome and its own ruleset font, neither of which this page
 * ships, so each icon is a small SVG made for this page.
 */
import { escapeHtml, fmt, shortDate } from './format.js';
import { coverUrl } from './badges.js';
import { currentLocale, t } from './i18n.js';
import { beatmapArtist, beatmapTitle } from './metadata.js';

/* ------------------------------------------------------------------------ */
/* Difficulty colour                                                         */
/* ------------------------------------------------------------------------ */

/*
 * osu-web's `getDiffColour`: eleven stops from 0.1 to 9 stars, interpolated in RGB with a
 * gamma of 2.2 (d3's `interpolateRgb.gamma(2.2)`), grey below 0.1 and black from 9 up.
 */
const DIFF_DOMAIN = [0.1, 1.25, 2, 2.5, 3.3, 4.2, 4.9, 5.8, 6.7, 7.7, 9];
const DIFF_RANGE = [
  '#4290FB', '#4FC0FF', '#4FFFD5', '#7CFF4F', '#F6F05C', '#FF8068',
  '#FF4E6F', '#C645B8', '#6563DE', '#18158E', '#000000',
];
const GAMMA = 2.2;

const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const toHex = (rgb) => `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}`;

function mixGamma(a, b, t) {
  // d3's gamma interpolation: each channel raised to the gamma, mixed, and brought back.
  return a.map((ca, i) => {
    const pa = ca ** GAMMA;
    const pb = b[i] ** GAMMA;
    return (pa + (pb - pa) * t) ** (1 / GAMMA);
  });
}

/** d3's clamped `scaleLinear` over these stops, with the gamma interpolation above. */
function sample(domain, range, rating) {
  let i = 0;
  while (i < domain.length - 2 && rating > domain[i + 1]) i++;
  const t = (rating - domain[i]) / (domain[i + 1] - domain[i]);
  return toHex(mixGamma(channels(range[i]), channels(range[i + 1]), Math.min(1, Math.max(0, t))));
}

export function getDiffColour(rating) {
  if (rating == null) return null;
  if (rating < 0.1) return '#AAAAAA';
  if (rating >= 9) return '#000000';
  return sample(DIFF_DOMAIN, DIFF_RANGE, rating);
}

/*
 * osu-web's `difficultyTextColourSpectrum`, which lazer shares: on the black badge from 9
 * stars up, the number runs from yellow through red and purple to blue, which it stays at past 12.4.
 */
const TEXT_DOMAIN = [9, 9.9, 10.6, 11.5, 12.4];
const TEXT_RANGE = ['#F6F05C', '#FF8068', '#FF4E6F', '#C645B8', '#6563DE'];

/** osu-web's `getDiffTextColour`: black, then yellow from 6.5 stars, then the spectrum from 9. */
export function getDiffTextColour(rating) {
  if (rating == null || rating < 6.5) return '#000000';
  if (rating < 9) return '#F6F05C';
  return sample(TEXT_DOMAIN, TEXT_RANGE, rating);
}

/* ------------------------------------------------------------------------ */
/* Icons                                                                     */
/* ------------------------------------------------------------------------ */

const svg = (body, viewBox = '0 0 16 16') =>
  `<svg class="icon" viewBox="${viewBox}" aria-hidden="true">${body}</svg>`;

/*
 * The four rulesets as osu! draws them: its own glyphs, the same as the mode switcher's
 * (`.mode-icon`, osu-web-art.css), sized by the font size around them.
 */
const modeIcon = (ruleset) => `<span class="mode-icon mode-icon--${ruleset}" aria-hidden="true"></span>`;
export const MODE_ICON = {
  osu: modeIcon('osu'),
  taiko: modeIcon('taiko'),
  fruits: modeIcon('fruits'),
  mania: modeIcon('mania'),
};

export const MODE_NAME = { osu: 'osu!', taiko: 'osu!taiko', fruits: 'osu!catch', mania: 'osu!mania' };

const ICON = {
  heart: svg('<path d="M8 14.2 2.3 8.6A3.6 3.6 0 0 1 8 4.1a3.6 3.6 0 0 1 5.7 4.5z" fill="currentColor"/>'),
  download: svg('<path d="M4 1.5h5l3.5 3.5v9.5H4z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8.25 6.5v5m-2.25-2 2.25 2.25L10.5 9.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>'),
  star: svg('<path d="m8 1.2 2 4.4 4.8.5-3.6 3.2 1 4.7L8 11.6 3.8 14l1-4.7L1.2 6.1 6 5.6z" fill="currentColor"/>'),
  play: svg('<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M6.5 5v6l4.5-3z" fill="hsl(var(--hsl-b2))"/>'),
  check: svg('<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="m4.8 8.2 2.2 2.2 4.2-4.4" fill="none" stroke="hsl(var(--hsl-b2))" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'),
  chevronDown: svg('<path d="m3 6 5 5 5-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'),
  chevronUp: svg('<path d="m3 10 5-5 5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'),
  // The preview button's two faces; CSS shows one or the other from the card's audio state.
  playTriangle: svg('<path d="M4 2.2v11.6c0 .8.9 1.3 1.6.9l9-5.8a1 1 0 0 0 0-1.8l-9-5.8C4.9.9 4 1.4 4 2.2z" fill="currentColor"/>'),
  pause: svg('<rect x="3" y="2" width="3.6" height="12" rx="1" fill="currentColor"/><rect x="9.4" y="2" width="3.6" height="12" rx="1" fill="currentColor"/>'),
  film: svg('<rect x="1.5" y="3" width="13" height="10" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5 3v10M11 3v10M1.5 8h3.5M11 8h3.5" stroke="currentColor" stroke-width="1.4"/>'),
  image: svg('<rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="5.5" cy="6.2" r="1.4" fill="currentColor"/><path d="m3 12 3.5-3.5 2 2L11 8l2.5 4z" fill="currentColor"/>'),
};

/**
 * osu!'s audio preview for a set: a short clip osu! hosts for every beatmapset, the one its
 * own card's play button plays. Fetched only when played, and cached by the browser.
 */
export const previewUrl = (id) => `https://b.ppy.sh/preview/${id}.mp3`;

/**
 * The card's left-hand area: osu-web's play button with its progress ring, and the video and
 * storyboard icons. Like osu!'s, an Explicit set gets no play button by default.
 */
function playArea(card) {
  const icons = [
    card.video ? `<div class="beatmapset-panel__play-icon" title="This beatmap contains video">${ICON.film}</div>` : '',
    card.storyboard
      ? `<div class="beatmapset-panel__play-icon" title="This beatmap contains storyboard">${ICON.image}</div>`
      : '',
  ].join('');
  // Every card can play, explicit ones too: osu! hides the button only from a viewer who has not
  // allowed explicit content, and this page has only its owner.
  const play = `<button type="button" class="beatmapset-panel__play" data-audio-play="${card.id}"
         title="Play preview" aria-label="Play the preview of ${escapeHtml(card.title)}">
         <span class="beatmapset-panel__play-face beatmapset-panel__play-face--play">${ICON.playTriangle}</span>
         <span class="beatmapset-panel__play-face beatmapset-panel__play-face--pause">${ICON.pause}</span>
       </button>
       <div class="beatmapset-panel__play-progress" aria-hidden="true"><div class="beatmapset-panel__ring"></div></div>`;
  return `<div class="beatmapset-panel__play-container">
    ${play}
    ${icons ? `<div class="beatmapset-panel__play-icons">${icons}</div>` : ''}
  </div>`;
}

/* ------------------------------------------------------------------------ */
/* The card                                                                  */
/* ------------------------------------------------------------------------ */

const MODE_ORDER = ['osu', 'taiko', 'fruits', 'mania'];

/** osu-web's `group` + `sort`: by ruleset, easiest first within each. */
export function groupDifficulties(difficulties) {
  const groups = new Map();
  for (const mode of MODE_ORDER) {
    const list = difficulties
      .filter((d) => d.mode === mode)
      .sort((a, b) => (a.stars ?? Infinity) - (b.stars ?? Infinity));
    if (list.length > 0) groups.set(mode, list);
  }
  return groups;
}

const setUrl = (id) => `https://osu.ppy.sh/beatmapsets/${id}`;
const external = (href, cls, inner, title = '') =>
  `<a class="${cls}" href="${escapeHtml(href)}" target="_blank" rel="noreferrer noopener"${
    title ? ` title="${escapeHtml(title)}"` : ''
  }>${inner}</a>`;

function badge(type, label, href) {
  const cls = `beatmapset-badge beatmapset-badge--panel beatmapset-badge--${type}`;
  return href ? external(href, cls, escapeHtml(label)) : `<span class="${cls}">${escapeHtml(label)}</span>`;
}

function dot(d) {
  const colour = getDiffColour(d.stars);
  return colour
    ? `<div class="beatmapset-panel__beatmap-dot" style="--bg: ${colour}"></div>`
    : '<div class="beatmapset-panel__beatmap-dot beatmapset-panel__beatmap-dot--unknown"></div>';
}

/** One card. `card` is a FavoriteCard from dotnet/App/Favorites.cs. */
export function beatmapsetCard(card, favorited = true) {
  const url = setUrl(card.id);
  const cover = (size) =>
    `--bg-default: linear-gradient(135deg, hsl(var(--hsl-b4)), hsl(var(--hsl-b6))); --bg: url('${coverUrl(card.id, size)}'); --bg-2x: url('${coverUrl(card.id, `${size}@2x`)}')`;

  const groups = groupDifficulties(card.difficulties);
  // osu-web switches to a count once a set has more than twelve difficulties.
  const compact = card.difficulties.length > 12;
  const dots = [...groups]
    .map(
      ([mode, list]) => `<div class="beatmapset-panel__extra-item beatmapset-panel__extra-item--dots">
        <div class="beatmapset-panel__beatmap-icon" title="${escapeHtml(MODE_NAME[mode])}">${MODE_ICON[mode]}</div>
        ${compact ? `<div class="beatmapset-panel__beatmap-count">${list.length}</div>` : list.map(dot).join('')}
      </div>`,
    )
    .join('');

  const status = card.status
    ? `<div class="beatmapset-panel__extra-item">
        <div class="beatmapset-status beatmapset-status--panel beatmapset-status--${escapeHtml(card.status)}">${
          escapeHtml(statusLabel(card.status))
        }</div>
      </div>`
    : '';

  const stats = [
    card.playCount != null
      ? `<div class="beatmapset-panel__stats-item beatmapset-panel__stats-item--play-count" title="${escapeHtml(t('beatmapset.playcountTitle', { count: fmt(card.playCount) }))}">
          <span class="beatmapset-panel__stats-item-icon">${ICON.play}</span><span>${suffixed(card.playCount)}</span></div>`
      : '',
    card.favouriteCount != null
      ? `<div class="beatmapset-panel__stats-item beatmapset-panel__stats-item--favourite-count" title="${escapeHtml(t('beatmapset.favouritesTitle', { count: fmt(card.favouriteCount) }))}">
          <span class="beatmapset-panel__stats-item-icon">${ICON.heart}</span><span>${suffixed(card.favouriteCount)}</span></div>`
      : '',
    card.date
      ? `<div class="beatmapset-panel__stats-item beatmapset-panel__stats-item--date" title="${escapeHtml(new Date(card.date).toLocaleString())}">
          <span class="beatmapset-panel__stats-item-icon">${ICON.check}</span><span>${escapeHtml(shortDate(Date.parse(card.date)))}</span></div>`
      : '',
  ].join('');

  const mapper = card.creator
    ? card.userId
      ? external(`https://osu.ppy.sh/users/${card.userId}`, 'beatmapset-panel__mapper-link', escapeHtml(card.creator))
      : `<span class="beatmapset-panel__mapper-link">${escapeHtml(card.creator)}</span>`
    : null;

  const local =
    card.source === 'local'
      ? ' aria-description="Only locally cached information is available. Full beatmapset details will appear if the metadata queue can retrieve this set from osu.ppy.sh."'
      : '';

  const favTitle = escapeHtml(favorited ? t('beatmap.unfavorite') : t('beatmap.favorite'));
  return `<div class="beatmapset-panel${card.source === 'local' ? ' beatmapset-panel--local' : ''}" data-set-id="${card.id}"${local}>
  <a class="beatmapset-panel__cover-container" href="${url}" target="_blank" rel="noreferrer noopener" tabindex="-1" aria-hidden="true">
    <div class="beatmapset-panel__cover-col beatmapset-panel__cover-col--play">
      <div class="beatmapset-cover beatmapset-cover--full" style="${cover('list')}"></div>
    </div>
    <div class="beatmapset-panel__cover-col beatmapset-panel__cover-col--info">
      <div class="beatmapset-cover beatmapset-cover--full" style="${cover('card')}"></div>
    </div>
  </a>
  <div class="beatmapset-panel__content">
    ${playArea(card)}
    <div class="beatmapset-panel__info">
      <div class="beatmapset-panel__info-row beatmapset-panel__info-row--title">
        ${external(url, 'beatmapset-panel__main-link u-ellipsis', escapeHtml(beatmapTitle(card) ?? ''))}
        <div class="beatmapset-panel__badge-container">
          ${card.nsfw ? badge('nsfw', t('beatmap.explicit')) : ''}
          ${card.spotlight ? badge('spotlight', t('beatmap.spotlight'), 'https://osu.ppy.sh/wiki/Beatmap_Spotlights') : ''}
        </div>
      </div>
      ${beatmapArtist(card) ? `<div class="beatmapset-panel__info-row beatmapset-panel__info-row--artist">
        ${external(url, 'beatmapset-panel__main-link u-ellipsis', t('beatmap.by', { artist: escapeHtml(beatmapArtist(card) ?? '') }))}
        <div class="beatmapset-panel__badge-container">
          ${card.featuredArtist ? badge('featured_artist', t('beatmap.featuredArtist')) : ''}
        </div>
      </div>` : ''}
      <div class="beatmapset-panel__info-row beatmapset-panel__info-row--source"><div class="u-ellipsis">${escapeHtml(card.sourceText ?? '')}</div></div>
      ${mapper ? `<div class="beatmapset-panel__info-row beatmapset-panel__info-row--mapper">
        <div class="u-ellipsis">${mapper ? t('beatmap.mappedBy', { mapper }) : '&nbsp;'}</div>
      </div>` : ''}
      <div class="beatmapset-panel__info-row beatmapset-panel__info-row--stats">${stats}</div>
      <a class="beatmapset-panel__info-row beatmapset-panel__info-row--extra" href="${url}"
         target="_blank" rel="noreferrer noopener" data-beatmaps-popup="${card.id}">
        ${status}${dots}
      </a>
    </div>
    <div class="beatmapset-panel__menu-container">
      <div class="beatmapset-panel__menu">
        <button type="button" class="beatmapset-panel__menu-item ${favorited ? 'beatmapset-panel__menu-item--favourite' : 'beatmapset-panel__menu-item--unfavourited'}"
                data-${favorited ? 'unfavorite' : 'favorite'}="${card.id}"
                title="${favTitle}"
                aria-label="${favTitle}">${ICON.heart}</button>
        ${external(`${url}/download`, 'beatmapset-panel__menu-item', ICON.download, 'download')}
      </div>
    </div>
  </div>
  <button type="button" class="beatmapset-panel__mobile-expand" data-mobile-expand aria-expanded="false" aria-label="${escapeHtml(t('beatmapset.expandDetails'))}">
    <span class="beatmapset-panel__mobile-expand-icon beatmapset-panel__mobile-expand-icon--down">${ICON.chevronDown}</span>
    <span class="beatmapset-panel__mobile-expand-icon beatmapset-panel__mobile-expand-icon--up">${ICON.chevronUp}</span>
  </button>
</div>`;
}

/** osu-web's `formatNumberSuffixed`: 22,968 -> 23K. */
function suffixed(n) {
  return Number(n).toLocaleString(currentLocale(), { notation: 'compact', maximumFractionDigits: 1 });
}

/**
 * osu-web's `beatmapsets.show.status.*`; drawn uppercase by the pill.
 *
 * A table of literal `t()` calls rather than a key built from the status, so
 * scripts/build-i18n.mjs can see every one of them.
 */
function statusLabel(status) {
  const table = {
    ranked: t('status.ranked'),
    approved: t('status.approved'),
    qualified: t('status.qualified'),
    loved: t('status.loved'),
    pending: t('status.pending'),
    wip: t('status.wip'),
    graveyard: t('status.graveyard'),
  };
  return table[status] ?? status;
}

/* ------------------------------------------------------------------------ */
/* The difficulty popup                                                      */
/* ------------------------------------------------------------------------ */

/** osu-web's `formatStarRating`: two decimals. */
const stars = (n) => (n == null ? '?' : n.toFixed(2));

/** osu-web's `difficulty-badge`: the star rating on a pill in its own difficulty colour. */
export function difficultyBadge(rating) {
  const bg = getDiffColour(rating) ?? 'hsl(var(--hsl-b5))';
  return `<span class="difficulty-badge" style="--bg: ${bg}; color: ${getDiffTextColour(rating)}">
              <span class="difficulty-badge__icon">${ICON.star}</span>
              <span class="difficulty-badge__rating">${stars(rating)}</span>
            </span>`;
}

/**
 * osu-web's `beatmaps-popup`: every difficulty, grouped by ruleset, each with its mode, a
 * star-rating pill in its own colour, and its name.
 */
export function beatmapsPopupContent(card) {
  return `<div class="beatmaps-popup__content">${[...groupDifficulties(card.difficulties)]
    .map(
      ([mode, list]) => `<div class="beatmaps-popup__group">${list
        .map((d) => {
          const href = d.id ? `https://osu.ppy.sh/beatmaps/${d.id}` : `https://osu.ppy.sh/beatmapsets/${card.id}`;
          return `<a class="beatmaps-popup-item" href="${href}" target="_blank" rel="noreferrer noopener">
            <span class="beatmaps-popup-item__icon" title="${escapeHtml(MODE_NAME[mode])}">${MODE_ICON[mode]}</span>
            ${difficultyBadge(d.stars)}
            <span class="beatmaps-popup-item__version u-ellipsis">${escapeHtml(d.version)}</span>
          </a>`;
        })
        .join('')}</div>`,
    )
    .join('')}</div>`;
}

export function favoriteList(cards, favoriteIds = null) {
  if (!cards || cards.length === 0) return '';
  return `<div class="page-extra__beatmapsets">${cards.map((card) => beatmapsetCard(card, favoriteIds ? favoriteIds.has(card.id) : true)).join('')}</div>`;
}
