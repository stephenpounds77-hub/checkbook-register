// Checkbook Register service worker.
// Caches the app shell so the home-screen icon opens instantly; all data
// always comes live from Supabase (API requests are never cached).
const CACHE = "checkbook-shell-v16";
const SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./config.js",
  "./icon-192.png",
  "./icon-512.png",
  "./apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) =>
        Promise.all(
          SHELL.map((url) =>
            cache.add(url).catch(() => {
              /* one missing file must not sink the whole install */
            })
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Same-origin GETs: NETWORK first, cache as fallback. The register is
  // useless offline anyway (entries come live from Supabase), and cache-first
  // made every update take several open/close cycles to appear on Stephen's
  // phone (seven, Dec 29, 2026). Network-first lands updates on the first
  // open; the cache only covers a network failure.
  if (event.request.method === "GET" && url.origin === self.location.origin) {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
          return res;
        })
        .catch(() => caches.match(event.request))
    );
  }
  // Everything else (Supabase API, the Supabase CDN script): straight to
  // the network, never cached — data is always live.
});
