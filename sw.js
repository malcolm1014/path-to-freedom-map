/* Path to Freedom — service worker
   Goal: the map still opens and shows the last-known data/area on a weak
   or dropped connection, and repeat visits (install/"Add to Home Screen")
   load fast without re-downloading the whole app every time.

   Strategy is deliberately different per resource type:
   - Same-origin app shell (index.html/data.js/boundary.js/FL_COUNTY_GEO.js):
     network-first, falling back to cache. data.js grows county-by-county,
     so a fresh copy is preferred whenever the network is up; the cached
     copy is only a fallback for offline/dead-signal moments.
   - Pinned-version CDN libraries (Leaflet, markercluster, Google Fonts):
     cache-first. Safe because these URLs are version-locked and never
     change under us, so there's nothing to go stale.
   - Esri basemap tiles: cache-first with a capped, self-trimming cache, so an
     area someone has already viewed keeps rendering offline without the
     tile cache growing forever on a low-storage phone.
   - Everything else (Nominatim reverse-geocode, the CareerOneStop jobs
     API) is intentionally left alone — that data is meant to be live. */

const CACHE_VERSION = 'ptf-v17';
const APP_SHELL_CACHE = `${CACHE_VERSION}-shell`;
const CDN_CACHE = `${CACHE_VERSION}-cdn`;
const TILE_CACHE = `${CACHE_VERSION}-tiles`;
const TILE_CACHE_MAX = 300;

const APP_SHELL = [
  './',
  './index.html',
  './data.js',
  './boundary.js',
  './FL_COUNTY_GEO.js',
  './bus-data.js?v=20261227d',
  './bus-next.js?v=20261227d',
  './bus-adapt.js?v=20261227d',
  './manifest.json',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(APP_SHELL_CACHE)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  const keep = new Set([APP_SHELL_CACHE, CDN_CACHE, TILE_CACHE]);
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('ptf-') && !keep.has(k)).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// A bus buzz sent by push-server/ (arrives even with the map closed).
self.addEventListener('push', event => {
  let m = {};
  try { m = event.data.json(); } catch (e) { /* show a plain notice */ }
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(all => {
    // With the map on screen, the page does its own buzzing.
    const quiet = all.some(c => c.visibilityState === 'visible');
    return self.registration.showNotification(m.title || 'Bus coming', {
      body: m.body || '', tag: 'ptf-bus-coming', icon: 'icon-192.png',
      ...(quiet ? { silent: true } : { renotify: true, vibrate: [300, 150, 300] })
    });
  }));
});

// Tapping a bus alert brings the map back to the front.
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then(all => {
        const open = all.find(c => c.url.startsWith(self.registration.scope));
        return open ? open.focus() : self.clients.openWindow('./');
      })
  );
});

function trimCache(cacheName, maxItems) {
  caches.open(cacheName).then(cache => {
    cache.keys().then(keys => {
      if (keys.length > maxItems) {
        cache.delete(keys[0]).then(() => trimCache(cacheName, maxItems));
      }
    });
  });
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.hostname.endsWith('server.arcgisonline.com')) {
    event.respondWith(
      caches.open(TILE_CACHE).then(cache =>
        cache.match(req).then(cached => fetch(req).then(res => {
          if (res.ok) { cache.put(req, res.clone()); trimCache(TILE_CACHE, TILE_CACHE_MAX); }
          return res;
        }).catch(() => cached))
      )
    );
    return;
  }

  if (url.hostname === 'cdnjs.cloudflare.com' || url.hostname.endsWith('fonts.googleapis.com') || url.hostname.endsWith('fonts.gstatic.com')) {
    event.respondWith(
      caches.open(CDN_CACHE).then(cache =>
        cache.match(req).then(cached => cached || fetch(req).then(res => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        }))
      )
    );
    return;
  }

  if (url.origin === self.location.origin) {
    event.respondWith(
      // cache: 'no-store' matters here — a plain fetch(req) can still be
      // silently satisfied by the *browser's own HTTP cache* (a layer
      // below the Cache API this service worker manages), which quietly
      // defeats "network-first": data.js could keep serving the same
      // stale disk-cached bytes indefinitely even though this code looks
      // like it always prefers the network. This forces a real round trip.
      fetch(req, { cache: 'no-store' }).then(res => {
        if (res.ok) caches.open(APP_SHELL_CACHE).then(cache => cache.put(req, res.clone()));
        return res;
      }).catch(() => caches.match(req))
    );
  }
});
