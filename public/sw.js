const CACHE_NAME = 'qnl-v59';
const PRECACHE_URLS = [
  '/',
  '/spot',
  '/storms',
  '/css/style.css?v=33',
  '/css/home.css?v=3',
  '/js/home.js?v=5',
  '/js/home-view.js?v=1',
  '/js/storm-page.js?v=3',
  '/js/storm-state.js?v=1',
  '/js/storm-view.js?v=1',
  '/css/storm-page.css?v=3',
  '/js/spot-page.js?v=3',
  '/css/spot-page.css?v=2',
  '/js/i18n.js?v=39',
  '/js/i18n-data.js?v=39',
  '/js/sunset.js?v=2',
  '/js/vessel-card.js?v=11',
  '/js/vessel-icons.js?v=2',
  '/js/trends-view.js?v=2',
  '/img/qnl-logo.png',
  '/favicon.svg?v=2',
];

// Install — precache core assets
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(PRECACHE_URLS);
    })
  );
  self.skipWaiting();
});

// Activate — clean old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) => {
      return Promise.all(
        names.filter((name) => name !== CACHE_NAME).map((name) => caches.delete(name))
      );
    })
  );
  self.clients.claim();
});

// Fetch — network first for API/HTML, cache first for static assets
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Skip non-GET requests and WebSocket
  if (event.request.method !== 'GET') return;
  if (url.protocol === 'ws:' || url.protocol === 'wss:') return;

  // API calls — network only (live data, don't cache)
  if (url.pathname.startsWith('/api/')) return;

  // External resources (fonts, map tiles, CDN) — network first, cache fallback
  if (url.origin !== location.origin) {
    event.respondWith(
      fetch(event.request).then((response) => {
        const clone = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        return response;
      }).catch(() => caches.match(event.request))
    );
    return;
  }

  // HTML pages — network first (always get fresh content)
  if (event.request.headers.get('accept')?.includes('text/html')) {
    event.respondWith(
      fetch(event.request).then((response) => {
        const clone = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        return response;
      }).catch(() => caches.match(event.request))
    );
    return;
  }

  // Static assets — cache first, network fallback
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        const clone = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        return response;
      });
    })
  );
});
