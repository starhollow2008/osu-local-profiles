/**
 * Own the live feed only while this tab is visible. A visible tab relays launcher reopen requests
 * to every other open tab, including background tabs which have deliberately closed their SSE.
 */
export function createLiveFeed({
  document,
  window,
  handlers,
  onReopen,
  onOpen,
  onError,
  shouldConnect = () => true,
}) {
  const channelName = 'osu-local-profiles';
  const storageKey = 'osu-local-profiles:reopen';
  const channel = typeof window.BroadcastChannel === 'function' ? new window.BroadcastChannel(channelName) : null;
  let source = null;
  let reloading = false;
  let hasConnected = false;
  const received = new Set();
  const announced = new Set();

  function receiveReopen(id) {
    if (typeof id !== 'string' || !id || received.has(id) || reloading) return;
    received.add(id);
    if (received.size > 32) received.delete(received.values().next().value);
    reloading = true;
    onReopen();
  }

  channel?.addEventListener('message', (event) => {
    if (document.hidden && event.data?.type === 'reopen') receiveReopen(event.data.id);
  });

  function onStorage(event) {
    if (!document.hidden || event.key !== storageKey || event.newValue == null) return;
    try {
      const message = JSON.parse(event.newValue);
      receiveReopen(message.id);
    } catch {
      // Ignore old, malformed or unrelated storage values.
    }
  }

  async function announceReopen(event, isCurrent) {
    let data = event.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        return;
      }
    }
    const id = data?.id;
    if (typeof id !== 'string' || !id || reloading || announced.has(id)) return;
    announced.add(id);
    if (announced.size > 32) announced.delete(announced.values().next().value);
    const message = { type: 'reopen', id };
    let relayed = false;
    try {
      if (channel) {
        channel.postMessage(message);
        relayed = true;
      }
    } catch {
      // Try storage below; one working cross-tab transport is enough.
    }
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(message));
      relayed = true;
    } catch {
      // BroadcastChannel may still reach peers when browser storage is unavailable.
    }
    if (!relayed) return;
    try {
      const response = await window.fetch('/api/browser/reopen/ack', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      // The tab may have become hidden (and closed this stream) while the acknowledgement
      // was in flight. Its relay already reached the other tabs, so it must not claim the
      // request for a connection it no longer owns.
      if (!isCurrent()) return;
      if (!response.ok) return;
      const result = await response.json();
      if (!isCurrent() || result?.acknowledged !== true) return;
      reloading = true;
      onReopen();
    } catch {
      // No acknowledgement: let the server time out so the launcher opens a fresh page.
    }
  }

  function onConnectionOpen(event) {
    const reconnected = hasConnected;
    hasConnected = true;
    onOpen(event, reconnected);
  }

  function open() {
    if (source || document.hidden || !shouldConnect()) return;
    const current = new window.EventSource('/api/events');
    source = current;
    for (const [type, handler] of Object.entries(handlers)) current.addEventListener(type, handler);
    current.addEventListener('reopen', async (event) => {
      if (source === current && !document.hidden && shouldConnect()) {
        await announceReopen(event, () => source === current && !document.hidden && shouldConnect());
      }
    });
    current.addEventListener('error', onError);
    current.addEventListener('open', onConnectionOpen);
  }

  function close() {
    source?.close();
    source = null;
  }

  function onVisibilityChange() {
    if (document.hidden) close();
    else open();
  }

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('storage', onStorage);

  return { open, close };
}
