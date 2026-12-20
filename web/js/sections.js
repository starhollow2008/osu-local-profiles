/** Markup builders for the repeated rows on the profile page. */
import { escapeHtml, fmt, fmtPp, pct, timeAgo, fullDate, MODE_NAMES } from './format.js';
import { coverUrl, gradeBadge, incompleteBadge, medalBadge, modList } from './badges.js';
import { currentLocale, t } from './i18n.js';
import { assetUrl } from './static-mode.js';
import { beatmapArtist, beatmapName, beatmapTitle, original } from './metadata.js';
import { difficultyBadge } from './beatmapsets.js';
import { statisticsFor } from './statistics.js';

function titleOf(item) {
  return beatmapName(item) || t('beatmap.unknown', {
    md5: (item.beatmapMd5 ?? '').slice(0, 12),
  });
}

/** The `by <artist>` after a play's title, in whichever script the page is showing. */
function playArtist(play) {
  const artist = beatmapArtist(play);
  return artist ? ` <small class="play-detail__artist">by ${escapeHtml(artist)}</small>` : '';
}

/** Links back to osu.ppy.sh when we know the id, and is inert when we do not. */
function beatmapHref(item) {
  return item.beatmapId ? `https://osu.ppy.sh/b/${item.beatmapId}` : null;
}

function maybeLink(href, inner, className) {
  return href
    ? `<a class="${className}" href="${href}" target="_blank" rel="noreferrer noopener">${inner}</a>`
    : `<span class="${className}">${inner}</span>`;
}

/**
 * What to say, once, above a total that was not calculated the way osu! would calculate it.
 * Empty string when the profile is scoring officially, which is the default.
 *
 * A pure function so the wording is testable without a running profile: the alternative is
 * saving a setting to see it, which means the check would have to change how the user's
 * profile is configured.
 */
/**
 * A rosu-pp rework (#66) by the month it went live, in the page's language: `rosu-pp 2019-02`, or
 * `2019-02` alone, is February 2019.
 */
