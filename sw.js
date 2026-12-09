/* Service worker de Sideline.
 * - La page et les fichiers de données (projections, valeurs, salaires, saisons) : réseau d'abord, copie en cache s'il n'y a pas de connexion.
 * - Icônes et manifeste : cache d'abord.
 * - Firebase, polices Google et tout ce qui vient d'un autre site : ignorés (jamais mis en cache, pour ne pas fausser les connexions ni les données des ligues).
 * Pour forcer une mise à jour du cache après un changement important, augmente VERSION. */
const VERSION = "sl-v3";
const SHELL = ["./", "index.html", "manifest.webmanifest", "icon-192.png", "icon-512.png", "icon.svg"];
const DATA = /\/(projections|values|salaries|seasons)\.json$/;

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET" || u.origin !== location.origin) return;
  const networkFirst = r.mode === "navigate" || DATA.test(u.pathname);
  if (networkFirst) {
    e.respondWith(
      fetch(r).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(r.mode === "navigate" ? "index.html" : r, copy)); }
        return res;
      }).catch(() => caches.match(r.mode === "navigate" ? "index.html" : r).then((m) => m || Response.error()))
    );
    return;
  }
  e.respondWith(caches.match(r).then((m) => m || fetch(r).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(r, copy)); }
    return res;
  })));
});
