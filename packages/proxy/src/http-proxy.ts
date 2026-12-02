import { timingSafeEqual, randomBytes } from "node:crypto";
import type { McpConfig } from "@trousse/core";
import { AuthRequiredError } from "@trousse/core";
import { Effect } from "effect";
import type { VaultApi } from "./vault";
import { ensureFreshToken, oauthTokenId, type RefreshLease } from "./oauth";

export interface HttpProxyOptions { readonly mcps: Readonly<Record<string, McpConfig>> | (() => Readonly<Record<string, McpConfig>> | Promise<Readonly<Record<string, McpConfig>>>); readonly resolveMcp?: (id: string, adapterId?: string) => McpConfig | undefined | Promise<McpConfig | undefined>; readonly vault: VaultApi; readonly loopbackToken?: string; readonly proxyPort?: number; readonly refreshLease?: RefreshLease; readonly fetcher?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>; readonly extraRoutes?: (request: Request) => Promise<Response | undefined> }
const authorized=(req:Request,expected:string):boolean=>{const supplied=req.headers.get("authorization")?.replace(/^Bearer\s+/i,"")??req.headers.get("x-trousse-proxy-token")??"";const a=Buffer.from(supplied),b=Buffer.from(expected);return a.length===b.length&&timingSafeEqual(a,b);};
const secretHeaders=async(mcp:McpConfig,vault:VaultApi):Promise<Record<string,string>>=>{const h:Record<string,string>=Object.create(null);Object.assign(h,mcp.headers??{});for(const [name,ref]of Object.entries(mcp.header_refs??{})){const v=await Effect.runPromise(vault.getSecret(ref));if(v)h[name]=v;}if(mcp.bearer_env){const v=await Effect.runPromise(vault.getSecret(mcp.bearer_env))??process.env[mcp.bearer_env];if(!v)throw new Error("credential missing");h.authorization=`Bearer ${v}`;}return h;};
const MAX_BODY=10*1024*1024;
const loadOAuthToken=async(vault:VaultApi,id:string,adapterId:string|undefined,mcp:McpConfig,base?:McpConfig)=>{
 if(!mcp.oauth)return undefined;
 const preferred=oauthTokenId(id,adapterId,mcp,base);
 let token=await Effect.runPromise(vault.getOAuthToken(preferred));
 let key=preferred;
 if(!token&&preferred!==id){token=await Effect.runPromise(vault.getOAuthToken(id));if(token)key=id;}
 return token?{token,key}:undefined;
};
const readBounded = async (request: Request): Promise<Uint8Array> => { const reader=request.body?.getReader(); if(!reader)return new Uint8Array(); const chunks:Uint8Array[]=[];let total=0;try{for(;;){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>MAX_BODY){await reader.cancel();throw new RangeError("Request body too large");}chunks.push(value);}const out=new Uint8Array(total);let offset=0;for(const chunk of chunks){out.set(chunk,offset);offset+=chunk.byteLength;}return out;}finally{reader.releaseLock();}};
export const startHttpProxy=(options:HttpProxyOptions):ReturnType<typeof Bun.serve>=>{
 const loopbackToken=options.loopbackToken??randomBytes(32).toString("base64url");if(!loopbackToken.trim())throw new Error("loopbackToken must not be empty");const fetcher=options.fetcher??fetch;let boundPort=0;
 const server=Bun.serve({hostname:"127.0.0.1",port:options.proxyPort??0,idleTimeout:255,maxRequestBodySize:12*1024*1024,async fetch(req,server){const url=new URL(req.url);const adapterRoute=/^\/mcp\/([^/]+)\/([^/]+)$/.exec(url.pathname);const idRoute=/^\/mcp\/([^/]+)$/.exec(url.pathname);const route=adapterRoute??idRoute;
  if(route){const host=req.headers.get("host")??"";const validHost=/^(?:127\.0\.0\.1|localhost):([0-9]+)$/.exec(host);const ipv6=/^\[::1\]:([0-9]+)$/.exec(host);const hostPort=Number(validHost?.[1]??ipv6?.[1]??-1);if((!validHost&&!ipv6)||hostPort!==boundPort||req.headers.has("origin"))return new Response("Forbidden",{status:403});if(!authorized(req,loopbackToken))return new Response("Unauthorized",{status:401});
    if(req.headers.get("accept")?.toLowerCase().includes("text/event-stream")||req.method==="GET")server.timeout(req,0);
    const contentLength=Number(req.headers.get("content-length")??0);if(Number.isFinite(contentLength)&&contentLength>MAX_BODY)return new Response("Request body too large",{status:413});
    const configured=typeof options.mcps==="function"?await options.mcps():options.mcps;const id=decodeURIComponent((adapterRoute?.[2]??idRoute?.[1])!);const adapterId=adapterRoute?decodeURIComponent(adapterRoute[1]!):undefined;const resolved=options.resolveMcp?await options.resolveMcp(id,adapterId):undefined;const mcp=resolved??configured[id];if(!mcp?.url)return new Response("MCP not found",{status:404});
     try{const headers=await secretHeaders(mcp,options.vault);for(const name of ["accept","mcp-session-id","last-event-id","content-type","mcp-protocol-version"]){const v=req.headers.get(name);if(v)headers[name]=v;}
       const expectedResource=new URL(mcp.oauth?.resource??mcp.url).toString();const loaded=await loadOAuthToken(options.vault,id,adapterId,mcp,configured[id]);let oauth=loaded?.token;const oauthKey=loaded?.key??id;if(oauth){if(!oauth.resource||new URL(oauth.resource).toString()!==expectedResource)throw new AuthRequiredError({mcp:id,adapter:"proxy",message:"OAuth token is bound to a different MCP resource"});if(oauth.expiresAt&&Date.parse(oauth.expiresAt)<=Date.now()+30_000)oauth=await ensureFreshToken(oauthKey,options.vault,{fetcher,lease:options.refreshLease,expectedResource});if(!oauth.resource||new URL(oauth.resource).toString()!==expectedResource)throw new AuthRequiredError({mcp:id,adapter:"proxy",message:"OAuth token is bound to a different MCP resource"});headers.authorization=`${oauth.tokenType} ${oauth.accessToken}`;}
       let body:Uint8Array|undefined;if(!["GET","HEAD"].includes(req.method)){try{body=await readBounded(req);}catch(error){if(error instanceof RangeError)return new Response("Request body too large",{status:413});throw error;}}
       const send=(h:Record<string,string>)=>fetcher(mcp.url!,{method:req.method,headers:h,body,redirect:"manual"});let upstream=await send(headers);if(upstream.status===401&&oauth){oauth=await ensureFreshToken(oauthKey,options.vault,{fetcher,lease:options.refreshLease,rejectedAccessToken:oauth.accessToken,expectedResource});if(!oauth.resource||new URL(oauth.resource).toString()!==expectedResource)throw new AuthRequiredError({mcp:id,adapter:"proxy",message:"OAuth token is bound to a different MCP resource"});headers.authorization=`${oauth.tokenType} ${oauth.accessToken}`;upstream=await send(headers);}
       const out=new Headers();for(const[k,v]of upstream.headers)if(!/^(connection|transfer-encoding|keep-alive|proxy-authenticate|proxy-authorization|te|trailer|upgrade)$/i.test(k))out.set(k,v);return new Response(upstream.body,{status:upstream.status,statusText:upstream.statusText,headers:out});
     }catch(error){if(error instanceof AuthRequiredError)return new Response("Authentication required",{status:401});return new Response("MCP proxy request failed",{status:502});}
   }
   if(url.pathname==="/mcp"||url.pathname.startsWith("/mcp/"))return new Response("Not found",{status:404});
   if(url.pathname==="/health"&&req.method==="GET"){const configured=typeof options.mcps==="function"?await options.mcps():options.mcps;return Response.json({status:"ok",mcps:Object.keys(configured)});}if(url.pathname==="/__trousse/identity"&&req.method==="GET"){if(!authorized(req,loopbackToken))return new Response("Unauthorized",{status:401});return Response.json({status:"ok",pid:process.pid});}const extension=await options.extraRoutes?.(req);if(extension)return extension;return new Response("Not found",{status:404});
 }});boundPort=server.port??options.proxyPort??0;return server;
};
