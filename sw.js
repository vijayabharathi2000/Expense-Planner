// Offline support: the app shell is cached on install; everything else is served from cache
// first and refreshed in the background. Bump VERSION when you change the files below.
const VERSION = 'v3';
const CACHE = 'expense-planner-' + VERSION;
const SHELL = [
  './', 'index.html', 'sync.js', 'supabase-config.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET') return;
  // only the app's own files and the pinned Supabase library; database/auth API calls go straight to the network
  const ownFile = url.origin === location.origin;
  const sdk = url.origin === 'https://cdn.jsdelivr.net' && url.pathname.startsWith('/npm/');
  if (!ownFile && !sdk) return;

  e.respondWith(
    caches.open(CACHE).then(async cache => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const fresh = fetch(req).then(res => {
        if (res.ok) cache.put(req, res.clone());
        return res;
      }).catch(() => null);
      if (cached) { e.waitUntil(fresh); return cached; } // update in the background
      return (await fresh) || (req.mode === 'navigate' ? cache.match('index.html') : Response.error());
    })
  );
});
