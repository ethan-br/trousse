import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Server } from "node:http";
import { Context, Effect, Layer } from "effect";
import { VaultLockedError } from "@trousse/core";
import type { OAuthTokenRecord } from "./vault";
import type { VaultApi } from "./vault";

export interface OAuthFallbackResult { readonly status: "native-fallback"; readonly reason: string; readonly httpStatus?: number; readonly recommendedMode: "native"; readonly hints: readonly string[] }
export interface RefreshLease { acquire(mcpId: string): Promise<string | undefined>; release(mcpId: string, leaseToken: string): Promise<void> }
export interface OAuthDiscovery { readonly protectedResource: Record<string, unknown>; readonly authorizationServer: Record<string, unknown>; readonly issuer: string; readonly resourceMetadataUrl: string }
export type OAuthFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const json = async (url: string, init?: RequestInit) => { const r = await fetch(url, init); let body: any = {}; try { body = await r.json(); } catch { /* invalid response */ } return { response: r, body }; };
export const discoverOAuth = async (resourceUrl: string): Promise<OAuthDiscovery> => {
  const target = new URL(resourceUrl); const prmUrl = `${target.origin}/.well-known/oauth-protected-resource${target.pathname === "/" ? "" : target.pathname}`;
  const { response, body } = await json(prmUrl); if (!response.ok) throw new Error("Protected resource metadata unavailable");
  const issuer = Array.isArray(body.authorization_servers) ? body.authorization_servers[0] : undefined; if (typeof issuer !== "string") throw new Error("Authorization server metadata unavailable");
  const asUrl = `${issuer.replace(/\/$/, "")}/.well-known/oauth-authorization-server`;
  const as = await json(asUrl); if (!as.response.ok) throw new Error("Authorization server metadata unavailable");
  return { protectedResource: body, authorizationServer: as.body, issuer, resourceMetadataUrl: prmUrl };
};
export const registerOAuthClient = async (metadata: Record<string, unknown>, redirectUri: string): Promise<Record<string, unknown> | OAuthFallbackResult> => {
  const endpoint = metadata.registration_endpoint;
  if (typeof endpoint !== "string") return { status: "native-fallback", reason: "registration-endpoint-unavailable", recommendedMode: "native", hints: ["Configure this MCP with a native OAuth client"] };
  const result = await json(endpoint, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], client_name: "Trousse", application_type: "web" }) });
  if (result.response.ok) return result.body;
  const status = result.response.status; const bodyErr = String(result.body?.error ?? "");
  if ([401, 403].includes(status) || bodyErr === "invalid_client_metadata" || /allow.?list/i.test(String(result.body?.error_description ?? ""))) return { status: "native-fallback", reason: bodyErr || "client-registration-forbidden", httpStatus: status, recommendedMode: "native", hints: ["Register a client with the provider and configure it manually"] };
  throw new Error("OAuth client registration failed");
};
const waitForCallback = (port: number, expected: string, timeoutMs: number): Promise<{ code: string }> => new Promise((resolve, reject) => {
  const server: Server = new Server((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`); const state = url.searchParams.get("state") ?? ""; const code = url.searchParams.get("code");
    const a = Buffer.from(state); const b = Buffer.from(expected); const valid = a.length === b.length && timingSafeEqual(a, b);
    res.writeHead(valid && code ? 200 : 400, { "content-type": "text/plain" }).end(valid && code ? "Authorization complete. You can close this window." : "Authorization failed.");
    if (valid && code) { server.close(); resolve({ code }); } else { server.close(); reject(new Error("OAuth callback state validation failed")); }
  });
  const timer = setTimeout(() => { server.close(); reject(new Error("OAuth callback timed out")); }, timeoutMs); timer.unref();
  server.on("error", () => { clearTimeout(timer); reject(new Error("OAuth callback listener failed")); }); server.listen(port, "127.0.0.1");
});
export interface OAuthFlowOptions { readonly fetcher?: OAuthFetcher; readonly callbackTimeoutMs?: number; readonly openAuthorizationUrl?: (url: string) => Promise<void>; readonly clientMetadataUrl?: string }
export const authorizeOAuth = async (mcpId: string, resourceUrl: string, vault: VaultApi, options: OAuthFlowOptions = {}): Promise<OAuthTokenRecord | OAuthFallbackResult> => {
  const fetcher = options.fetcher ?? fetch; const discovery = await discoverOAuth(resourceUrl); const metadata = discovery.authorizationServer;
  const server = new Server(); await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address(); if (!address || typeof address === "string") throw new Error("OAuth callback listener failed"); const redirectUri = `http://127.0.0.1:${address.port}/callback`;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    const useCimd = typeof options.clientMetadataUrl === "string" && metadata.client_id_metadata_document_supported === true;
    const client = useCimd
      ? { client_id: options.clientMetadataUrl }
      : typeof metadata.registration_endpoint === "string"
        ? await registerOAuthClient(metadata, redirectUri)
        : (typeof metadata.client_id === "string" ? { client_id: metadata.client_id } : { status: "native-fallback", reason: "client-registration-unavailable", recommendedMode: "native", hints: ["Configure a native OAuth client"] } as OAuthFallbackResult);
    if ("status" in client && client.status === "native-fallback") return client as OAuthFallbackResult;
    const clientInfo = client as Record<string, unknown>;
    const clientId = String(clientInfo.client_id ?? metadata.client_id ?? ""); if (!clientId) return { status: "native-fallback", reason: "client-id-unavailable", recommendedMode: "native", hints: ["Configure a native OAuth client"] };
    const state = randomBytes(24).toString("base64url"); const verifier = randomBytes(32).toString("base64url"); const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorizationEndpoint = String(metadata.authorization_endpoint); const auth = new URL(authorizationEndpoint); auth.searchParams.set("response_type", "code"); auth.searchParams.set("client_id", clientId); auth.searchParams.set("redirect_uri", redirectUri); auth.searchParams.set("state", state); auth.searchParams.set("code_challenge", challenge); auth.searchParams.set("code_challenge_method", "S256"); auth.searchParams.set("resource", resourceUrl);
    const callbackPromise = waitForCallback(address.port, state, options.callbackTimeoutMs ?? 180_000);
    if (options.openAuthorizationUrl) await options.openAuthorizationUrl(auth.toString());
    const callback = await callbackPromise; const tokenEndpoint = String(metadata.token_endpoint);
    const tokenResponse = await fetcher(tokenEndpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams({ grant_type: "authorization_code", code: callback.code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier }) });
    if (!tokenResponse.ok) throw new Error("OAuth token exchange failed"); const token = await tokenResponse.json() as Record<string, unknown>;
    const record: OAuthTokenRecord = { accessToken: String(token.access_token), ...(typeof token.refresh_token === "string" ? { refreshToken: token.refresh_token } : {}), tokenType: String(token.token_type ?? "Bearer"), ...(typeof token.expires_in === "number" ? { expiresAt: new Date(Date.now() + token.expires_in * 1000).toISOString() } : {}), ...(typeof token.scope === "string" ? { scope: token.scope } : {}), clientId, tokenEndpoint, authorizationEndpoint, registrationMode: useCimd ? "cimd" : typeof metadata.registration_endpoint === "string" ? "dcr" : "manual", updatedAt: new Date().toISOString() };
    await Effect.runPromise(vault.setOAuthToken(mcpId, record)); return record;
  } finally { server.close(); }
};
export interface RefreshOptions { readonly fetcher?: OAuthFetcher; readonly lease?: RefreshLease; readonly force?: boolean }
export const ensureFreshToken = async (mcpId: string, vault: VaultApi, options: RefreshOptions = {}): Promise<OAuthTokenRecord> => {
  let token = await Effect.runPromise(vault.getOAuthToken(mcpId)); if (!token) throw new VaultLockedError({ message: "OAuth token unavailable" });
  if (!options.force && (!token.expiresAt || Date.parse(token.expiresAt) > Date.now() + 30_000)) return token;
  if (!token.refreshToken) throw new VaultLockedError({ message: "OAuth refresh is required" });
  const leaseToken = await options.lease?.acquire(mcpId);
  try {
    const latest = await Effect.runPromise(vault.getOAuthToken(mcpId)); if (!options.force && latest && latest.expiresAt && Date.parse(latest.expiresAt) > Date.now() + 30_000) return latest;
    const response = await (options.fetcher ?? fetch)(token.tokenEndpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token.refreshToken, client_id: token.clientId ?? "", ...(token.clientSecret ? { client_secret: token.clientSecret } : {}) }) });
    if (!response.ok) throw new Error("OAuth token refresh failed"); const body = await response.json() as Record<string, unknown>;
    token = { ...token, accessToken: String(body.access_token), ...(typeof body.refresh_token === "string" ? { refreshToken: body.refresh_token } : {}), ...(typeof body.expires_in === "number" ? { expiresAt: new Date(Date.now() + body.expires_in * 1000).toISOString() } : {}), updatedAt: new Date().toISOString() };
    await Effect.runPromise(vault.setOAuthToken(mcpId, token)); return token;
  } finally { if (leaseToken !== undefined) await options.lease?.release(mcpId, leaseToken); }
};
export interface OAuthServiceApi { readonly ensureFreshToken: typeof ensureFreshToken }
export class OAuthService extends Context.Tag("@trousse/proxy/OAuthService")<OAuthService, OAuthServiceApi>() {}
export const OAuthLive = (vault: VaultApi, options: RefreshOptions = {}) => Layer.succeed(OAuthService, { ensureFreshToken: (id) => ensureFreshToken(id, vault, options) });
