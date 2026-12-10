// Service worker: makes the app installable/offline and adds COOP/COEP headers so WASM can use threads
// (cross-origin isolation) even on static hosts such as GitHub Pages. Open the app with ?noisolation to unregister it.
const CACHE = 'p0-v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // models (HF) & API calls go straight to network
  e.respondWith((async () => {
    let res;
    try { res = await fetch(e.request); if (res.ok) (await caches.open(CACHE)).put(e.request, res.clone()); }
    catch { res = await caches.match(e.request); if (!res) return new Response('offline', { status: 503 }); }
    if (res.status === 0) return res;
    const h = new Headers(res.headers);
    h.set('Cross-Origin-Embedder-Policy', 'credentialless'); h.set('Cross-Origin-Opener-Policy', 'same-origin');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  })());
});
