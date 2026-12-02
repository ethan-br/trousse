import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { generateServiceWorker } from "./src/lib/service-worker";

function precacheServiceWorker(): Plugin {
  return {
    name: "trousse-precache-service-worker",
    apply: "build",
    async closeBundle() {
      const outDir = path.resolve("dist");
      const assetsDir = path.join(outDir, "assets");
      const files = await readdir(assetsDir).catch(() => []);
      const cacheName = `trousse-web-${Date.now().toString(36)}`;
      const source = generateServiceWorker(files, cacheName);
      await writeFile(path.join(outDir, "sw.js"), source);
      const emitted = await readFile(path.join(outDir, "sw.js"), "utf8");
      if (!emitted.includes("./assets/") || !emitted.includes('url.pathname.startsWith("/api/")')) throw new Error("Generated service worker is missing asset precaching or API bypass.");
    },
  };
}
export default defineConfig({ base: "./", plugins: [react(), tailwindcss(), precacheServiceWorker()], build: { outDir: "dist", emptyOutDir: true, sourcemap: false } });
