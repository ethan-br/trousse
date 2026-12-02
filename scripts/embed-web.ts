import { promises as fs } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const output = path.join(root, "packages/daemon/src/embedded-web.generated.ts");
const stub = 'export const EMBEDDED_WEB_ASSETS: Readonly<Record<string, { readonly contentType: string; readonly base64: string; readonly cacheControl: string }>> = {};\n';
if (Bun.argv.includes("--reset")) { await fs.writeFile(output, stub); process.exit(0); }
await fs.mkdir(path.join(root, "dist"), { recursive: true });
const dist = path.join(root, "packages/web/dist");
const assets: Record<string, { contentType: string; base64: string; cacheControl: string }> = {};
const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".json": "application/json", ".png": "image/png", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2" };
const walk = async (dir: string, prefix = ""): Promise<void> => {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, rel);
    else if (entry.isFile()) {
      const cacheControl = rel === "index.html" || rel === "sw.js" ? "no-cache" : rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache";
      assets[`/${rel}`] = { contentType: types[path.extname(rel)] ?? "application/octet-stream", base64: (await fs.readFile(full)).toString("base64"), cacheControl };
    }
  }
};
await walk(dist);
await fs.writeFile(output, `export const EMBEDDED_WEB_ASSETS: Readonly<Record<string, { readonly contentType: string; readonly base64: string; readonly cacheControl: string }>> = ${JSON.stringify(assets, null, 2)};\n`);
