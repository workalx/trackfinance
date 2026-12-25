// Network-first: online visitors always get the latest deploy; the cache is only an offline fallback.
// Because fresh responses refresh the cache, CACHE_NAME no longer needs bumping on each deploy.
const CACHE_NAME = 'trackfinance-v2';
// Caches written by the old cache-first worker, which kept serving stale pages after a deploy.
const LEGACY_CACHE_PREFIX = 'expense-tracker-';
const ASSETS = [
  './',
  './index.html',
  './styles.css?v=37',
  './themes.css?v=6',
  './app.js?v=46',
  './firebase-config.js?v=2',
  './i18n.js?v=4',
  './landing-motion.js?v=7',
  './landing-hero.js?v=1',
  './landing.css?v=8',
  './dialog.js',
  './bank.js?v=2',
  './family.js',
  './merchant.js',
  './manifest.json?v=2',
  './privacy.html',
  './terms.html',
  './legal.css?v=1',
  './legal.js?v=1',
  './icons/icon-192.png?v=2',
  './icons/icon-512.png?v=2',
  './icons/icon-maskable-192.png?v=2',
  './icons/icon-maskable-512.png?v=2',
  './icons/apple-touch-icon.png?v=2',
  './icons/favicon.svg?v=2',
  './icons/favicon-32.png?v=2',
  './icons/favicon-16.png?v=2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' }))))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const stale = (await caches.keys()).filter((k) => k !== CACHE_NAME);
    await Promise.all(stale.map((k) => caches.delete(k)));
    await self.clients.claim();
    // Pages opened under the old worker were served from its stale cache: reload them once
    // so returning visitors see the new version on their first visit.
    if (stale.some((k) => k.startsWith(LEGACY_CACHE_PREFIX))) {
      const windows = await self.clients.matchAll({ type: 'window' });
      windows.forEach((client) => client.navigate(client.url));
    }
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  // Firebase, Google Fonts and other cross-origin or non-GET requests go straight to the network.
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

  event.respondWith((async () => {
    try {
      // no-cache revalidates with the server, so a fresh deploy isn't hidden behind the HTTP cache.
      const response = await fetch(new Request(request, { cache: 'no-cache' }));
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
      }
      return response;
    } catch (err) {
      const cached = await caches.match(request);
      if (cached) return cached;
      if (request.mode === 'navigate') return caches.match('./index.html');
      throw err;
    }
  })());
});
