import { timingSafeEqual, randomBytes } from "node:crypto";
import type { McpConfig } from "@trousse/core";
import { Effect } from "effect";
import type { VaultApi } from "./vault";
import { ensureFreshToken, type RefreshLease } from "./oauth";

export interface HttpProxyOptions { readonly mcps: Readonly<Record<string, McpConfig>>; readonly vault: VaultApi; readonly loopbackToken?: string; readonly proxyPort?: number; readonly refreshLease?: RefreshLease; readonly fetcher?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>; readonly extraRoutes?: (request: Request) => Promise<Response | undefined> }
const authorized = (req: Request, expected: string): boolean => {
  const supplied = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? req.headers.get("x-trousse-proxy-token") ?? "";
  const a = Buffer.from(supplied); const b = Buffer.from(expected); return a.length === b.length && timingSafeEqual(a, b);
};
const secretHeaders = async (mcp: McpConfig, vault: VaultApi): Promise<Record<string, string>> => {
  const headers: Record<string, string> = Object.create(null) as Record<string, string>;
  Object.assign(headers, mcp.headers ?? {});
  for (const [header, ref] of Object.entries(mcp.header_refs ?? {})) { const value = await Effect.runPromise(vault.getSecret(ref)); if (value) headers[header] = value; }
  if (mcp.bearer_env) { const value = await Effect.runPromise(vault.getSecret(mcp.bearer_env)) ?? process.env[mcp.bearer_env]; if (!value) throw new Error("credential missing"); headers.authorization = `Bearer ${value}`; }
  return headers;
};
export const startHttpProxy = (options: HttpProxyOptions): ReturnType<typeof Bun.serve> => {
  const loopbackToken = options.loopbackToken ?? randomBytes(32).toString("base64url"); const fetcher = options.fetcher ?? fetch;
  return Bun.serve({ hostname: "127.0.0.1", port: options.proxyPort ?? 0, async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/health" && req.method === "GET") return Response.json({ status: "ok", mcps: Object.keys(options.mcps) });
    const extension = await options.extraRoutes?.(req); if (extension) return extension;
    const match = /^\/mcp\/([^/]+)$/.exec(url.pathname); if (!match) return new Response("Not found", { status: 404 });
    if (url.hostname !== "127.0.0.1" || req.headers.has("origin")) return new Response("Forbidden", { status: 403 });
    if (!authorized(req, loopbackToken)) return new Response("Unauthorized", { status: 401 });
    const id = decodeURIComponent(match[1]!); const mcp = options.mcps[id]; if (!mcp?.url) return new Response("MCP not found", { status: 404 });
    try {
      const headers = await secretHeaders(mcp, options.vault);
      for (const header of ["accept", "mcp-session-id", "last-event-id", "content-type"]) { const value = req.headers.get(header); if (value) headers[header] = value; }
      let oauth = mcp.oauth ? await Effect.runPromise(options.vault.getOAuthToken(id)) : undefined;
      if (oauth) { if (oauth.expiresAt && Date.parse(oauth.expiresAt) <= Date.now() + 30_000) oauth = await ensureFreshToken(id, options.vault, { lease: options.refreshLease }); headers.authorization = `${oauth.tokenType} ${oauth.accessToken}`; }
      const send = (h: Record<string, string>) => fetcher(mcp.url!, { method: req.method, headers: h, body: ["GET", "HEAD"].includes(req.method) ? undefined : req.body, redirect: "manual" });
      let upstream = await send(headers);
      if (upstream.status === 401 && oauth) { oauth = await ensureFreshToken(id, options.vault, { lease: options.refreshLease, force: true }); headers.authorization = `${oauth.tokenType} ${oauth.accessToken}`; upstream = await send(headers); }
      const out = new Headers(); for (const [key, value] of upstream.headers) if (!/^(connection|transfer-encoding|keep-alive|proxy-authenticate|proxy-authorization|te|trailer|upgrade)$/i.test(key)) out.set(key, value);
      return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
    } catch { return new Response("MCP proxy request failed", { status: 502 }); }
  } });
};
