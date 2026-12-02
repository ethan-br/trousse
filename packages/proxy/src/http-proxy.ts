import { timingSafeEqual, randomBytes } from "node:crypto";
import type { McpConfig } from "@trousse/core";
import { AuthRequiredError } from "@trousse/core";
import { Effect } from "effect";
import type { VaultApi } from "./vault";
import { ensureFreshToken, type RefreshLease } from "./oauth";

export interface HttpProxyOptions { readonly mcps: Readonly<Record<string, McpConfig>>; readonly vault: VaultApi; readonly loopbackToken?: string; readonly proxyPort?: number; readonly refreshLease?: RefreshLease; readonly fetcher?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>; readonly extraRoutes?: (request: Request) => Promise<Response | undefined> }
const authorized=(req:Request,expected:string):boolean=>{const supplied=req.headers.get("authorization")?.replace(/^Bearer\s+/i,"")??req.headers.get("x-trousse-proxy-token")??"";const a=Buffer.from(supplied),b=Buffer.from(expected);return a.length===b.length&&timingSafeEqual(a,b);};
const secretHeaders=async(mcp:McpConfig,vault:VaultApi):Promise<Record<string,string>>=>{const h:Record<string,string>=Object.create(null);Object.assign(h,mcp.headers??{});for(const [name,ref]of Object.entries(mcp.header_refs??{})){const v=await Effect.runPromise(vault.getSecret(ref));if(v)h[name]=v;}if(mcp.bearer_env){const v=await Effect.runPromise(vault.getSecret(mcp.bearer_env))??process.env[mcp.bearer_env];if(!v)throw new Error("credential missing");h.authorization=`Bearer ${v}`;}return h;};
const MAX_BODY=10*1024*1024;
export const startHttpProxy=(options:HttpProxyOptions):ReturnType<typeof Bun.serve>=>{
 const loopbackToken=options.loopbackToken??randomBytes(32).toString("base64url");if(!loopbackToken.trim())throw new Error("loopbackToken must not be empty");const fetcher=options.fetcher??fetch;let boundPort=0;
 const server=Bun.serve({hostname:"127.0.0.1",port:options.proxyPort??0,idleTimeout:255,async fetch(req){const url=new URL(req.url);const match=/^\/mcp\/([^/]+)$/.exec(url.pathname);
   if(match){const host=req.headers.get("host")??"";const validHost=/^(?:127\.0\.0\.1|localhost):([0-9]+)$/.exec(host);const ipv6=/^\[::1\]:([0-9]+)$/.exec(host);const hostPort=Number(validHost?.[1]??ipv6?.[1]??-1);if((!validHost&&!ipv6)||hostPort!==boundPort||req.headers.has("origin"))return new Response("Forbidden",{status:403});if(!authorized(req,loopbackToken))return new Response("Unauthorized",{status:401});
     const id=decodeURIComponent(match[1]!);const mcp=options.mcps[id];if(!mcp?.url)return new Response("MCP not found",{status:404});
     try{const headers=await secretHeaders(mcp,options.vault);for(const name of ["accept","mcp-session-id","last-event-id","content-type","mcp-protocol-version"]){const v=req.headers.get(name);if(v)headers[name]=v;}
       let oauth=mcp.oauth?await Effect.runPromise(options.vault.getOAuthToken(id)):undefined;if(oauth){if(!oauth.resource||new URL(oauth.resource).toString()!==new URL(mcp.url).toString())throw new AuthRequiredError({mcp:id,adapter:"proxy",message:"OAuth token is bound to a different MCP resource"});if(oauth.expiresAt&&Date.parse(oauth.expiresAt)<=Date.now()+30_000)oauth=await ensureFreshToken(id,options.vault,{fetcher,lease:options.refreshLease});headers.authorization=`${oauth.tokenType} ${oauth.accessToken}`;}
       let body:Uint8Array|undefined;if(!["GET","HEAD"].includes(req.method)){const bytes=new Uint8Array(await req.arrayBuffer());if(bytes.byteLength>MAX_BODY)return new Response("Request body too large",{status:413});body=bytes;}
       const send=(h:Record<string,string>)=>fetcher(mcp.url!,{method:req.method,headers:h,body,redirect:"manual"});let upstream=await send(headers);if(upstream.status===401&&oauth){oauth=await ensureFreshToken(id,options.vault,{fetcher,lease:options.refreshLease,force:true});headers.authorization=`${oauth.tokenType} ${oauth.accessToken}`;upstream=await send(headers);}
       const out=new Headers();for(const[k,v]of upstream.headers)if(!/^(connection|transfer-encoding|keep-alive|proxy-authenticate|proxy-authorization|te|trailer|upgrade)$/i.test(k))out.set(k,v);return new Response(upstream.body,{status:upstream.status,statusText:upstream.statusText,headers:out});
     }catch(error){if(error instanceof AuthRequiredError)return new Response("Authentication required",{status:401});return new Response("MCP proxy request failed",{status:502});}
   }
   if(url.pathname==="/mcp"||url.pathname.startsWith("/mcp/"))return new Response("Not found",{status:404});
   if(url.pathname==="/health"&&req.method==="GET")return Response.json({status:"ok",mcps:Object.keys(options.mcps)});const extension=await options.extraRoutes?.(req);if(extension)return extension;return new Response("Not found",{status:404});
 }});boundPort=server.port??options.proxyPort??0;return server;
};
