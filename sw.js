// SunCharge EV — minimal app-shell service worker.
// Caches the static shell (HTML/CSS/JS/images) so the dashboard still loads
// offline or on a flaky connection. Live weather data always goes to the
// network — this never serves stale forecasts, only a stale shell.
//
// Strategy: network-first. Always try the network so you see the newest
// deployed version right away; only fall back to the cache when offline.

const CACHE_NAME = 'suncharge-shell-v2';
const SHELL_FILES = [
  './',
  './index.html',
  './main.js',
  './style.css'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_FILES))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(
        names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Only manage same-origin requests (app shell + local images).
  // Weather/geocoding API calls and CDN scripts pass straight through to the network.
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request)) // offline: fall back to cache
  );
});

