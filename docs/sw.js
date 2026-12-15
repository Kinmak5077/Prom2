const CACHE_NAME = "smart-trail-radar-v5";
const TILE_CACHE_NAME = "saikung-map-tiles-v1";

const APP_SHELL_ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./db.js",
  "./app.js",
  "./manifest.json",
  "./data/saikung_graph.json",
  "./data/saikung_pois.json",
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css",
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"
];

// Install event: pre-cache core app shell, graph data, and offline POIs
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS))
  );
  self.skipWaiting();
});

// Activate event: clean up outdated caches
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME && key !== TILE_CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

// Fetch event: Cache-First for map tiles & app shell, Network-First for live HKO weather
self.addEventListener("fetch", (event) => {
  const url = event.request.url;

  // 1. Live HKO Weather API: Network-First (fallback to IndexedDB handled in app.js)
  if (url.includes("data.weather.gov.hk")) {
    event.respondWith(
      fetch(event.request).catch(() =>
        new Response(JSON.stringify({ offline: true }), {
          headers: { "Content-Type": "application/json" }
        })
      )
    );
    return;
  }

  // 2. OpenStreetMap Tiles: Cache-First with dynamic storage for offline rendering
  if (url.includes("tile.openstreetmap.org")) {
    event.respondWith(
      caches.open(TILE_CACHE_NAME).then((cache) =>
        cache.match(event.request).then((cachedResponse) => {
          if (cachedResponse) return cachedResponse;
          return fetch(event.request)
            .then((networkResponse) => {
              if (networkResponse.ok) {
                cache.put(event.request, networkResponse.clone());
              }
              return networkResponse;
            })
            .catch(() => new Response("", { status: 404 }));
        })
      )
    );
    return;
  }

  // 3. App Shell & Static Assets: Cache-First
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      return cachedResponse || fetch(event.request);
    })
  );
});