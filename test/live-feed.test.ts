import { test } from 'node:test';
import assert from 'node:assert/strict';
// The page's JavaScript modules are bundled directly and do not have TypeScript declarations.
// @ts-expect-error browser module, exercised here with a small DOM/EventSource harness
import { createLiveFeed } from '../web/js/live-feed.js';

class Events {
  listeners = new Map<string, ((event: any) => void)[]>();
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  dispatch(type: string, event: any = {}) {
    return Promise.all((this.listeners.get(type) ?? []).map((listener) => listener(event)));
  }
}

class SharedStorage {
  windows: FakeWindow[] = [];
  value = new Map<string, string>();
  setItem(key: string, value: string, owner: FakeWindow) {
    const oldValue = this.value.get(key) ?? null;
    this.value.set(key, value);
    for (const target of this.windows) {
      if (target !== owner) target.dispatch('storage', { key, oldValue, newValue: value });
    }
  }
}

class FakeWindow extends Events {
  reloads = 0;
  fetchCalls: { url: string; init: any }[] = [];
  fetchImpl: (url: string, init: any) => Promise<{ ok: boolean; json: () => Promise<any> }> =
    async () => ({ ok: true, json: async () => ({ acknowledged: true }) });
  location = { reload: () => this.reloads++ };
  localStorage: { setItem: (key: string, value: string) => void };
  BroadcastChannel?: typeof FakeChannel;
  constructor(storage: SharedStorage, BroadcastChannel?: typeof FakeChannel) {
    super();
    this.BroadcastChannel = BroadcastChannel;
    this.localStorage = { setItem: (key, value) => storage.setItem(key, value, this) };
    this.fetch = async (url, init) => {
      this.fetchCalls.push({ url, init });
      return this.fetchImpl(url, init);
    };
    storage.windows.push(this);
  }
  fetch: (url: string, init: any) => Promise<{ ok: boolean; json: () => Promise<any> }>;
}

class FakeChannel {
  static channels = new Map<string, FakeChannel[]>();
  listeners = new Map<string, ((event: any) => void)[]>();
  constructor(name: string) {
    FakeChannel.channels.set(name, [...(FakeChannel.channels.get(name) ?? []), this]);
  }
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  postMessage(data: unknown) {
    for (const peer of FakeChannel.channels.get('osu-local-profiles') ?? []) {
      if (peer !== this) for (const listener of peer.listeners.get('message') ?? []) listener({ data });
    }
  }
  close() {}
  static reset() {
    FakeChannel.channels.clear();
  }
}

class FakeEventSource extends Events {
  static opened: FakeEventSource[] = [];
  closed = false;
  url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeEventSource.opened.push(this);
  }
  close() {
    this.closed = true;
  }
  dispatch(type: string, event: any = {}) {
    if (this.closed) return Promise.resolve([]);
    return super.dispatch(type, event);
  }
  static reset() {
    FakeEventSource.opened = [];
  }
}

function page(storage: SharedStorage, hidden: boolean, withChannel = true) {
  const document = Object.assign(new Events(), { hidden });
  const window = new FakeWindow(storage, withChannel ? FakeChannel : undefined) as FakeWindow & { EventSource: typeof FakeEventSource };
  window.EventSource = FakeEventSource;
  const connections: boolean[] = [];
  const feed = createLiveFeed({
    document,
    window,
    handlers: {},
    onReopen: () => window.location.reload(),
    onOpen(_event: unknown, reconnected: boolean) {
      connections.push(reconnected);
    },
    onError() {},
  });
  return { document, window, feed, connections };
}

test('only visible tabs open SSE and visibility changes hand ownership back', () => {
  FakeEventSource.reset();
  FakeChannel.reset();
  const storage = new SharedStorage();
  const visible = page(storage, false);
  const hidden = page(storage, true);

  visible.feed.open();
  hidden.feed.open();
  assert.equal(FakeEventSource.opened.length, 1);
  assert.equal(FakeEventSource.opened[0]!.url, '/api/events');

  visible.document.hidden = true;
  visible.document.dispatch('visibilitychange');
  assert.equal(FakeEventSource.opened[0]!.closed, true);
  assert.equal(FakeEventSource.opened.length, 1);

  hidden.document.hidden = false;
  hidden.document.dispatch('visibilitychange');
  assert.equal(FakeEventSource.opened.length, 2);
  assert.equal(FakeEventSource.opened[1]!.closed, false);
});

test('successful SSE reconnects are distinguished from the initial connection', () => {
  FakeEventSource.reset();
  FakeChannel.reset();
  const storage = new SharedStorage();
  const visible = page(storage, false);
  visible.feed.open();

  const first = FakeEventSource.opened[0]!;
  first.dispatch('open');
  assert.deepEqual(visible.connections, [false]);

  // EventSource can reconnect the same stream after a network interruption.
  first.dispatch('error');
  first.dispatch('open');
  assert.deepEqual(visible.connections, [false, true]);

  // A visibility handoff creates a new EventSource, but it is still a reconnect for this page.
  visible.document.hidden = true;
  visible.document.dispatch('visibilitychange');
  visible.document.hidden = false;
  visible.document.dispatch('visibilitychange');
  const second = FakeEventSource.opened[1]!;
  second.dispatch('open');
  assert.deepEqual(visible.connections, [false, true, true]);
});

