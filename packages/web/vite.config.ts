import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";

function precacheServiceWorker(): Plugin {
  return {
    name: "trousse-precache-service-worker",
    apply: "build",
    async closeBundle() {
      const outDir = path.resolve("dist");
      const assetsDir = path.join(outDir, "assets");
      const files = await readdir(assetsDir).catch(() => []);
      const urls = ["./", "./index.html", "./manifest.webmanifest", "./icon.svg", ...files.map(file => `./assets/${file}`).sort()];
      const cacheName = `trousse-web-${Date.now().toString(36)}`;
      const source = `const CACHE_NAME = ${JSON.stringify(cacheName)};\nconst PRECACHE_URLS = ${JSON.stringify(urls)};\n` +
        `self.addEventListener("install",event=>event.waitUntil((async()=>{const cache=await caches.open(CACHE_NAME);await cache.addAll(PRECACHE_URLS);await self.skipWaiting();})()));\n`+
        `self.addEventListener("activate",event=>event.waitUntil((async()=>{for(const key of await caches.keys())if(key.startsWith("trousse-web-")&&key!==CACHE_NAME)await caches.delete(key);await self.clients.claim();})()));\n`+
        `self.addEventListener("fetch",event=>{const request=event.request,url=new URL(request.url);if(request.method!=="GET"||url.origin!==self.location.origin||url.pathname.startsWith("/api/")||url.pathname.includes("/api/"))return;if(request.mode==="navigate"||request.destination==="document"){event.respondWith((async()=>{const cache=await caches.open(CACHE_NAME);try{const response=await fetch(request);if(response.ok)await cache.put(request,response.clone());return response;}catch{const shell=await cache.match("./index.html")??await cache.match("./");if(!shell)return Response.error();for(const asset of PRECACHE_URLS.filter(item=>item.startsWith("./assets/")))if(!await cache.match(asset))return Response.error();return shell;}})());return;}if(/\\/assets\\//.test(url.pathname)||/\\/(manifest\\.webmanifest|icon\\.svg)$/.test(url.pathname))event.respondWith((async()=>{const cache=await caches.open(CACHE_NAME),cached=await cache.match(request);const update=fetch(request).then(async response=>{if(response.ok)await cache.put(request,response.clone());return response;}).catch(()=>cached);if(cached){event.waitUntil(update.then(()=>undefined));return cached;}return await update??Response.error();})());});\n`;
      await writeFile(path.join(outDir, "sw.js"), source);
    },
  };
}
export default defineConfig({ base: "./", plugins: [react(), tailwindcss(), precacheServiceWorker()], build: { outDir: "dist", emptyOutDir: true, sourcemap: false } });
