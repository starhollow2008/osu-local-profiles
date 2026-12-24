/**
 * The page a tab gets when it is loaded while the app is stopped, in place of the browser's error:
 * it says so and comes back by itself once the app runs.
 *
 * web/sw.js shows it, and cannot ask the app for anything by then. So the running page writes it
 * ahead of time, in its own language and colours, into the browser's cache.
 */
import { t, currentLocale } from './i18n.js';
import { escapeHtml } from './format.js';

/** Both are named in web/sw.js too. */
const CACHE = 'osu-local-profiles';
const OFFLINE = '/offline';

/** Any answer is the app, or whatever has the port now: load it. Only in front, as nobody sees a tab behind. */
const RECONNECT = `
const look = async () => {
  if (document.hidden) return;
  try { await fetch('/api/app', { cache: 'no-store' }); } catch { return; }
  location.reload();
};
setInterval(look, 1000);
document.addEventListener('visibilitychange', look);`;

/** Split, as a shared copy holds this file inside a script, which the whole tag would end. */
const END_SCRIPT = '</' + 'script>';

/** The whole page as HTML. `tabs` is one-tab.js's source, so a stopped tab is found as any other is. */
export function offlinePage({ lang, title, text, look, tabs }) {
  return `<!doctype html>
<html lang="${escapeHtml(lang)}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>osu! local profiles</title>
<style>
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: ${look.page}; color: ${look.text}; font: 16px/1.5 ${look.font}; }
main { max-width: 30rem; margin: 20px; padding: 24px 32px; box-sizing: border-box; text-align: center; border-radius: 10px; background: ${look.card}; }
h1 { margin: 0 0 4px; font-size: 20px; }
p { margin: 0; }
</style>
<main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></main>
<script type="module">
${tabs}
joinTabs();
${RECONNECT}
${END_SCRIPT}
</html>
`;
}

/** The colours the page is drawn in now, which follow the profile's colour. */
function lookNow() {
  const page = getComputedStyle(document.body);
  const card = getComputedStyle(document.documentElement).getPropertyValue('--hsl-b4');
  return { page: page.backgroundColor, card: `hsl(${card})`, text: page.color, font: page.fontFamily };
}

let tabsSource = null;
let kept = null;

/** Write it again if the language or the colours changed. Without it, the browser's own error shows. */
export async function keepOfflinePage() {
  if (!('serviceWorker' in navigator) || !('caches' in window)) return;
  try {
    tabsSource ??= fetch('/js/one-tab.js').then((r) => (r.ok ? r.text() : Promise.reject(new Error('one-tab.js'))));
    const html = offlinePage({
      lang: currentLocale(),
      title: t('quit.notRunning'),
      text: t('quit.picksUp'),
      look: lookNow(),
      tabs: await tabsSource,
    });
    if (html === kept) return;
    const cache = await caches.open(CACHE);
    await cache.put(OFFLINE, new Response(html, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
    if (kept === null) await navigator.serviceWorker.register('/sw.js');
    kept = html;
  } catch {
    tabsSource = null;
  }
}
