import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { containRoot, isPortableRelativePath } from "@trousse/core";
import { EMBEDDED_WEB_ASSETS } from "./embedded-web.generated";

const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");
export const serveEmbeddedAsset = async (pathname: string, options: { staticDir?: string; webAssets?: typeof EMBEDDED_WEB_ASSETS } = {}): Promise<Response | undefined> => {
  const assetPath = pathname === "/" ? "/index.html" : pathname;
  const assets = options.webAssets ?? EMBEDDED_WEB_ASSETS;
  const asset = assets[assetPath];
  if (asset) return new Response(Buffer.from(asset.base64, "base64"), { headers: { "content-type": asset.contentType, "cache-control": asset.cacheControl } });
  if (Object.keys(assets).length > 0) return undefined;
  const relative = assetPath.replace(/^\//, "");
  if (!isPortableRelativePath(relative)) return undefined;
  try {
    const guard = await containRoot(options.staticDir ?? distDir);
    const target = path.join(guard.root, ...relative.split("/"));
    await guard.assertContained(target);
    if (!(await fs.lstat(target)).isFile()) return undefined;
    const bytes = await fs.readFile(target);
    const ext = path.extname(relative);
    const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".json": "application/json", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2" };
    const immutable = relative.startsWith("assets/") && !["index.html", "sw.js"].includes(relative);
    return new Response(bytes, { headers: { "content-type": types[ext] ?? "application/octet-stream", "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache" } });
  } catch { return undefined; }
};
