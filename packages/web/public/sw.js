/* Production builds replace the precache list and cache name. */
const CACHE_NAME = "trousse-web-dev";
const PRECACHE_URLS = ["./", "./index.html", "./manifest.webmanifest", "./icon.svg"];
self.addEventListener("install", event => event.waitUntil((async()=>{const cache=await caches.open(CACHE_NAME);await cache.addAll(PRECACHE_URLS);await self.skipWaiting();})()));
self.addEventListener("activate", event => event.waitUntil((async()=>{for(const key of await caches.keys())if(key.startsWith("trousse-web-")&&key!==CACHE_NAME)await caches.delete(key);await self.clients.claim();})()));
self.addEventListener("fetch", event => {
 const request=event.request,url=new URL(request.url);
 if(request.method!=="GET"||url.origin!==self.location.origin||url.pathname.startsWith("/api/")||url.pathname.includes("/api/"))return;
 if(request.mode==="navigate"||request.destination==="document"){
  event.respondWith((async()=>{const cache=await caches.open(CACHE_NAME);try{const response=await fetch(request);if(response.ok)await cache.put(request,response.clone());return response;}catch{const shell=await cache.match("./index.html")??await cache.match("./");if(!shell)return Response.error();for(const asset of PRECACHE_URLS.filter(item=>item.startsWith("./assets/")))if(!await cache.match(asset))return Response.error();return shell;}})());return;
 }
 if(/\/assets\//.test(url.pathname)||/\/(manifest\.webmanifest|icon\.svg)$/.test(url.pathname))event.respondWith((async()=>{const cache=await caches.open(CACHE_NAME),cached=await cache.match(request);const update=fetch(request).then(async response=>{if(response.ok)await cache.put(request,response.clone());return response;}).catch(()=>cached);if(cached){event.waitUntil(update.then(()=>undefined));return cached;}return await update??Response.error();})());
});
