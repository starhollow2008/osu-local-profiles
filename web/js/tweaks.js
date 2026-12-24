/**
 * Tangy's tweaks (Settings -> Appearance): layout the app's creator likes better than osu!'s, off by
 * default. Each is CSS alone, in web/css/tweaks.css; anything that changes what the page shows or
 * does is a setting of its own instead.
 *
 * What is kept is the look and what was changed by hand in it, not a list of ticks, so a tweak
 * added later is already on for a player who has them all (`tweaks` in config.json). To add one:
 * its id here, its rules in tweaks.css, and its checkbox in web/index.html.
 */

/** Every tweak, by the id its checkbox and its CSS use. */
export const TWEAKS = ['separateSections', 'tallStats'];

/** So the page starts in its look before the app has answered, as with the font (web/js/font.js). */
const STORAGE_KEY = 'osu-local-profiles.tweaks';

/** The tweaks that are on. */
export function tweaksOn(saved) {
  const all = saved?.look === 'tangy';
  const changed = new Set(Array.isArray(saved?.changed) ? saved.changed : []);
  return TWEAKS.filter((id) => changed.has(id) !== all);
}

/** What to keep once exactly `on` are ticked. All or none of them is a look with nothing changed. */
export function tweaksWith(saved, on) {
  if (on.length === TWEAKS.length) return { look: 'tangy', changed: [] };
  if (on.length === 0) return { look: 'osu', changed: [] };
  const look = saved?.look === 'tangy' ? 'tangy' : 'osu';
  return { look, changed: TWEAKS.filter((id) => on.includes(id) !== (look === 'tangy')) };
}

/** Lay the page out with the saved tweaks, an attribute on <html> that tweaks.css reads. */
export function applyTweaks(saved) {
  document.documentElement.dataset.tweaks = tweaksOn(saved).join(' ');
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved ?? null));
  } catch {
    /* site data blocked: the app's config still arrives shortly */
  }
}

/** The look this browser last had. */
export function applyRememberedTweaks() {
  try {
    applyTweaks(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'));
  } catch {
    applyTweaks(null);
  }
}
