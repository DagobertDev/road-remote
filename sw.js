// Keeps the page itself available when signal is poor. Spotify calls are never cached.
const CACHE = 'road-remote-v5';
const FILES = ['./', 'style.css', 'app.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('road-remote-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return;
  event.respondWith((async () => {
    const cached = await caches.match(request, { ignoreSearch: true });
    try {
      const fresh = await fetch(request, { cache: 'no-cache', ...(cached && { signal: AbortSignal.timeout(3000) }) });
      // Never store the sign-in return address, which has a one-time code in it
      if (fresh.ok && !new URL(request.url).search) (await caches.open(CACHE)).put(request, fresh.clone());
      return fresh;
    } catch (err) {
      if (cached) return cached;
      throw err;
    }
  })());
});
