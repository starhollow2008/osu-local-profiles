/**
 * The page's typeface: Nunito, which ships with the app (web/css/fonts.css), the system's
 * own font at osu-web's weights as asked, or Torus where it is installed (Nunito where it is
 * not). Settings -> Appearance -> Font.
 *
 * Kept the way the language and original-language metadata are (web/js/metadata.js):
 * `localStorage`, so the page starts in it before the app has answered anything, and
 * `config.json`, so a second browser, a score screenshot and a saved copy agree with the first.
 * The choice is an attribute on <html> that web/css/tokens.css reads, set as soon as this
 * module loads.
 */

const STORAGE_KEY = 'osu-local-profiles.font';

/** The choices, the first being the default. */
export const FONTS = ['nunito', 'system', 'torus'];

const clean = (font) => (FONTS.includes(font) ? font : FONTS[0]);

// Not an exported `let`: the shared copy bundles these modules (web/js/bundle.js), and an
// imported binding would be a snapshot of whatever this was when the page loaded.
let current = read();
apply();

function read() {
  try {
    return clean(localStorage.getItem(STORAGE_KEY));
  } catch {
    // A browser with site data blocked. The app's own config still arrives shortly.
    return FONTS[0];
  }
}

function apply() {
  document.documentElement.dataset.font = current;
}

/** The typeface in use, `nunito`, `system` or `torus`. */
export function pageFont() {
  return current;
}

/**
 * Use a typeface and remember it in this browser. Returns whether it changed. Saving it to the
 * app is the caller's, through /api/app-config.
 */
export function setPageFont(font) {
  const next = clean(font);
  if (next === current) return false;
  current = next;
  apply();
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* site data blocked: the app's config still remembers */
  }
  return true;
}

/**
 * Whether any of `families` is installed on this computer. A local font draws a test line at a
 * width of its own, so the line is measured in each family against two generic faces; the same
 * width under both means the browser fell through to the generic one.
 */
export function fontInstalled(families = ['Torus', 'Torus Pro']) {
  try {
    const ctx = document.createElement('canvas').getContext('2d');
    const sample = 'mmmmmmmmmmlli WQ@#0123456789';
    for (const generic of ['monospace', 'serif']) {
      ctx.font = `72px ${generic}`;
      const fallback = ctx.measureText(sample).width;
      for (const family of families) {
        ctx.font = `72px "${family}", ${generic}`;
        if (ctx.measureText(sample).width !== fallback) return true;
      }
    }
  } catch {
    /* no canvas: say not installed, which leaves the font as it is */
  }
  return false;
}

/**
 * What the one-time Torus check (#55) should save, or null when there is nothing to do. Every font
 * list used to begin with Torus, so a player who has it saw it whatever they chose; the first time
 * this page meets a config that has not been checked, an installed Torus becomes the choice, so
 * the page looks as it did, and after that the choice is left alone.
 */
export function torusCheck(config, installed = fontInstalled) {
  if (!config || config.fontTorusChecked !== false) return null;
  return config.font !== 'torus' && installed() ? { fontTorusChecked: true, font: 'torus' } : { fontTorusChecked: true };
}

/**
 * The app's answer, applied once it arrives. A config that has never said (an older
 * config.json) leaves this browser's answer alone.
 */
export function applyConfigFont(config) {
  const wanted = config?.font;
  if (FONTS.includes(wanted)) setPageFont(wanted);
}