export function reworkName(version) {
  const date = String(version).replace(/^rosu-pp /, '');
  if (!/^\d{4}-\d{2}$/.test(date)) return date;
  return new Intl.DateTimeFormat(currentLocale(), { month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${date}-01T00:00:00Z`));
}

export function countingNoteText(counting) {
  /*
   * Priced by the player's own osu! source rather than an osu! release (roadmap 5.70). Said
   * first, and always beside "not comparable": it is the formula itself that differs.
   */
  const rest = countingNoteRest(counting);
  if (!counting?.ppSource) return rest;
  // A rosu-pp rework (#66) is an older formula rather than the player's own code.
  const source = counting.ppSource.startsWith('rosu-pp ')
    ? t('note.rework', { rework: reworkName(counting.ppSource) })
    : t('note.ppSource', { version: counting.ppSource.replace(/^source /, '') });
  const comparable = rest.includes(t('note.notComparable')) ? '' : ` ${t('note.notComparable')}`;
  return `${source}${comparable}${rest ? ` ${rest}` : ''}`;
}

function countingNoteRest(counting) {
  // The play count's own departure from osu!, said beside whatever the pp note says -- or on
  // its own, since counting these changes no pp at all.
  // Only once something is actually counted: on by default, it would otherwise be said to
  // every profile, whether or not it had ever played offline.
  const plays =
    counting?.countUnsubmitted && counting.unsubmittedAttempts > 0
      ? t('note.unsubmittedCount')
      : '';

  /*
   * Nothing on this machine can say whether a beatmap is ranked: only osu!lazer ships the
   * database that records it, and this install has osu!stable alone. Every beatmap counts
   * instead, which has to be said plainly -- it is the one case where the profile counts
   * unranked plays without anybody having asked it to.
   */
  // Read from osu!stable as it runs, statuses do arrive, so this isn't the case any more.
  if (counting?.countUnresolved && !counting?.statusFromStable) {
    return (
      t('note.stableOnly') + (plays ? ` ${plays}` : '')
    );
  }

  const included = [];
  if (counting?.extraMapStatuses?.length) included.push(t('note.beatmaps'));
  if (counting?.includeUnrankedMods) included.push(t('note.mods'));
  if (included.length === 0) return plays;

  // "beatmaps", "mods", or both joined. The joining word is translated too: a language that
  // does not put "and" between two nouns the way English does still reads correctly.
  let text = t('note.countsUnranked', { what: included.join(t('note.and')) });
  // On by default for a new profile (roadmap 5.59), so say so and where to turn it off -- by
  // the names the menu, the dialog and its page go by in this language.
  text += ` ${t('note.turnOff', {
    options: t('optionsBtn').replace('▾', '').trim(),
    settings: `${t('optSettings')} → ${t('settingsPage.scores')}`,
  })}`;
  // The * on a score priced as if the mod were off needs saying; osu!'s own pricing does not.
  if (counting.includeUnrankedMods && counting.preferStrippedPp) text += ` ${t('note.strippedPp')}`;
  return `${text}${plays ? ` ${plays}` : ''}`;
}

/**
 * A saved section order, brought up to date with the sections that exist now.
 *
 * Unknown ids are dropped and duplicates ignored. A section the saved order has never seen
 * -- one added in a later version -- goes in right after the section it follows in the
 * default order, not at the very end: appending put Beatmaps below Medals on a profile that
 * had moved Medals to the bottom, which is the one place it should not be. With nothing it
 * follows present, it goes first.
 */
export function reconcileSectionOrder(saved, defaultOrder, retiredDefaults = []) {
  /*
   * A saved order exactly equal to an earlier version's default was not a choice anyone made
   * -- the page saved it as it stood, after a section was moved and moved back, say. Such a
   * page gets the current default, which is what it would have shown had nothing been saved;
   * a page that really was rearranged keeps its arrangement.
   */
  const same = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);
  if (Array.isArray(saved) && retiredDefaults.some((old) => same(saved, old))) return [...defaultOrder];

  const out = [];
  for (const id of saved ?? []) {
    if (defaultOrder.includes(id) && !out.includes(id)) out.push(id);
  }
  defaultOrder.forEach((id, index) => {
    if (out.includes(id)) return;
    // The nearest section before it in the default order that the saved order does have.
    const before = defaultOrder.slice(0, index).reverse().find((prev) => out.includes(prev));
    out.splice(before === undefined ? 0 : out.indexOf(before) + 1, 0, id);
  });
  return out;
}

/**
 * Why a play's pp reads the way it does, shared by the row and the View Details card so the
 * two can never explain the same number differently.
 */
export function ppNotes(play) {
  if (play.pp == null) {
    // No pp at all: an unranked map or mod combination before the settings allowed it, or a
    // beatmap that was never downloaded so there is no local .osu to calculate from.
    return {
      none: play.ranked
        ? t('pp.noBeatmapFile')
        : t('pp.unranked'),
      uncounted: false,
      unofficial: false,
      notes: [],
    };
  }

  const notes = [];
  const uncounted = play.counted === false;
  const unofficial = play.ppBasis === 'without-unranked-mods';
  if (uncounted) {
    notes.push(
      play.passed === false
        ? t('pp.failedNeverCounts')
        : t('pp.notCounted'),
    );
  }
  if (unofficial) {
    notes.push(
      t('pp.strippedBasis'),
    );
  }
  return { none: null, uncounted, unofficial, notes };
}

/**
 * The pp figure for one play, and why it is what it is.
 *
 * There are more cases here than on osu!, because this profile can be configured to count
 * things osu! does not. Every departure has to be visible on the row itself -- a number
 * that osu! would never award, shown the same way as one it would, is the one thing this
 * page must not do.
 */
function ppCell(play) {
  const why = ppNotes(play);
  if (why.none !== null) {
    return `<div class="play-detail__pp play-detail__pp--none" title="${why.none}">-</div>`;
  }

  const classes = ['play-detail__pp'];
  const notes = why.notes;
  let marker = '';

  if (why.uncounted) classes.push('play-detail__pp--uncounted');
  if (why.unofficial) {
    classes.push('play-detail__pp--unofficial');
    marker = '<span class="play-detail__pp-mark" aria-hidden="true">*</span>';
  }

  const title = notes.length ? ` title="${escapeHtml(notes.join(' '))}"` : '';
  return `<div class="${classes.join(' ')}"${title}>${fmtPp(play.pp)}${marker}<span class="play-detail__pp-unit">pp</span></div>`;
}

/**
 * "Manually entered by hand", wherever a typed-in score is shown -- here, on its card, and in a
 * shared copy: nothing can verify it, and a reader of a shared profile has to be able to see
 * that. Nothing for any other score. A score from osu!'s own record (an account's best
 * performances, or its link) is a play that really happened, priced as osu! prices it, and
 * carries no tag, at the user's request.
 */
export function sourceTag(play) {
  if (play.source === 'manual') {
    return `<span class="play-source play-source--manual" title="${escapeHtml(t('source.manualTitle'))}">${escapeHtml(t('source.manual'))}</span>`;
  }
  return '';
}

// The row menu's three vertical dots, as on osu!.
const MORE_ICON =
  '<svg class="play-detail__menu-icon" viewBox="0 0 128 512" aria-hidden="true">' +
  '<circle cx="64" cy="64" r="56"/><circle cx="64" cy="256" r="56"/><circle cx="64" cy="448" r="56"/></svg>';

/** A score's three dots, which open the menu every score row shares (#playMenu). */
export function playMenuButton(play) {
  return `<button class="play-detail__menu" type="button" data-play-menu data-kind="score"
         data-id="${play.id}" data-pinned="${play.pinned ? 1 : 0}" data-set="${play.beatmapsetId ?? ''}"
         data-replay="${play.hasReplay ? 1 : 0}" data-osu-url="${escapeHtml(play.osuUrl ?? '')}"
         aria-haspopup="true" aria-label="${escapeHtml(t('score.optionsFor'))}" title="${escapeHtml(t('score.options'))}">${MORE_ICON}</button>`;
}

/**
 * How Settings asks score rows to look, as `playRow` options: the star rating as text or
 * as osu!'s badge, the judgements, and the beatmap's background. All off unless asked for.
 */
export function rowLooks(config) {
  return {
    starRating: config?.starRating === true,
    starBadge: config?.starRatingBadge === true,
    judgements: config?.judgements === true,
    background: config?.scoreBackgrounds === true,
    thumbnail: config?.scoreThumbnails === true,
  };
}

/** A row background's dim when none is set, in percent, and the most it can be blurred: `AppConfig`'s. */
export const DEFAULT_COVER_DIM = 60;
export const MAX_COVER_BLUR = 20;

/** A whole number from 0 to `max`, or `fallback` for anything else. */
const wholeUpTo = (value, max, fallback) => (Number.isInteger(value) && value >= 0 && value <= max ? value : fallback);

/**
 * How dark and how blurred a score row's beatmap background is (issue #45), as the variables the
 * rows' stylesheet reads: `--cover-dim` from 0 to 1, `--cover-blur` in pixels.
 */
export function coverLook(config) {
  return {
    dim: wholeUpTo(config?.scoreBackgroundDim, 100, DEFAULT_COVER_DIM),
    blur: wholeUpTo(config?.scoreBackgroundBlur, MAX_COVER_BLUR, 0),
  };
}

export function applyCoverLook({ dim, blur }, root = document.documentElement) {
  root.style.setProperty('--cover-dim', String(dim / 100));
  root.style.setProperty('--cover-blur', `${blur}px`);
}

/**
 * A score's combo, out of its beatmap's when osu!'s calculator has priced it (issue #44). A full
 * combo is green, as on the score card.
 */
function comboLine(play) {
  if (play.maxCombo == null) return '';
  const max = play.beatmapMaxCombo ?? null;
  const full = max != null && play.maxCombo >= max;
  const of = max == null ? '' : `<span class="play-detail__judgement-slash">/</span>${fmt(max)}`;
  const title = `${t('score.maxCombo')}: ${fmt(play.maxCombo)}${max == null ? '' : `/${fmt(max)}`}`;
  return `<div class="play-detail__combo" title="${escapeHtml(title)}"><span class="play-detail__combo-value${full ? ' play-detail__combo-value--full' : ''}">${fmt(play.maxCombo)}</span>${of}x</div>`;
}

/**
 * A score's judgements as osu! counts them for its ruleset, each in osu!'s colour for it, with
 * its combo under them.
 */
function judgementsCell(play) {
  const { basic } = statisticsFor({ mode: play.mode ?? 0, statistics: play.statistics ?? {} });
  const title = basic.map((s) => `${s.label}: ${fmt(s.value)}`).join(', ');
  const counts = basic
    .map((s) => `<span class="play-detail__judgement play-detail__judgement--${s.attribute}">${fmt(s.value)}</span>`)
    .join('<span class="play-detail__judgement-slash">/</span>');
  return `<div class="play-detail__hits"><div class="play-detail__judgements" title="${escapeHtml(title)}">${counts}</div>${comboLine(play)}</div>`;
}

/**
 * One score, laid out as osu-web's `.play-detail`: grade and title on the left, then
 * accuracy, mods and pp stepping right. The `rowLooks` options add to it.
 */
export function playRow(play, {
  showWeight = false, actions = false, reorderable = false,
  starRating = false, starBadge = false, judgements = false, background = false, thumbnail = false,
  leadingContent = '',
} = {}) {
  const artist = playArtist(play);
  const title = maybeLink(
    beatmapHref(play),
    `${escapeHtml(beatmapTitle(play) ?? titleOf(play))}${artist}`,
    'play-detail__title u-ellipsis',
  );

  const weighted =
    showWeight && play.pp != null
      ? `<span class="play-detail__weighted-pp">${fmtPp(play.weightedPp)}pp</span>`
      : '';
  const weightNote =
    showWeight && play.weight != null
      ? `<div class="play-detail__pp-weight">weighted ${Math.round(play.weight * 100)}%</div>`
      : '';

  const pp = ppCell(play);

  // Settings -> Star rating on scores. osu! shows none here, so off by default; as text
  // after the difficulty's name, or as osu!'s badge before it.
  const shown = starRating && play.stars != null;
  const stars = shown && !starBadge ? ` &middot; ${fmt(play.stars, 2)}&#9733;` : '';
  const badge = shown && starBadge ? difficultyBadge(play.stars) : '';

  // Settings -> Show beatmap backgrounds on scores: the set's cover behind the row.
  const cover = background && onlineId(play.beatmapsetId) ? coverUrl(play.beatmapsetId, 'cover') : null;

  // Settings -> Show beatmap thumbnails on scores (issue #46): its square cover after the grade, as
  // the pp calculator lists a beatmap. A beatmap osu! has no set for keeps the empty square.
  const set = onlineId(play.beatmapsetId) ? play.beatmapsetId : null;
  const thumb = !thumbnail
    ? ''
    : `<span class="beatmapset-cover play-detail__thumb"${set == null ? '' : ` style="--bg: url('${coverUrl(set, 'list')}'); --bg-2x: url('${coverUrl(set, 'list@2x')}')"`}></span>`;

  /*
   * One shared popover does the menu (see #playMenu), so a row only carries the button and
   * the state the menu needs. Rendering a menu per row would put 100 hidden dialogs on the
   * page and put each of them inside a container that clips them.
   */
  const menu = actions ? playMenuButton(play) : '';

  // The drag handle is a convenience; the menu's Move up / Move down do the same job for
  // anyone not using a mouse.
  const grip = reorderable
    ? '<div class="play-detail__grip" aria-hidden="true" title="Drag to reorder">&#8942;&#8942;</div>'
    : '';

  return `<div class="play-detail${reorderable ? ' play-detail--reorderable' : ''}${cover ? ' play-detail--cover' : ''}"
    data-score-id="${play.id}"${reorderable ? ' draggable="true"' : ''}${cover ? ` style="--cover: url('${cover}')"` : ''}>
  ${grip}
  <div class="play-detail__group play-detail__group--top">
    ${leadingContent}
    <div class="play-detail__icon">${gradeBadge(play.grade)}</div>
    ${thumb}
    <div class="play-detail__detail">
      ${title}
      <div class="play-detail__beatmap-and-time">
        ${badge}<span class="play-detail__beatmap u-ellipsis">${escapeHtml(play.version ?? '')}${stars}</span>
        <span class="play-detail__time" title="${escapeHtml(fullDate(play.playedAt))}">${escapeHtml(timeAgo(play.playedAt))}</span>
        ${sourceTag(play)}
      </div>
    </div>
  </div>
  <div class="play-detail__group play-detail__group--bottom">
    <div class="play-detail__score-detail">
      <div>
        <div class="play-detail__accuracy-and-weighted-pp">
          <span class="play-detail__accuracy">${pct(play.accuracy)}</span>${weighted}
        </div>
        ${weightNote}
      </div>
    </div>
    <div class="play-detail__mods-pp">
      <div class="play-detail__mods">${modList(play.mods, play.client)}</div>
      ${judgements ? judgementsCell(play) : ''}
      ${pp}
    </div>
    ${menu}
  </div>
</div>`;
}

/**
 * A play osu! counted that never produced a score: a quit, a retry, or an HP fail.
 *
 * lazer only writes a replay for a map played to the end, so there is no accuracy here, no
 * combo, no mods and no pp -- the game never records them for a play it does not keep. The
 * row is built to look like what it is: the beatmap and when, dimmed, and *no* zeroes
 * standing in for numbers nobody knows.
 */
export function incompleteRow(play, { actions = false } = {}) {
  const artist = playArtist(play);
  const title = maybeLink(
    beatmapHref(play),
    `${escapeHtml(beatmapTitle(play) ?? titleOf(play))}${artist}`,
    'play-detail__title u-ellipsis',
  );

  const attempts =
    play.attempts > 1
      ? `<span class="play-detail__attempts" title="${play.attempts} attempts in a row on this beatmap, none finished">&times;${fmt(play.attempts)}</span>`
      : '';

  return `<div class="play-detail play-detail--incomplete" data-incomplete-id="${play.id}">
  <div class="play-detail__group play-detail__group--top">
    <div class="play-detail__icon">${incompleteBadge()}</div>
    <div class="play-detail__detail">
      ${title}
      <div class="play-detail__beatmap-and-time">
        <span class="play-detail__beatmap u-ellipsis">${escapeHtml(play.version ?? '')}</span>
        <span class="play-detail__time" title="${escapeHtml(fullDate(play.playedAt))}">${escapeHtml(timeAgo(play.playedAt))}</span>
      </div>
    </div>
  </div>
  <div class="play-detail__group play-detail__group--bottom">
    <div class="play-detail__score-detail">${
      // Listed at all only while the profile counts attempts osu! could not submit, and then
      // labelled apart, because osu! itself never counted it.
      play.unsubmitted
        ? `<span class="play-detail__didnt-finish"
            title="Started but not finished while osu! could not submit it - offline, signed out, or a beatmap osu! cannot submit. osu! never counted this; it is listed because this profile counts plays osu! could not submit.">Not submitted</span>`
        : `<span class="play-detail__didnt-finish"
            title="Started but not finished - quit, retried, or failed. osu! counts this toward your play count, but there is no score to show: lazer only saves a replay for a map played to the end.">Didn&rsquo;t finish</span>`
    }
    </div>
    <div class="play-detail__mods-pp">${attempts}</div>
    ${
      // No score to pin or view, but the play can be removed -- every attempt the row stands
      // for -- and its beatmap favourited when there is a beatmapset.
      actions
        ? `<button class="play-detail__menu" type="button" data-play-menu data-kind="incomplete"
             data-id="${play.id}" data-ids="${(play.ids ?? [play.id]).join(',')}"
             data-set="${play.beatmapsetId ?? ''}" data-md5="${escapeHtml(play.beatmapMd5 ?? '')}"
             aria-haspopup="true" aria-label="Options for this play" title="Options">${MORE_ICON}</button>`
        : ''
    }
  </div>
</div>`;
}

/*
 * osu-web's `show-more-link`: a pill with the label between two chevrons, and the number
 * still hidden in brackets after it. The chevron is drawn here rather than pulled from an
 * icon font, the way every other icon on this page is.
 */
const CHEVRON =
  '<svg class="show-more-link__chevron" viewBox="0 0 10 6" aria-hidden="true">' +
  '<path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5"' +
  ' stroke-linecap="round" stroke-linejoin="round"/></svg>';

/**
 * The control that lengthens one of the paged sections.
 *
 * Returns nothing once everything is shown -- a button that would reveal nothing is worse
 * than no button, because it reads as a list with more in it.
 *
 * Other sections stop on a short page or once their row total is reached. Recent's total is
 * raw attempts, though, and consecutive retries can collapse into one row. Its caller supplies
 * `represented`, the raw attempts behind the returned rows, so only that total decides when
 * Recent is complete.
 */
export function showMore(section, returned, requested, total, all = false, represented) {
  // Recent counts raw attempts, but collapsed runs can represent several attempts in one row.
  // Once the caller supplies that raw count, a short page says nothing about completion.
  const complete = represented === undefined
    ? returned < requested || (Number.isFinite(total) && total <= returned)
    : Number.isFinite(total) && total <= represented;
  if (complete) return '';

  // "show all" when a press shows the whole list (Settings -> Show more -> All at once).
  return `<button class="show-more-link" type="button" data-show-more="${escapeHtml(section)}">
  ${CHEVRON}
  <span class="show-more-link__text">${escapeHtml(all ? t('section.showAll') : t('section.showMore'))}</span>
  ${CHEVRON}
</button>`;
}

export function playList(plays, options = {}) {
  if (!plays || plays.length === 0) {
    // An empty string asks for nothing at all, not an empty placeholder box.
    if (options.empty === '') return '';
    return `<div class="u-empty">${escapeHtml(options.empty ?? t('section.empty'))}</div>`;
  }
  return `<div class="play-detail-list">${plays
    .map((p) => (p.kind === 'incomplete' ? incompleteRow(p, options) : playRow(p, options)))
    .join('')}</div>`;
}

/** osu-web's ruleset names, as its beatmap links take them. */
const RULESET_SLUGS = ['osu', 'taiko', 'fruits', 'mania'];

/**
 * osu-web's `beatmapUrl`: the difficulty on its set's page, under the mode it was played in
 * (a convert opens on the converted mode), or the short link when the set is unknown.
 */
function difficultyHref(item, mode) {
  if (!onlineId(item.beatmapId)) return null;
  const slug = RULESET_SLUGS[mode] ?? 'osu';
  return onlineId(item.beatmapsetId)
    ? `https://osu.ppy.sh/beatmapsets/${item.beatmapsetId}#${slug}/${item.beatmapId}`
    : `https://osu.ppy.sh/b/${item.beatmapId}`;
}

// A beatmap never submitted to osu! carries 0 or -1 where an id would be.
const onlineId = (id) => Number.isInteger(id) && id > 0;

// osu-web's `fa-play`, drawn here as there is no icon font.
const PLAY_ICON =
  '<svg class="beatmap-playcount__count-icon" viewBox="0 0 12 14" aria-hidden="true"><path d="M1.5 1.2v11.6c0 .8.9 1.3 1.6.9l9-5.8c.6-.4.6-1.3 0-1.7l-9-5.8c-.7-.5-1.6 0-1.6.8z"/></svg>';

/**
 * A most-played row. The cover and the play count are osu-web's `beatmap-playcount.tsx`: the
 * cover running into the card's rounded left edge, the count on the right (over the cover, on
 * a narrow page). The text is this app's own: `Title by Artist`, the difficulty under it.
 *
 * The cover is the one place the page reaches for the network. A failed request leaves the
 * placeholder colour behind.
 */
export function beatmapPlaycountRow(item, mode = 0) {
  const href = difficultyHref(item, mode);
  const link = (className, inner, extra = '') =>
    href
      ? `<a class="${className}" href="${href}" target="_blank" rel="noreferrer noopener"${extra}>${inner}</a>`
      : `<span class="${className}"${extra}>${inner}</span>`;

  const cover = onlineId(item.beatmapsetId) ? coverUrl(item.beatmapsetId, 'list') : null;
  const coverStyle = cover
    ? ` style="--bg: url('${cover}'); --bg-2x: url('${coverUrl(item.beatmapsetId, 'list@2x')}')"`
    : '';

  const artist = beatmapArtist(item);
  const by = artist ? ` <span class="beatmap-playcount__artist">${t('beatmap.by', { artist: escapeHtml(artist) })}</span>` : '';

  const count = `<div class="beatmap-playcount__count" title="${escapeHtml(t('stats.playCount'))}">${PLAY_ICON}${fmt(item.count)}</div>`;

  return `<div class="beatmap-playcount">
  ${link('beatmap-playcount__cover', `<div class="beatmapset-cover beatmapset-cover--full"${coverStyle}></div>
    <div class="beatmap-playcount__cover-count">${count}</div>`, ' tabindex="-1" aria-hidden="true"')}
  <div class="beatmap-playcount__detail">
    <div class="beatmap-playcount__info">
      ${link('beatmap-playcount__title u-ellipsis', `${escapeHtml(beatmapTitle(item) ?? titleOf(item))}${by}`)}
      <div class="beatmap-playcount__version u-ellipsis">${escapeHtml(item.version ?? '')}</div>
    </div>
    <div class="beatmap-playcount__detail-count">${count}</div>
  </div>
</div>`;
}

export function beatmapPlaycountList(items, mode = 0) {
  if (!items || items.length === 0) {
    return '<div class="u-empty">No beatmaps played yet.</div>';
  }
  return items.map((item) => beatmapPlaycountRow(item, mode)).join('');
}

/** `html` as a link to the page at `osu.ppy.sh/<path>`, or as it is with no path to link to. */
const osuLink = (path, html) =>
  path === null ? html : `<a class="activity__link" href="https://osu.ppy.sh/${path}" target="_blank" rel="noreferrer noopener">${html}</a>`;

/**
 * An icon for a feed row that osu! gives no medal or grade to. Bundled in web/feed-icons/ (88px
 * for a 22px slot, so it stays sharp on a high-density screen) and never fetched, so it shows
 * offline like the rest of the page. A shared copy carries them as data: URIs (share-copy.js).
 */
const feedIcon = (file) =>
  `<img class="activity__image" src="${assetUrl(`/feed-icons/${file}`)}" alt="" draggable="false">`;

/**
 * The Recent section. osu! fills this with account events (medals, rank milestones); a
 * local profile has its own equivalents, derived in dotnet/App/Calc/History.cs, plus the ranks osu!
 * itself reports (dotnet/App/RankEvents.cs).
 */
export function activityRow(event) {
  let text;
  // osu-web gives every entry a 28px icon column; only a medal has something to put in it,
  // but the column is kept on every row so the text lines up down the feed.
  let icon = '';
  switch (event.type) {
    case 'medal':
      // osu!'s own wording (`events.achievement`), with the profile standing in for the user.
      text = t('activity.medal', { name: escapeHtml(event.name) });
      icon = medalBadge({ ...event, achievedAt: event.at }, 'recent-activity');
      break;
    case 'best':
      icon = feedIcon('new-best.png');
      text = t('activity.best', {
        pp: fmtPp(event.pp),
        map:
          escapeHtml(original(event.title, event.titleOriginal)) +
          (event.version ? ` [${escapeHtml(event.version)}]` : ''),
      });
      break;
    case 'level':
      icon = feedIcon('level-up.png');
      text = t('activity.level', { level: fmt(event.level) });
      break;
    case 'rank': {
      // osu!'s `events.rank`, read from the linked account (dotnet/App/RankEvents.cs), drawn as
      // osu-web's `parse-event.tsx` does: the account and the beatmap link to their osu! pages, a
      // top-50 rank is bold, and the grade sits in the icon column.
      const map =
        escapeHtml(original(event.title, event.titleOriginal)) +
        (event.version ? ` [${escapeHtml(event.version)}]` : '');
      const rank = fmt(event.rank);
      text = t('activity.rank', {
        user: `<strong>${osuLink(event.userId ? `users/${event.userId}` : null, escapeHtml(event.username ?? ''))}</strong>`,
        rank: event.rank <= 50 ? `<strong>${rank}</strong>` : rank,
        map: osuLink(event.beatmapId ? `beatmaps/${event.beatmapId}?mode=${RULESET_SLUGS[event.mode] ?? 'osu'}` : null, map),
        mode: escapeHtml(MODE_NAMES[event.mode] ?? ''),
      });
      icon = gradeBadge(event.grade);
      break;
    }
    case 'first':
      text = t('activity.first');
      break;
    default:
      return '';
  }

  return `<div class="activity">
  <div class="activity__icon">${icon}</div>
  <div class="activity__text">${text}</div>
  <div class="activity__time" title="${escapeHtml(fullDate(event.at))}">${escapeHtml(timeAgo(event.at))}</div>
</div>`;
}

export function activityList(events) {
  if (!events || events.length === 0) {
    return '<div class="u-empty">Nothing has happened yet.</div>';
  }
  return events.map(activityRow).join('');
}
