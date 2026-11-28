/* KeyPDF service worker — offline app shell + runtime caching.
   The precache list and version are injected by the host build
   (src/build/make-bundles.mjs). In an un-built copy PRECACHE stays empty and
   the worker still works via runtime cache-first. */
const CACHE_VERSION = '__CACHE_VERSION__';
const CACHE_NAME = 'keypdf-' + CACHE_VERSION;
const PRECACHE = [
  './',
  './index.html'
  /* __PRECACHE_LIST__ */
];

// Install: precache the app shell so the editor boots with no network.
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      // addAll fails the whole install if ONE request 404s; add individually so a
      // single missing/renamed asset never blocks the offline install.
      Promise.all(PRECACHE.map((url) =>
        cache.add(new Request(url, { cache: 'reload' })).catch(() => null)
      ))
    ).then(() => self.skipWaiting())
  );
});

// Activate: drop old versions, take control of open tabs immediately.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith('keypdf-') && k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Fetch: cache-first for same-origin GETs (the app is fully static), then fill
// the cache from the network so every asset used once is available offline.
// Navigations fall back to the cached shell when offline.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // let cross-origin pass through

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      if (cached) return safeResponse(cached);
      return fetch(req).then((res) => {
        // Only cache OK, basic (same-origin) responses.
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return safeResponse(res);
      }).catch(() => {
        // Offline and uncached: serve the app shell for navigations.
        if (req.mode === 'navigate') return caches.match('./index.html', { ignoreSearch: true }).then(safeResponse);
        return caches.match('./', { ignoreSearch: true }).then(safeResponse);
      });
    })
  );
});

// A `redirected` Response cannot be returned to a navigation/subframe request
// whose redirect mode isn't 'follow' (iframes/embeds use 'manual') — the browser
// throws "A ServiceWorker passed a redirected Response…" and the frame fails to
// load. This happens when the host serves clean-URL redirects (e.g.
// final.html -> /final) and the redirect-following response lands in the cache.
// Rebuild any such response without the redirect flag before returning it.
function safeResponse(res) {
  if (!res || !res.redirected) return res;
  // res.blob() yields the DECODED body, so we must NOT copy content-encoding /
  // content-length / content-range — keeping them makes the browser try to
  // re-decode already-decoded bytes (or wait for a wrong byte count), which
  // hangs the load behind a compressing CDN like Cloudflare. Rebuild clean.
  return res.blob().then((body) => {
    const headers = new Headers(res.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    headers.delete('content-range');
    return new Response(body, { status: res.status, statusText: res.statusText, headers });
  });
}

// Let the page trigger an immediate update (used after a new version installs).
self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});
