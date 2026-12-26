// Same name as earlier releases on purpose: files a rider already has stay useful.
const CACHE_NAME = 'home-roads-shell-v3';
// Relative to the worker's own URL, so the same file works at / (Vercel)
// and at /home-roads/ (GitHub Pages).
const here = (u) => new URL(u, self.location.href).href;
const PAGE = here('./');
const ICONS = [here('./manifest.webmanifest'), here('./icon.svg')];
// Vite puts a content hash in every name under here, so a cached copy can never be out of date.
const ASSETS = here('./assets/');
// How long opening the app waits for the network when a complete copy is already on the device.
const PAGE_TIMEOUT_MS = 1000;

const openCache = () => caches.open(CACHE_NAME);
const find = (cache, url) => cache.match(url, { ignoreVary: true });

/** The hashed JS and CSS a page cannot start without. */
function pageAssets(html) {
  const urls = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => here(m[1]));
  return [...new Set(urls.filter((u) => u.startsWith(ASSETS)))];
}

/** The stored page, but only if everything it needs to start is stored too. */
async function storedPage() {
  const cache = await openCache();
  const page = await find(cache, PAGE);
  if (!page) return null;
  const assets = pageAssets(await page.clone().text());
  const found = await Promise.all(assets.map((u) => find(cache, u)));
  return assets.length > 0 && found.every(Boolean) ? page : null;
}

/** A complete, usable download of a hashed file; throws on a missing file or a dropped connection. */
async function download(url) {
  const res = await fetch(url);
  // Some hosts answer a missing file with the app's page.
  if (!res.ok || /text\/html/.test(res.headers.get('content-type') || '')) {
    throw new Error(`Could not load ${url} (${res.status}).`);
  }
  await res.clone().arrayBuffer();
  return res;
}

/**
 * Stores a page and what it needs to start. The page goes in last, so the stored page always works.
 * Rejects if a file could not be downloaded, but not if the device has no room to keep it.
 */
async function storePage(res) {
  const copy = res.clone();
  const html = await copy.clone().text();
  const assets = pageAssets(html);
  if (!res.ok || res.redirected || res.type !== 'basic' || assets.length === 0) return;
  const cache = await openCache();
  const missing = [];
  await Promise.all(
    assets.map(async (u) => {
      if (!(await find(cache, u))) missing.push([u, await download(u)]);
    })
  );
  try {
    await Promise.all(missing.map(([u, file]) => cache.put(u, file)));
    const before = await find(cache, PAGE);
    const oldHtml = before ? await before.text() : '';
    if (oldHtml === html) return;
    await cache.put(PAGE, copy);
    await removeUnused(cache, [html, oldHtml]);
  } catch (err) {
    console.warn('Home Roads could not be stored for offline use', err);
  }
}

/**
 * Drops files that neither of these pages mentions, directly or in its scripts. Callers pass the
 * new page and the one before it, because a tab still running the old one may load more of its files.
 */
async function removeUnused(cache, pages) {
  const texts = [...pages];
  for (const u of new Set(pages.flatMap(pageAssets))) {
    const file = u.endsWith('.js') && (await find(cache, u));
    if (file) texts.push(await file.text());
  }
  const keep = (u) =>
    u === PAGE ||
    ICONS.includes(u) ||
    (u.startsWith(ASSETS) && texts.some((t) => t.includes(u.slice(ASSETS.length))));
  const stale = (await cache.keys()).filter((req) => !keep(req.url));
  await Promise.all(stale.map((req) => cache.delete(req, { ignoreVary: true })));
}

async function install() {
  const cache = await openCache();
  // A failure here is made good by the next visit, so it must not block the worker.
  await Promise.allSettled([
    // The page that registered us has just loaded these files, so they come from the browser's own cache.
    fetch(PAGE, { cache: 'no-cache' }).then(storePage),
    cache.addAll(ICONS),
  ]);
}

self.addEventListener('install', (event) => {
  event.waitUntil(install().catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        // Other apps can share this origin on GitHub Pages.
        Promise.all(
          keys.filter((k) => k.startsWith('home-roads-') && k !== CACHE_NAME).map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

/**
 * Network first, so a new deploy shows on the next visit, but only once all of it has arrived: on a slow,
 * hanging or dropped connection the stored version opens and the new one, if it gets here, is next time's.
 */
function openPage(event) {
  const network = fetch(event.request);
  const fresh = network.then(async (res) => {
    await storePage(res);
    return res;
  });
  event.waitUntil(fresh.catch(() => {}));
  const slow = new Promise((resolve) => setTimeout(resolve, PAGE_TIMEOUT_MS));
  return storedPage()
    .catch(() => null)
    .then((stored) => {
      if (!stored) return network;
      return Promise.race([fresh, slow.then(() => stored)]).catch(() => stored);
    });
}

async function openAsset(event) {
  const stored = await openCache().then((cache) => find(cache, event.request.url)).catch(() => null);
  return stored || fetchAndStore(event);
}

function fetchAndStore(event) {
  return fetch(event.request).then((res) => {
    if (res.ok && res.type === 'basic') {
      const copy = res.clone();
      event.waitUntil(openCache().then((cache) => cache.put(event.request, copy)).catch(() => {}));
    }
    return res;
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Only cache same-origin app shell assets; leave external OSM/Terrarium APIs to IndexedDB world bakes
  if (url.origin !== self.location.origin) return;
  // OAuth session/status must never be served from the shell cache.
  if (url.pathname.includes('/api/')) return;

  const address = url.origin + url.pathname;
  if (req.mode === 'navigate') {
    if (address === PAGE || address === `${PAGE}index.html`) event.respondWith(openPage(event));
    return;
  }

  if (address.startsWith(ASSETS)) {
    event.respondWith(openAsset(event));
    return;
  }

  // Icon and manifest: cache first, refresh in the background.
  const network = fetchAndStore(event);
  event.waitUntil(network.catch(() => {}));
  event.respondWith(
    openCache()
      .then((cache) => find(cache, req.url))
      .catch(() => null)
      .then((stored) => stored || network)
  );
});
