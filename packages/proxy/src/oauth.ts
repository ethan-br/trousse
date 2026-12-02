import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Server } from "node:http";
import { Context, Effect, Layer } from "effect";
import { AuthRequiredError, VaultLockedError, type McpConfig } from "@trousse/core";
import type { OAuthTokenRecord } from "./vault";
import type { VaultApi } from "./vault";

export interface OAuthFallbackResult { readonly status: "native-fallback"; readonly reason: string; readonly httpStatus?: number; readonly recommendedMode: "native"; readonly hints: readonly string[] }
export interface OAuthRefreshLeaseContext { readonly signal?: AbortSignal; readonly beforeRefresh?: () => Promise<void>; readonly afterCommit?: (envelopeJson?: string, committed?: { readonly expected: OAuthTokenRecord; readonly token: OAuthTokenRecord }) => Promise<OAuthTokenRecord | void> }
export interface RefreshLease { acquire(mcpId: string): Promise<string | undefined>; release(mcpId: string, leaseToken: string): Promise<void>; withLease?: <A>(mcpId: string, fn: (ctx: OAuthRefreshLeaseContext) => Promise<A>) => Promise<A> }
export interface OAuthDiscovery { readonly protectedResource: Record<string, unknown>; readonly authorizationServer: Record<string, unknown>; readonly issuer: string; readonly resourceMetadataUrl: string }
export type OAuthFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const safeUrl = (value: unknown): value is string => { if (typeof value !== "string") return false; try { const u = new URL(value); return u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname)); } catch { return false; } };
const oauthResource = (config?: Pick<McpConfig, "url" | "oauth">): string | undefined => {
  const value = config?.oauth?.resource ?? config?.url;
  if (typeof value !== "string" || value.length === 0) return undefined;
  try { return new URL(value).toString(); } catch { return value; }
};
/** Adapter overrides with a different OAuth resource keep a separate vault token. */
export const oauthTokenId = (id: string, adapterId?: string, spec?: Pick<McpConfig, "url" | "oauth">, base?: Pick<McpConfig, "url" | "oauth">): string => {
  if (!adapterId) return id;
  const specResource = oauthResource(spec);
  const baseResource = oauthResource(base);
  if (specResource && specResource !== baseResource) return `${id}:${adapterId}`;
  return id;
};
const getJson = async (fetcher: OAuthFetcher, url: string, init?: RequestInit) => { const r = await fetcher(url, init); let body: any = {}; try { body = await r.json(); } catch {} return { response: r, body }; };
const prmPath = (target: URL) => `${target.origin}/.well-known/oauth-protected-resource${target.pathname === "/" ? "" : target.pathname}`;
export const discoverOAuth = async (resourceUrl: string, fetcher: OAuthFetcher = fetch): Promise<OAuthDiscovery> => {
 const target = new URL(resourceUrl); if (!safeUrl(resourceUrl)) throw new Error("Unsafe MCP resource URL");
 const initial = await fetcher(resourceUrl, { method: "GET", redirect: "error" });
 const probeStatus=initial.status;const challenge = initial.headers.get("www-authenticate") ?? ""; await initial.body?.cancel();if(probeStatus>=500)throw new Error("MCP resource challenge probe failed");const hinted = /resource_metadata\s*=\s*"([^"]+)"/i.exec(challenge)?.[1];
 const hintedUrl = hinted ? new URL(hinted, resourceUrl).toString() : undefined; if (hintedUrl && !safeUrl(hintedUrl)) throw new Error("Unsafe protected resource metadata URL"); const candidates = hintedUrl ? [hintedUrl, prmPath(target), `${target.origin}/.well-known/oauth-protected-resource`] : [prmPath(target), `${target.origin}/.well-known/oauth-protected-resource`];
 let body: any; let metadataUrl = "";
 for (const candidate of [...new Set(candidates)]) { const m = await getJson(fetcher, candidate, { redirect: "error" }); if (m.response.ok) { body = m.body; metadataUrl = candidate; break; } }
 if (!body) throw new Error("Protected resource metadata unavailable");
 if (typeof body.resource !== "string" || new URL(body.resource).toString() !== target.toString()) throw new Error("Protected resource metadata does not match MCP URL");
 const issuer = Array.isArray(body.authorization_servers) ? body.authorization_servers[0] : undefined; if (typeof issuer !== "string" || !safeUrl(issuer)) throw new Error("Authorization server metadata unavailable");
 const u = new URL(issuer); const paths = [
   `${u.origin}/.well-known/oauth-authorization-server${u.pathname === "/" ? "" : u.pathname}`,
   `${u.origin}/.well-known/openid-configuration${u.pathname === "/" ? "" : u.pathname}`,
   `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
 ];
 let as = await getJson(fetcher, paths[0]!, { redirect: "error" }); for (const candidate of paths.slice(1)) { if (as.response.ok) break; as = await getJson(fetcher, candidate, { redirect: "error" }); }
 if (!as.response.ok || as.body.issuer !== issuer) throw new Error("Authorization server metadata unavailable or issuer mismatch");
 return { protectedResource: body, authorizationServer: as.body, issuer, resourceMetadataUrl: metadataUrl };
};
export const registerOAuthClient = async (metadata: Record<string, unknown>, redirectUri: string, fetcher: OAuthFetcher = fetch): Promise<Record<string, unknown> | OAuthFallbackResult> => {
 const endpoint = metadata.registration_endpoint; if (typeof endpoint !== "string" || !safeUrl(endpoint)) return { status: "native-fallback", reason: "registration-endpoint-unavailable", recommendedMode: "native", hints: ["Configure this MCP with a native OAuth client"] };
 const result = await getJson(fetcher, endpoint, { method: "POST", redirect: "error", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], client_name: "Trousse", application_type: "web" }) });
 if (result.response.ok) return result.body; const status = result.response.status; const bodyErr = String(result.body?.error ?? "");
 if ([401, 403].includes(status) || bodyErr === "invalid_client_metadata" || /allow.?list/i.test(String(result.body?.error_description ?? ""))) return { status: "native-fallback", reason: bodyErr || "client-registration-forbidden", httpStatus: status, recommendedMode: "native", hints: ["Register a client with the provider and configure it manually"] };
 throw new Error("OAuth client registration failed");
};
type CallbackServer = { server: Server; wait: Promise<{ code: string }> ; cleanup(): Promise<void> };
const listenForCallback = async (expected: string, timeoutMs: number, signal?: AbortSignal): Promise<CallbackServer> => {
 const server = new Server(); let resolve!: (v: {code:string}) => void, reject!: (e: Error) => void; let settled = false;
 const wait = new Promise<{code:string}>((r,j) => { resolve=r; reject=j; });
 server.on("request", (req,res) => { const u = new URL(req.url ?? "/", "http://127.0.0.1"); const state=u.searchParams.get("state") ?? "", code=u.searchParams.get("code"), providerError=u.searchParams.get("error"); const a=Buffer.from(state),b=Buffer.from(expected); const valid=a.length===b.length&&timingSafeEqual(a,b);
   if (req.method !== "GET" || u.pathname !== "/callback") { res.writeHead(404).end(); return; } if (!valid) { res.writeHead(400).end("Authorization failed."); return; } if (providerError) { res.writeHead(400).end("Authorization was denied."); if (!settled) { settled=true; reject(new AuthRequiredError({ mcp: "oauth", adapter: "proxy", message: `OAuth provider returned ${providerError}${u.searchParams.get("error_description") ? `: ${u.searchParams.get("error_description")}` : ""}` })); } return; } if (!code) { res.writeHead(400).end("Authorization failed."); return; } res.writeHead(200,{"content-type":"text/plain"}).end("Authorization complete. You can close this window."); if (!settled) {settled=true;resolve({code});}
 });
 await new Promise<void>((r,j)=>{server.once("error",j);server.listen(0,"127.0.0.1",r);}); const timer=setTimeout(()=>{if(!settled){settled=true;reject(new Error("OAuth callback timed out"));}},timeoutMs);timer.unref(); const abort=()=>{if(!settled){settled=true;reject(new Error("OAuth callback cancelled"));}}; signal?.addEventListener("abort",abort,{once:true});
 wait.catch(() => {});
 return {server,wait,cleanup:()=>new Promise<void>(r=>{clearTimeout(timer);signal?.removeEventListener("abort",abort);server.close(()=>r());server.closeAllConnections();})};
};
export interface OAuthFlowOptions { readonly fetcher?: OAuthFetcher; readonly callbackTimeoutMs?: number; readonly openAuthorizationUrl?: (url: string) => Promise<void>; readonly clientMetadataUrl?: string; readonly signal?: AbortSignal }
const validToken = (v: any): v is Record<string, unknown> => !!v && typeof v.access_token === "string" && v.access_token.length > 0 && typeof v.token_type === "string" && v.token_type.toLowerCase() === "bearer" && (v.refresh_token === undefined || (typeof v.refresh_token === "string" && v.refresh_token.length > 0)) && (v.expires_in === undefined || (typeof v.expires_in === "number" && Number.isFinite(v.expires_in) && v.expires_in > 0));
export const authorizeOAuth = async (mcpId: string, resourceUrl: string, vault: VaultApi, options: OAuthFlowOptions = {}): Promise<OAuthTokenRecord | OAuthFallbackResult> => {
 const baseFetcher=options.fetcher??fetch; const deadline=new AbortController(); const timer=setTimeout(()=>deadline.abort(new Error("OAuth flow deadline exceeded")),options.callbackTimeoutMs??180_000); timer.unref();
 const signal=options.signal?AbortSignal.any([options.signal,deadline.signal]):deadline.signal;
 const fetcher:OAuthFetcher=(input,init={})=>baseFetcher(input,{...init,signal});
 try {
 const discovery=await discoverOAuth(resourceUrl,fetcher); if(signal.aborted)throw signal.reason??new Error("OAuth flow cancelled"); const metadata=discovery.authorizationServer;
 const authorizationEndpoint=metadata.authorization_endpoint, tokenEndpoint=metadata.token_endpoint;
 if (!safeUrl(authorizationEndpoint) || !safeUrl(tokenEndpoint) || !Array.isArray(metadata.code_challenge_methods_supported) || !metadata.code_challenge_methods_supported.includes("S256")) throw new Error("OAuth endpoints or PKCE support are unsafe");
 const state=randomBytes(24).toString("base64url"), verifier=randomBytes(32).toString("base64url"), challenge=createHash("sha256").update(verifier).digest("base64url");
 const callback=await listenForCallback(state,options.callbackTimeoutMs??180_000,signal);
 const callbackRejection=callback.wait.then(() => new Promise<never>(() => {}));
 const raceCallbackFailure=<T>(work:Promise<T>)=>Promise.race([work,callbackRejection]);
 try {
   const addr=callback.server.address();if(!addr||typeof addr==="string")throw new Error("OAuth callback listener failed"); const redirectUri=`http://127.0.0.1:${addr.port}/callback`;
   const useCimd=typeof options.clientMetadataUrl==="string"&&metadata.client_id_metadata_document_supported===true;
   const client=useCimd?{client_id:options.clientMetadataUrl}:typeof metadata.registration_endpoint==="string"?await raceCallbackFailure(registerOAuthClient(metadata,redirectUri,fetcher)):(typeof metadata.client_id==="string"?{client_id:metadata.client_id}:{status:"native-fallback",reason:"client-registration-unavailable",recommendedMode:"native",hints:["Configure a native OAuth client"]} as OAuthFallbackResult);
   if("status" in client&&client.status==="native-fallback") return client as OAuthFallbackResult;
   const info=client as Record<string,unknown>;const clientId=String(info.client_id??metadata.client_id??"");if(!clientId)return {status:"native-fallback",reason:"client-id-unavailable",recommendedMode:"native",hints:["Configure a native OAuth client"]};
   const auth=new URL(authorizationEndpoint);auth.searchParams.set("response_type","code");auth.searchParams.set("client_id",clientId);auth.searchParams.set("redirect_uri",redirectUri);auth.searchParams.set("state",state);auth.searchParams.set("code_challenge",challenge);auth.searchParams.set("code_challenge_method","S256");auth.searchParams.set("resource",resourceUrl);
   if(options.openAuthorizationUrl)await raceCallbackFailure(options.openAuthorizationUrl(auth.toString()));const result=await callback.wait;
   const tokenResponse=await fetcher(tokenEndpoint,{method:"POST",redirect:"error",headers:{"content-type":"application/x-www-form-urlencoded",accept:"application/json"},body:new URLSearchParams({grant_type:"authorization_code",code:result.code,redirect_uri:redirectUri,client_id:clientId,code_verifier:verifier,resource:resourceUrl})});if(!tokenResponse.ok)throw new Error("OAuth token exchange failed");const token=await tokenResponse.json();if(!validToken(token))throw new Error("OAuth token response is invalid");
   if(signal.aborted)throw signal.reason??new Error("OAuth flow cancelled");
   const record:OAuthTokenRecord={accessToken:token.access_token as string,...(typeof token.refresh_token==="string"?{refreshToken:token.refresh_token}:{}),tokenType:token.token_type as string,...(typeof token.expires_in==="number"?{expiresAt:new Date(Date.now()+token.expires_in*1000).toISOString()}:{}),...(typeof token.scope==="string"?{scope:token.scope}:{}),clientId,tokenEndpoint,resource:new URL(resourceUrl).toString(),authorizationEndpoint,registrationMode:useCimd?"cimd":typeof metadata.registration_endpoint==="string"?"dcr":"manual",updatedAt:new Date().toISOString()};await Effect.runPromise(vault.setOAuthToken(mcpId,record));return record;
 } finally {await callback.cleanup();}
 } finally { clearTimeout(timer); }
};
export interface RefreshOptions { readonly fetcher?: OAuthFetcher; readonly lease?: RefreshLease; readonly force?: boolean; readonly rejectedAccessToken?: string; readonly expectedResource?: string; readonly signal?: AbortSignal; readonly onCommittedEnvelope?: (envelopeJson: string, committed?: { readonly expected: OAuthTokenRecord; readonly token: OAuthTokenRecord }) => void }
const refreshLocks = new Map<string, Promise<void>>();
const serializeRefresh = async <T>(id: string, fn: () => Promise<T>): Promise<T> => { const previous=refreshLocks.get(id)??Promise.resolve(); let release!:()=>void; const gate=new Promise<void>((r)=>{release=r;}); const queued=previous.then(()=>gate); refreshLocks.set(id,queued); await previous; try{return await fn();}finally{release();if(refreshLocks.get(id)===queued)refreshLocks.delete(id);} };
const ensureFreshTokenUnlocked = (mcpId:string,vault:VaultApi,options:RefreshOptions={}):Promise<OAuthTokenRecord> => serializeRefresh(mcpId, async()=>{
 const verify=(record:OAuthTokenRecord)=>{if(options.expectedResource&&(!record.resource||new URL(record.resource).toString()!==new URL(options.expectedResource).toString()))throw new AuthRequiredError({mcp:mcpId,adapter:"proxy",message:"OAuth token is bound to a different MCP resource"});};
 const initial=await Effect.runPromise(vault.getOAuthToken(mcpId));if(!initial)throw new VaultLockedError({message:"OAuth token unavailable"});verify(initial);
 if(options.rejectedAccessToken!==undefined&&initial.accessToken!==options.rejectedAccessToken)return initial;
 let token:OAuthTokenRecord=initial;const force=options.force===true||options.rejectedAccessToken!==undefined;if(!force&&(!token.expiresAt||Date.parse(token.expiresAt)>Date.now()+30_000))return token;if(!token.refreshToken)throw new VaultLockedError({message:"OAuth refresh is required"});
 const failed=token.accessToken;const lease=options.lease?await options.lease.acquire(mcpId):undefined;
 if(options.lease&&!lease){const peer=await Effect.runPromise(vault.getOAuthToken(mcpId));if(peer){verify(peer);if(peer.accessToken!==failed||(!force&&(!peer.expiresAt||Date.parse(peer.expiresAt)>Date.now()+30_000)))return peer;}throw new VaultLockedError({message:"OAuth refresh lease is unavailable"});}
 try{const latest=await Effect.runPromise(vault.getOAuthToken(mcpId));if(!latest)throw new VaultLockedError({message:"OAuth token unavailable"});verify(latest);if(options.rejectedAccessToken!==undefined&&latest.accessToken!==options.rejectedAccessToken)return latest;if(latest.accessToken!==failed||(options.lease&&!force&&(!latest.expiresAt||Date.parse(latest.expiresAt)>Date.now()+30_000)))return latest;if(!latest.refreshToken)throw new VaultLockedError({message:"OAuth refresh is required"});
 const response=await(options.fetcher??fetch)(latest.tokenEndpoint,{method:"POST",redirect:"error",signal:options.signal,headers:{"content-type":"application/x-www-form-urlencoded",accept:"application/json"},body:new URLSearchParams({grant_type:"refresh_token",refresh_token:latest.refreshToken,client_id:latest.clientId??"",...(latest.clientSecret?{client_secret:latest.clientSecret}:{}),...(latest.resource?{resource:latest.resource}:{})})});if(!response.ok)throw new Error("OAuth token refresh failed");const body=await response.json();if(!validToken(body))throw new Error("OAuth token response is invalid");token={...latest,accessToken:body.access_token as string,...(typeof body.refresh_token==="string"?{refreshToken:body.refresh_token}:{}),...(typeof body.expires_in==="number"?{expiresAt:new Date(Date.now()+body.expires_in*1000).toISOString()}:{}),updatedAt:new Date().toISOString()};const committedWithEnvelope=vault.updateOAuthTokenIfWithEnvelope?await Effect.runPromise(vault.updateOAuthTokenIfWithEnvelope(mcpId,latest,token)):undefined;const committed=committedWithEnvelope?.token??(await Effect.runPromise(vault.updateOAuthTokenIf(mcpId,latest,token)));if(!committed)throw new VaultLockedError({message:"OAuth token was removed during refresh"});if(committedWithEnvelope?.envelopeJson)options.onCommittedEnvelope?.(committedWithEnvelope.envelopeJson,{expected:latest,token:committedWithEnvelope.token});verify(committed);return committed;
 }finally{if(lease!==undefined)await options.lease?.release(mcpId,lease);}
});
export const ensureFreshToken = (mcpId: string, vault: VaultApi, options: RefreshOptions = {}): Promise<OAuthTokenRecord> => {
  const lease = options.lease;
  if (!lease?.withLease) return ensureFreshTokenUnlocked(mcpId, vault, options);
  return lease.withLease(mcpId, async ctx => {
    await ctx.beforeRefresh?.();
    let envelopeJson: string | undefined;
    let committed: { expected: OAuthTokenRecord; token: OAuthTokenRecord } | undefined;
    const result = await ensureFreshTokenUnlocked(mcpId, vault, { ...options, lease: undefined, signal: ctx.signal, onCommittedEnvelope: (value, meta) => { envelopeJson = value; committed = meta; options.onCommittedEnvelope?.(value); } });
    if (envelopeJson !== undefined) {
      const replacement = await ctx.afterCommit?.(envelopeJson, committed);
      if (replacement) {
        if (options.expectedResource && (!replacement.resource || new URL(replacement.resource).toString() !== new URL(options.expectedResource).toString())) throw new AuthRequiredError({ mcp: mcpId, adapter: "proxy", message: "OAuth token is bound to a different MCP resource" });
        return replacement;
      }
    }
    return result;
  });
};
export interface OAuthServiceApi { readonly ensureFreshToken: typeof ensureFreshToken }
export class OAuthService extends Context.Tag("@trousse/proxy/OAuthService")<OAuthService, OAuthServiceApi>() {}
export const OAuthLive = (vault: VaultApi, options: RefreshOptions = {}) => Layer.succeed(OAuthService, { ensureFreshToken: (id) => ensureFreshToken(id, vault, options) });
