/**
 * Number, percentage and time formatting, matching how osu! presents each value.
 *
 * Every `Intl` call takes the page's language rather than the browser's default. They are
 * not the same thing once the language can be chosen: somebody reading the page in German on
 * an English-locale machine would otherwise get German words around `1,234.56` and
 * "3 hours ago", which is worse than either language on its own.
 */
import { currentLocale, t } from './i18n.js';

/**
 * The language to format in, as `Intl` wants it.
 *
 * Read on each call rather than captured, because the language can change while the page is
 * open and every formatter built from it would otherwise be stale. These are cheap, and the
 * page formats a few hundred values, not a few million.
 */
const intlLocale = () => currentLocale();


export function fmt(n, digits = 0) {
  return Number(n ?? 0).toLocaleString(intlLocale(), {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/**
 * How many decimals pp is shown with: Settings -> Appearance (issue #42). Whole numbers by
 * default, as osu! shows it, and at most three, as many as osu!'s own API gives.
 */
export const MAX_PP_DECIMALS = 3;
let ppDecimals = 0;

/** From config.json's `ppDecimals`. Anything but a whole number from 0 to 3 is the default. */
export function setPpDecimals(n) {
  ppDecimals = Number.isInteger(n) && n >= 0 && n <= MAX_PP_DECIMALS ? n : 0;
}

/** A pp value, to as many decimals as Settings says. */
export function fmtPp(n) {
  return fmt(n, ppDecimals);
}

/**
 * A change in the profile's total pp (#62, #58): signed, to two decimals, since a new score often
 * moves the total by less than one. Empty for no change.
 */
export function fmtPpChange(n) {
  if (!Number.isFinite(n) || Math.abs(n) < 0.005) return '';
  return `${n > 0 ? '+' : '−'}${fmt(Math.abs(n), 2)}pp`;
}

/** osu! shows accuracy to two decimals, from a 0..1 fraction. */
export function pct(fraction, digits = 2) {
  return `${fmt((fraction ?? 0) * 100, digits)}%`;
}

export function escapeHtml(s) {
  return String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

/** A local time in the format a `datetime-local` input takes, without a zone suffix. */
export function localDateTimeInput(ms) {
  return new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

const UNITS = [
  ['year', 31_536_000_000],
  ['month', 2_592_000_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1000],
];

/** "3 hours ago", the way the profile page timestamps every score. */
export function timeAgo(ms) {
  const diff = Date.now() - ms;
  if (!Number.isFinite(diff)) return '';
  if (Math.abs(diff) < 45_000) return t('time.justNow');

  // The unit names come from the browser's own data, so "vor 3 Stunden" needs no string here
  // -- only the language to say it in.
  const rtf = new Intl.RelativeTimeFormat(intlLocale(), { numeric: 'auto' });
  for (const [unit, size] of UNITS) {
    if (Math.abs(diff) >= size) return rtf.format(-Math.round(diff / size), unit);
  }
  return t('time.justNow');
}

export function fullDate(ms) {
  return new Date(ms).toLocaleString(intlLocale());
}

/** "9 Sep 2026" -- a date with no time, for somewhere too narrow to carry one. */
export function shortDate(ms) {
  return new Date(ms).toLocaleDateString(intlLocale(), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/** "Sep 2026" -- the x-axis label on the play history chart. osu-web's `MMM YYYY`. */
export function monthLabel(ms) {
  return new Date(ms).toLocaleDateString(intlLocale(), {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** "September 2026" -- the month in a chart tooltip. osu-web's `MMMM YYYY`. */
export function monthTitle(ms) {
  return new Date(ms).toLocaleDateString(intlLocale(), {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * Total Play Time as osu-web's `playTimeStrings` writes it: `2d 5h 13m` on the page, with
 * `53 hours` -- or `97 minutes`, below two hours -- as the hover title. Days only appear
 * once there is at least one.
 */
export function playTimeStrings(seconds) {
  const totalMinutes = Math.floor((seconds ?? 0) / 60);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;

  const roundedHours = Math.round((seconds ?? 0) / 3600);
  /*
   * Two keys per unit rather than one with a number in it, because "1 minute" and
   * "2 minutes" differ in more languages than English, and in ways a suffix cannot express.
   * Languages with more than two plural forms are served by whichever of these fits best;
   * this is a hover title on one figure, not a sentence that has to parse.
   */
  const minuteCount = { n: fmt(totalMinutes) };
  const title =
    roundedHours < 2
      ? totalMinutes === 1
        ? t('time.minute', minuteCount)
        : t('time.minutes', minuteCount)
      : t('time.hours', { n: fmt(roundedHours) });

  // `2d 5h 13m`: the letters are units, and a language that abbreviates them differently
  // says so here.
  const value =
    (days > 0 ? `${t('time.dShort', { n: fmt(days) })} ` : '') +
    `${t('time.hShort', { n: hours })} ${t('time.mShort', { n: minutes })}`;

  return { title, value };
}

const DAY_MS = 86_400_000;

/**
 * "40 days ago", or "now" for today.
 *
 * The rank chart's x axis on osu! is days-ago rather than a date, and its tooltip says so
 * in those words (`common.time.days_ago`, with `now` at zero). Counted in whole UTC days,
 * because that is the granularity the chart itself has -- one point per day.
 */
export function daysAgoLabel(ms) {
  const days = Math.round((Date.now() - ms) / DAY_MS);
  if (days <= 0) return t('time.now');
  const count = { n: fmt(days) };
  return days === 1 ? t('time.dayAgo', count) : t('time.daysAgo', count);
}

export const MODE_NAMES = ['osu!', 'osu!taiko', 'osu!catch', 'osu!mania'];

/**
 * Country names, in the page's language, built once per language rather than per call.
 *
 * `Intl.DisplayNames` is not free to construct, and a profile page asks for the same handful
 * of countries over and over -- so it is cached, and thrown away when the language changes.
 */
let regionNames = null;
let regionLocale = null;

const REGION_NAMES = () => {
  if (regionNames && regionLocale === currentLocale()) return regionNames;
  try {
    regionLocale = currentLocale();
    regionNames = new Intl.DisplayNames([regionLocale], { type: 'region' });
    return regionNames;
  } catch {
    return null;
  }
};

/**
 * `US` -> `United States`. osu! writes the country's name beside the flag rather than its
 * code, and `Intl.DisplayNames` is built into every browser this page runs in -- so the
 * names cost no bytes and are already localised. An unrecognised code falls back to
 * itself rather than being dropped.
 */
export function countryName(code) {
  try {
    return REGION_NAMES()?.of(code) ?? code;
  } catch {
    return code;
  }
}

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * A position in an audio clip, as osu-web's player writes it (`osu-audio/time-format.ts`).
 * The format is picked by the clip's *length*, so the two timestamps always match: `0:07`
 * under ten minutes, `07:32` under an hour, then `1:07:32`, then `01:07:32`.
 */
export function audioTime(seconds, duration) {
  const total = Math.floor(Math.max(0, seconds || 0));
  const s = total % 60;
  const minutes = Math.floor(total / 60);
  if (duration < 600) return `${minutes}:${pad2(s)}`;
  if (duration < 3600) return `${pad2(minutes)}:${pad2(s)}`;
  const hours = Math.floor(minutes / 60);
  const rest = `${pad2(minutes % 60)}:${pad2(s)}`;
  return duration < 36000 ? `${hours}:${rest}` : `${pad2(hours)}:${rest}`;
}
