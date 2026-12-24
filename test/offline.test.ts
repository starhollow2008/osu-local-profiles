import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { offlinePage } from '../web/js/offline.js';

const read = (file: string) => fs.readFileSync(new URL(`../web/${file}`, import.meta.url), 'utf8');

test('the offline page is in the given language and colours, and finds other tabs', () => {
  const html = offlinePage({
    lang: 'de',
    title: 'läuft <nicht>',
    text: 'gleich & wieder',
    look: { page: 'rgb(1, 2, 3)', card: 'rgb(4, 5, 6)', text: 'rgb(7, 8, 9)', font: 'Nunito' },
    tabs: read('js/one-tab.js'),
  });
  assert.match(html, /<html lang="de">/);
  assert.match(html, /<h1>läuft &lt;nicht&gt;<\/h1><p>gleich &amp; wieder<\/p>/);
  assert.match(html, /background: rgb\(1, 2, 3\)/);
  assert.match(html, /^joinTabs\(\);$/m);
  // Inlined as it is, so it can neither import nor end the script it is in.
  assert.equal(html.match(/<\/script>/g)?.length, 1);
  assert.doesNotMatch(read('js/one-tab.js'), /^import /m);
});

/** web/sw.js run with a stand-in for the browser: what a page load gets, and what it leaves behind. */
async function visit(url: string, { mode = 'navigate', network }: { mode?: string; network: () => Promise<Response> }) {
  const listeners: Record<string, (e: any) => void> = {};
  const done: string[] = [];
  const waits: Promise<unknown>[] = [];
  let answer: Promise<Response> | null = null;
  vm.runInNewContext(read('sw.js'), {
    URL, Response, Promise,
    fetch: network,
    caches: {
      open: async (name: string) => ({ match: async (path: string) => new Response(`${name}${path}`, { status: 503 }) }),
      delete: async (name: string) => done.push(`deleted ${name}`),
    },
    self: {
      addEventListener: (type: string, fn: (e: any) => void) => (listeners[type] = fn),
      registration: { unregister: async () => done.push('unregistered') },
    },
  });
  listeners.fetch!({
    request: { mode, url: `http://localhost:7272${url}` },
    respondWith: (r: Promise<Response>) => (answer = r),
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  });
  const response = await (answer as Promise<Response> | null);
  await Promise.all(waits);
  return { response, done };
}

const stopped = () => Promise.reject(new TypeError('Failed to fetch'));

test('a page loaded while the app is stopped gets the offline page', async () => {
  for (const url of ['/', '/?view=rankings', '/scores/12']) {
    const { response, done } = await visit(url, { network: stopped });
    assert.equal(await response?.text(), 'osu-local-profiles/offline', url);
    assert.deepEqual(done, []);
  }
});

test('the API, downloads and files are left to the browser', async () => {
  for (const url of ['/api/backup', '/api/export/scores.csv?lang=en', '/js/main.js', '/scores/12/x']) {
    assert.equal((await visit(url, { network: stopped })).response, null, url);
  }
  assert.equal((await visit('/', { mode: 'cors', network: stopped })).response, null);
});

test('it stays for the app and removes itself when another program has the port', async () => {
  const ours = await visit('/', { network: async () => new Response('page', { headers: { 'X-Osu-Local-Profiles': '1' } }) });
  assert.equal(await ours.response?.text(), 'page');
  assert.deepEqual(ours.done, []);
  const other = await visit('/', { network: async () => new Response('other') });
  assert.equal(await other.response?.text(), 'other');
  assert.deepEqual(other.done.sort(), ['deleted osu-local-profiles', 'unregistered']);
});
