/* HyperFrames Studio service worker: the page shell stays fresh, media is
   network-only so a finished run is never served from cache. */
const CACHE = "hyperframes-studio-v3";
const SHELL = [
  "./app.html",
  "./manifest.json",
  "./assets/icon.svg",
  "./assets/vendor/gsap.min.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  // Video is streamed, not cached: the player reloads out/video.mp4 after a run.
  if (request.destination === "video") return;

  const url = new URL(request.url);
  const isPage = request.mode === "navigate" || url.pathname.endsWith("/app.html");

  if (isPage) {
    // Network first, so a new deployment shows on the next load; cache is the offline copy.
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => caches.match(request).then((hit) => hit || caches.match("./app.html")))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((hit) => {
      if (hit) return hit;
      return fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => caches.match("./app.html"));
    })
  );
});
