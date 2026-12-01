/**
 * The player's own stylesheet, data/custom.css (Settings -> Appearance -> Custom CSS). The page
 * links it after its own stylesheets, as `/custom.css`, which the app serves empty when there is
 * none, so it can change anything about how the page looks without a setting for each thing.
 *
 * Opened with `?safe` in its address, the page leaves it out, so a stylesheet that hides Settings
 * or the page itself can still be put right. Done as this module loads, before the page draws.
 *
 * A shared copy carries the stylesheet inlined, as it does the page's own (web/js/share-copy.js),
 * so the copy looks as the sharer's page does; there it has no link to find, and this does nothing.
 */

const link = () => document.querySelector('link[rel="stylesheet"][href^="/custom.css"]');

/** Whether the page was opened with `?safe`, leaving the stylesheet out. */
export const safeMode = new URLSearchParams(location.search).has('safe');

if (safeMode) {
  const sheet = link();
  if (sheet) sheet.disabled = true;
}

/** Load the stylesheet again after it changed, here or in another tab. Not in safe mode. */
export function reloadCustomCss() {
  const sheet = link();
  if (!sheet || safeMode) return;
  sheet.href = `/custom.css?v=${Date.now()}`;
}
