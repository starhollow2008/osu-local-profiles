/**
 * Starting the app again goes back to the tab it already has, rather than leaving a second one.
 *
 * The app cannot see the browser's tabs, and waiting to find out whether one reconnects would hold
 * up every start. So it opens its page at once, marked `?opened=start` (the app has just started)
 * or `?opened=again` (it was running), and the pages settle it between themselves:
 *
 * - The tab that was in front a moment ago stays: the new one closes, which puts the browser back
 *   on it, and it reloads if the app has just started.
 * - Otherwise the new tab stays, being the one in front, and one older profile tab closes. A browser
 *   lets a page close its own tab only while it has been nowhere else; one that has, stays open.
 *
 * Only a tab the app opened asks, so tabs opened by hand are left alone. The page shown while the
 * app is stopped runs this file as well (offline.js), so it imports nothing.
 */

const CHANNEL = 'osu-local-profiles.tabs';
/** When this tab was last in front, kept through a reload. */
const LAST_SEEN = 'osu-local-profiles.last-seen';
/** How far apart a tab being covered and the new one opening may be, in ms. */
const SAME_MOMENT = 2000;
/** When to ask, in ms: more than once, as an older tab may be reloading. */
const ASK_AT = [0, 250, 600];
/** How long to look for the tab that was in front before settling for one behind, in ms. */
const SETTLE_AFTER = 800;

/** What a tab answers to one the app opened at `openedAt`, or null when it is not the older one. */
export function answerTo(openedAt, tab) {
  if (!(tab.openedAt < openedAt)) return null;
  const front = tab.hidden && tab.lastSeen != null && Math.abs(openedAt - tab.lastSeen) < SAME_MOMENT;
  return { front, closable: tab.path === '/' && tab.historyLength === 1 && !tab.busy };
}

/**
 * Take part, and ask if the app opened this tab. `busy()` says something is open that a reload or
 * a close would lose.
 */
export function joinTabs({ busy = () => false } = {}) {
  const address = new URL(location.href);
  const opened = address.searchParams.get('opened');
  if (opened) {
    address.searchParams.delete('opened');
    history.replaceState(history.state, '', address);
  }
  if (!('BroadcastChannel' in window)) return;

  const seen = () => {
    try {
      sessionStorage.setItem(LAST_SEEN, String(Date.now()));
    } catch {
      /* site data blocked: this tab is never taken for the one in front */
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) seen();
  });
  // Reloading while in front: covered before the page is back, it would not know when.
  window.addEventListener('pagehide', () => {
    if (!document.hidden) seen();
  });
  const lastSeen = () => {
    try {
      return Number(sessionStorage.getItem(LAST_SEEN)) || null;
    } catch {
      return null;
    }
  };

  const me = `${Date.now()}-${Math.random()}`;
  const openedAt = performance.timeOrigin;
  const channel = new BroadcastChannel(CHANNEL);
  let asking = Boolean(opened);
  let behind = null;

  const settle = (to, act) => {
    asking = false;
    channel.postMessage({ to, act, started: opened === 'start' });
    // A moment for the message to leave before this tab does.
    if (act === 'stay') setTimeout(() => window.close(), 50);
  };

  channel.onmessage = ({ data }) => {
    if (data.ask) {
      const answer = answerTo(data.openedAt, {
        openedAt,
        hidden: document.hidden,
        lastSeen: lastSeen(),
        path: location.pathname,
        historyLength: history.length,
        busy: busy(),
      });
      if (answer) channel.postMessage({ to: data.ask, from: me, ...answer });
      return;
    }
    if (data.to !== me) return;
    if (data.act === 'stay') {
      if (data.started && !busy()) location.reload();
    } else if (data.act === 'close') {
      window.close();
    } else if (asking) {
      if (data.front) settle(data.from, 'stay');
      else if (data.closable) behind ??= data.from;
    }
  };

  if (!asking) return;
  for (const after of ASK_AT) {
    setTimeout(() => {
      if (asking) channel.postMessage({ ask: me, openedAt });
    }, after);
  }
  setTimeout(() => {
    if (asking && behind) settle(behind, 'close');
    asking = false;
  }, SETTLE_AFTER);
}
