const VERSION = "trousse-web-v1";
const SHELL = `${VERSION}-shell`;
const ASSETS = `${VERSION}-assets`;
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith("trousse-web-") && key !== SHELL && key !== ASSETS) await caches.delete(key);
  await self.clients.claim();
})()));
self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.includes("/api/")) return;
  if (request.mode === "navigate" || request.destination === "document") {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL);
      try {
        const response = await fetch(request);
        if (response.ok) await cache.put(request, response.clone());
        return response;
      } catch {
        return (await cache.match(request)) || (await cache.match("./index.html")) || Response.error();
      }
    })());
    return;
  }
  if (/\/assets\//.test(url.pathname) || /\/(manifest\.webmanifest|icon\.svg)$/.test(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(ASSETS);
      const cached = await cache.match(request);
      const update = fetch(request).then(async response => { if (response.ok) await cache.put(request, response.clone()); return response; }).catch(() => cached);
      event.waitUntil(update.then(() => undefined));
      return cached || await update || Response.error();
    })());
  }
});
