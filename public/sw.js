const CACHE_NAME = 'home-roads-shell-v3';
// Relative to the worker's own URL, so the same file works at / (Vercel)
// and at /home-roads/ (GitHub Pages).
const SHELL_URLS = ['./', './index.html', './manifest.webmanifest', './icon.svg'].map(
  (u) => new URL(u, self.location.href).href
);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_URLS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

function cachePut(event, req, res) {
  if (res.ok && res.type === 'basic') {
    const copy = res.clone();
    event.waitUntil(
      caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {})
    );
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Only cache same-origin app shell assets; leave external OSM/Terrarium APIs to IndexedDB world bakes
  if (url.origin !== self.location.origin) return;
  // OAuth session/status must never be served from the shell cache.
  if (url.pathname.includes('/api/')) return;

  // Pages: network first, so a new deploy's index.html (and its new hashed
  // bundles) loads on the next visit instead of the visit after. Cache when offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => cachePut(event, req, res))
        .catch(() =>
          caches.match(req).then((cached) => cached || caches.match(SHELL_URLS[1]))
        )
    );
    return;
  }

  // Hashed assets: cache first, refresh in the background.
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then((res) => cachePut(event, req, res))
        .catch(() => cached);
      return cached || network;
    })
  );
});
