const WAITING = `<!doctype html><meta charset="utf-8"><title>osu! local profiles</title>
<body style="font:16px system-ui;background:#222;color:#eee;display:grid;place-items:center;height:100vh;margin:0">
<p>App not running - this tab reconnects when it starts.</p>
<script>
setInterval(async () => {
  try { if ((await fetch('/api/app', { cache: 'no-store' })).ok) location.reload(); } catch {}
}, 1000);
</script>`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(
    fetch(e.request).catch(
      () => new Response(WAITING, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
    ),
  );
});