test('a visible tab relays the request ID before acknowledging and reloading itself', async () => {
  FakeEventSource.reset();
  FakeChannel.reset();
  const storage = new SharedStorage();
  const visible = page(storage, false);
  const hidden = page(storage, true);
  visible.feed.open();
  hidden.feed.open();

  const source = FakeEventSource.opened[0]!;
  let releaseAck!: (result: { ok: boolean; json: () => Promise<any> }) => void;
  visible.window.fetchImpl = async () => new Promise((resolve) => { releaseAck = resolve; });
  const handling = source.dispatch('reopen', { data: '{"id":"request-123"}' });

  assert.equal(visible.window.reloads, 0);
  assert.equal(hidden.window.reloads, 1);
  assert.equal(visible.window.fetchCalls.length, 1);
  assert.equal(visible.window.fetchCalls[0]!.url, '/api/browser/reopen/ack');
  assert.deepEqual(JSON.parse(visible.window.fetchCalls[0]!.init.body), { id: 'request-123' });
  releaseAck({ ok: true, json: async () => ({ acknowledged: true }) });
  await handling;
  assert.equal(visible.window.reloads, 1);

  await source.dispatch('reopen', { data: '{"id":"request-123"}' });
  assert.equal(visible.window.fetchCalls.length, 1);
  assert.equal(hidden.window.reloads, 1);
});

test('two visible tabs both acknowledge and reload while a hidden tab reloads only once', async () => {
  FakeEventSource.reset();
  FakeChannel.reset();
  const storage = new SharedStorage();
  const firstVisible = page(storage, false);
  const secondVisible = page(storage, false);
  const hidden = page(storage, true);
  firstVisible.feed.open();
  secondVisible.feed.open();
  hidden.feed.open();

  await Promise.all(FakeEventSource.opened.map((source) =>
    source.dispatch('reopen', { data: '{"id":"shared-request"}' }),
  ));

  assert.equal(firstVisible.window.fetchCalls.length, 1);
  assert.equal(secondVisible.window.fetchCalls.length, 1);
  assert.equal(firstVisible.window.reloads, 1);
  assert.equal(secondVisible.window.reloads, 1);
  // Both BroadcastChannel and storage carry the same ID; duplicate delivery is collapsed.
  assert.equal(hidden.window.reloads, 1);
});

test('storage events relay the correlated ID when BroadcastChannel is unavailable', async () => {
  FakeEventSource.reset();
  FakeChannel.reset();
  const storage = new SharedStorage();
  const visible = page(storage, false, false);
  const hidden = page(storage, true, false);
  visible.feed.open();
  hidden.feed.open();

  await FakeEventSource.opened[0]!.dispatch('reopen', { data: '{"id":"storage-request"}' });

  assert.equal(visible.window.reloads, 1);
  assert.equal(hidden.window.reloads, 1);
});

test('closing EventSource before a queued reopen dispatch suppresses delivery and acknowledgement', async () => {
  FakeEventSource.reset();
  FakeChannel.reset();
  const storage = new SharedStorage();
  const visible = page(storage, false);
  visible.feed.open();
  const source = FakeEventSource.opened[0]!;

  // Model an event queued by EventSource but not yet dispatched when close() runs.
  visible.feed.close();
  await source.dispatch('reopen', { data: '{"id":"never-dispatched"}' });

  assert.equal(visible.window.fetchCalls.length, 0);
  assert.equal(visible.window.reloads, 0);
});

test('a stale acknowledgement response does not reload the visible tab', async () => {
  FakeEventSource.reset();
  FakeChannel.reset();
  const storage = new SharedStorage();
  const visible = page(storage, false);
  const hidden = page(storage, true);
  visible.window.fetchImpl = async () => ({ ok: true, json: async () => ({ acknowledged: false }) });
  visible.feed.open();
  hidden.feed.open();

  await FakeEventSource.opened[0]!.dispatch('reopen', { data: '{"id":"stale-request"}' });

  assert.equal(hidden.window.reloads, 1);
  assert.equal(visible.window.reloads, 0);
});

test('a tab that closes its stream while acknowledging a reopen does not claim the request', async () => {
  FakeEventSource.reset();
  FakeChannel.reset();
  const storage = new SharedStorage();
  const visible = page(storage, false);
  const hidden = page(storage, true);
  let releaseAck!: (result: { ok: boolean; json: () => Promise<any> }) => void;
  visible.window.fetchImpl = async () => new Promise((resolve) => { releaseAck = resolve; });
  visible.feed.open();
  hidden.feed.open();

  const handling = FakeEventSource.opened[0]!.dispatch('reopen', { data: '{"id":"handoff-request"}' });
  await Promise.resolve();
  assert.equal(hidden.window.reloads, 1);
  assert.equal(visible.window.fetchCalls.length, 1);

  // The page loses visibility while its acknowledgement is pending. The relay has already
  // reached the hidden tab, but this page no longer owns the SSE connection.
  visible.document.hidden = true;
  visible.document.dispatch('visibilitychange');
  releaseAck({ ok: true, json: async () => ({ acknowledged: true }) });
  await handling;

  assert.equal(visible.window.reloads, 0);
  assert.equal(hidden.window.reloads, 1);
});

test('the visible tab does not acknowledge when neither relay transport works', async () => {
  FakeEventSource.reset();
  FakeChannel.reset();
  const storage = new SharedStorage();
  const visible = page(storage, false, false);
  visible.window.localStorage.setItem = () => { throw new Error('storage blocked'); };
  visible.feed.open();

  await FakeEventSource.opened[0]!.dispatch('reopen', { data: '{"id":"unrelayed-request"}' });

  assert.equal(visible.window.fetchCalls.length, 0);
  assert.equal(visible.window.reloads, 0);
});
