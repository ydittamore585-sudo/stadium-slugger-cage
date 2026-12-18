// BookedUp PWA (formerly Fresh Cleaning; same scope so existing installs/data carry over) service worker — offline-first app shell.
// All data lives on-device in localStorage (see local-api.js); this cache
// only makes the app itself load without a network connection after the
// first visit.
//
// v1: the app is a single inlined index.html plus local-api.js, so there
// is nothing fingerprinted to go stale. Navigations are network-first so
// a new deploy reaches the user on the next visit; everything else is
// cache-first with network fallback. /api/ paths are never handled here:
// the app's API is served in-page by local-api.js and must not be cached.
const CACHE = "bookedup-v5";
const SCOPE = "/stadium-slugger-cage/fresh-cleaning";
const APP_SHELL = [
  `${SCOPE}/`,
  `${SCOPE}/index.html`,
  `${SCOPE}/local-api.js`,
  `${SCOPE}/manifest.json`,
  `${SCOPE}/icon-192.png`,
  `${SCOPE}/icon-512.png`,
  `${SCOPE}/apple-touch-icon.png`,
];
const SHELL_HTML = `${SCOPE}/index.html`;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      // cache:"reload" bypasses the HTTP cache so a new shell really is new.
      .then((cache) => cache.addAll(APP_SHELL.map((u) => new Request(u, { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return; // leave cross-origin to the network
  if (url.pathname.includes("/api/")) return; // in-page local API; never cache

  // Navigations: network-first so a deploy reaches the user on the next
  // visit; fall back to the cached shell when offline.
  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(new Request(event.request, { cache: "reload" }))
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(SHELL_HTML, copy));
          return res;
        })
        .catch(() => caches.match(SHELL_HTML)),
    );
    return;
  }

  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then(
      (hit) =>
        hit ||
        fetch(event.request)
          .then((res) => {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(event.request, copy));
            return res;
          })
          .catch(() => caches.match(SHELL_HTML)),
    ),
  );
});
