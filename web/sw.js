/**
 * Shows the page web/js/offline.js wrote when the app's own page is loaded while the app is stopped.
 *
 * It touches nothing else: only the two page addresses, never the API, a download or a file, and
 * the app is always asked first, so it can never show an old page. When something other than this
 * app answers on the address, it removes itself and that page.
 */
const CACHE = 'osu-local-profiles';
const OFFLINE = '/offline';
const PAGES = /^\/(?:scores\/\d+\/?)?$/;

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('fetch', (e) => {
  if (e.request.mode === 'navigate' && PAGES.test(new URL(e.request.url).pathname)) e.respondWith(load(e));
});

async function load(e) {
  let response;
  try {
    response = await fetch(e.request);
  } catch {
    const cache = await caches.open(CACHE);
    return (await cache.match(OFFLINE)) ?? Response.error();
  }
  // Server.cs puts this on both pages.
  if (!response.headers.has('X-Osu-Local-Profiles')) {
    e.waitUntil(Promise.all([self.registration.unregister(), caches.delete(CACHE)]));
  }
  return response;
}
