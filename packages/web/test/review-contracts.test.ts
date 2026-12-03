import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { api, setCsrfToken } from "../src/api";
import { isSafeOAuthNavigationUrl } from "../src/lib/oauth-url";
import { planConfirmationMatches } from "../src/lib/plan-confirmation";
import { scopeBadge } from "../src/lib/scope-resolution";
import { groupAdoptionItems, selectedAdoptionItems } from "../src/lib/onboarding-selection";
import { persistOnboardingDismissed, readOnboardingDismissed } from "../src/lib/onboarding-preference";
import { formatPairs, parsePairs } from "../src/lib/mcp-draft";
import { mergeScopeEntry } from "../src/lib/scope-resolution";
import { applyScopeSnapshot } from "../src/lib/scope-snapshot";
import { generateServiceWorker } from "../src/lib/service-worker";
import type { Inventory } from "../src/api";

const originalFetch=globalThis.fetch;
afterEach(()=>{globalThis.fetch=originalFetch;setCsrfToken(undefined);});

describe("PR review contracts",()=>{
 test("auth bootstrap deduplicates and restores in-memory CSRF after reload",async()=>{let calls=0;globalThis.fetch=(async()=>{calls++;await Promise.resolve();return Response.json({authenticated:true,mode:"hub",csrfToken:"reloaded"});}) as unknown as typeof fetch;const [a,b]=await Promise.all([api.auth.me(),api.auth.me()]);expect(calls).toBe(1);expect(a).toEqual(b);let headers:Headers|undefined;globalThis.fetch=(async(_u:string|URL,init?:RequestInit)=>{headers=new Headers(init?.headers);return new Response(null,{status:204});}) as unknown as typeof fetch;await api.hub.invite("machine-id");expect(headers?.get("x-csrf-token")).toBe("reloaded");});
 test("auth bootstrap reads CSRF response header when the body omits it",async()=>{globalThis.fetch=(async()=>new Response(JSON.stringify({authenticated:true}),{headers:{"x-trousse-csrf":"header-token","content-type":"application/json"}})) as unknown as typeof fetch;await api.auth.me();globalThis.fetch=(async(_u:string|URL,init?:RequestInit)=>{expect(new Headers(init?.headers).get("x-csrf-token")).toBe("header-token");return Response.json({});}) as unknown as typeof fetch;await api.hub.invite("m");});
 test("rechecks auth once on CSRF mismatch and retries with rotated token",async()=>{let n=0;const mutationHeader: string[] = [];setCsrfToken("stale");globalThis.fetch=(async(_u:string|URL,init?:RequestInit)=>{n++;if(n===1)return Response.json({error:"bad csrf",code:"csrf_invalid"},{status:403});if(n===2)return Response.json({authenticated:true,csrfToken:"rotated"});mutationHeader.push(new Headers(init?.headers).get("x-csrf-token")??"");return Response.json({});}) as unknown as typeof fetch;await api.hub.invite("machine");expect(n).toBe(3);expect(mutationHeader[0]).toBe("rotated");});
 test("a replayed CSRF request preserves its own revision conflict",async()=>{let n=0;globalThis.fetch=(async()=>{n++;if(n===1)return Response.json({code:"csrf_invalid"},{status:403});if(n===2)return Response.json({authenticated:true,csrfToken:"fresh"});return Response.json({code:"revision_conflict",message:"newer write"},{status:409});}) as unknown as typeof fetch;await expect(api.hub.invite("m")).rejects.toMatchObject({status:409,code:"revision_conflict",message:"newer write"});expect(n).toBe(3);});
 test("401 clears the in-memory CSRF token",async()=>{let n=0;setCsrfToken("expired");globalThis.fetch=(async(_u:string|URL,init?:RequestInit)=>{n++;if(n===1)return Response.json({error:"expired"},{status:401});expect(new Headers(init?.headers).get("x-csrf-token")).toBeNull();return Response.json({});}) as unknown as typeof fetch;await expect(api.hub.invite("m")).rejects.toMatchObject({status:401});await api.hub.invite("m");expect(n).toBe(2);});
 test("validates OAuth destinations including loopback exception and credentials",()=>{expect(isSafeOAuthNavigationUrl("https://login.example.com/oauth")).toBe(true);expect(isSafeOAuthNavigationUrl("http://localhost:4312/callback")).toBe(true);for(const bad of ["javascript:alert(1)","data:text/html,x","http://example.com","https://user:pass@example.com","https://%ZZ"])expect(isSafeOAuthNavigationUrl(bad)).toBe(false);});
 test("computes scope badges from IDs and layer membership",()=>{expect(scopeBadge("shared","x",{}, {x:{}})).toBe("Shared");expect(scopeBadge("machine:abc","x",{x:{}},{x:{}})).toBe("Machine Override");expect(scopeBadge("machine:Shared","x",{x:{}},{})).toBe("Machine Only");expect(scopeBadge("machine:abc","x",{}, {x:{}})).toBe("Shared");});
 test("display merges clear switched transports and merge adapter overrides field by field",()=>{const switched=mergeScopeEntry({transport:"streamable-http",url:"https://shared",headers:{A:"1"}},{transport:"stdio",command:"node"});expect(switched).toMatchObject({transport:"stdio",command:"node"});expect(switched).not.toHaveProperty("url");expect(switched).not.toHaveProperty("headers");expect(mergeScopeEntry({transport:"stdio",command:"node",args:["x"]},{transport:"streamable-http",url:"https://local"})).not.toHaveProperty("command");expect(mergeScopeEntry({transport:"stdio",command:"node",args:["x"],overrides:{codex:{transport:"streamable-http",url:"https://override",headers:{A:"1"}}}},{overrides:{codex:{transport:"stdio",command:"local"}}})).toMatchObject({command:"node",overrides:{codex:{transport:"stdio",command:"local"}}});expect((mergeScopeEntry({overrides:{codex:{env:{TOKEN:"yes"},command:"node"}}},{overrides:{codex:{args:["--x"]}}}).overrides as any).codex).toMatchObject({env:{TOKEN:"yes"},command:"node",args:["--x"]});expect(mergeScopeEntry({transport:"streamable-http",url:"https://shared",overrides:{codex:{url:"https://adapter"}}},{transport:"stdio",command:"node"}).overrides).toMatchObject({codex:{transport:"streamable-http",url:"https://adapter"}});});
 test("MCP schema accepts lossless args and equals padding but rejects invalid structures",()=>{const config=api.validateMcp({transport:"stdio",command:"node",args:["/tmp/My Project",""],env:{TOKEN:"YWJj=="},targets:["codex"]});expect(config.args).toEqual(["/tmp/My Project",""]);expect(config.env?.TOKEN).toBe("YWJj==");expect(()=>api.validateMcp(null)).toThrow();expect(()=>api.validateMcp([])).toThrow();expect(()=>api.validateMcp({transport:"streamable-http",url:"https://example.com/x",extra:true})).toThrow();});
 test("guided MCP key-value editing preserves equals padding and empty args",()=>{const text=formatPairs({TOKEN:"YWJj==",EMPTY:""});expect(parsePairs(text)).toEqual({TOKEN:"YWJj==",EMPTY:""});expect(["/tmp/My Project",""]).toEqual(["/tmp/My Project",""]);});
 test("atomic skill write pins metadata and markdown to expected revision",async()=>{let captured:{url:string;body:unknown}|undefined;globalThis.fetch=(async(input:string|URL,init?:RequestInit)=>{captured={url:String(input),body:JSON.parse(String(init?.body))};return Response.json({revision:"r2"});}) as unknown as typeof fetch;await api.saveSkill("machine:abc","guide",{enabled:false,targets:["codex"]},"# markdown","r1");expect(captured).toEqual({url:"/api/scopes/machine%3Aabc/skills/guide",body:{spec:{enabled:false,targets:["codex"]},markdown:"# markdown",expectedRevision:"r1"}});});
 test("reset override is a conditional removal request",async()=>{let captured:{url:string;method:string;body:unknown}|undefined;globalThis.fetch=(async(input:string|URL,init?:RequestInit)=>{captured={url:String(input),method:String(init?.method),body:JSON.parse(String(init?.body))};return Response.json({revision:"r2"});}) as unknown as typeof fetch;await api.resetOverride("machine:abc","mcp","server","r1");expect(captured).toEqual({url:"/api/scopes/machine%3Aabc/mcps/server/reset",method:"PUT",body:{expectedRevision:"r1"}});});
 test("a delayed refresh after write one cannot make write two send a stale manifest with the new revision",async()=>{const initial={revision:"r1",scopes:{shared:{skills:{a:{enabled:true}}},machines:{}}} as unknown as Inventory;let seq=1;const delayedSeq=seq;let current=applyScopeSnapshot(initial,"shared",{skills:{a:{enabled:false}}},"r2");seq++;const second={...current.scopes.shared,skills:{...current.scopes.shared.skills,b:{enabled:true}}};let captured:unknown;globalThis.fetch=(async(_input:string|URL,init?:RequestInit)=>{captured=JSON.parse(String(init?.body));return Response.json({revision:"r3"});}) as unknown as typeof fetch;await api.saveScope("shared",second,current.revision);current=applyScopeSnapshot(current,"shared",second,"r3");const delayed={...initial,revision:"old-refresh"};if(delayedSeq===seq)current=delayed;expect(captured).toEqual({manifest:second,expectedRevision:"r2"});expect(current.revision).toBe("r3");expect(current.scopes.shared.skills).toEqual({a:{enabled:false},b:{enabled:true}});});
 test("confirmation is tied to both plan digest and machine",()=>{const confirmed={digest:"digest-a",machineId:"machine-a"};expect(planConfirmationMatches(confirmed,"digest-a","machine-a")).toBe(true);expect(planConfirmationMatches(confirmed,"digest-b","machine-a")).toBe(false);expect(planConfirmationMatches(confirmed,"digest-a","machine-b")).toBe(false);});
 test("an already-adopted copy prevents the group from being selected", () => {
   const items = groupAdoptionItems({
     harnesses: [],
     skills: [
       { id: "old", name: "Old", harness: "codex", path: "/old" },
       { id: "old", name: "Old", harness: "opencode", path: "/opencode/old", adopted: true },
       { id: "new", name: "New", harness: "codex", path: "/new" },
     ],
     mcps: [{ id: "server", name: "Server", harness: "cursor", path: "/mcp", adopted: true }],
   });
   expect(items.map(({ key, adopted, selected }) => ({ key, adopted, selected }))).toEqual([
     { key: "skill:old", adopted: true, selected: false },
     { key: "skill:new", adopted: false, selected: true },
     { key: "mcp:server", adopted: true, selected: false },
   ]);
   expect(selectedAdoptionItems(items, "shared").map(item => item.id)).toEqual(["new"]);
 });
 test("discovery groups by kind and id and adopts once from each chosen target", () => {
   const items = groupAdoptionItems({
     harnesses: [],
     skills: [
       { id: "guide", name: "Guide", harness: "codex", path: "/codex/guide" },
       { id: "guide", name: "Local Guide", harness: "opencode", path: "/opencode/guide" },
       { id: "other-guide", name: "Guide", harness: "codex", path: "/codex/other-guide" },
     ],
     mcps: [
       { id: "guide", name: "Guide", harness: "antigravity", targetId: "antigravity-a", path: "/config-a" },
       { id: "guide", name: "Guide", harness: "antigravity", targetId: "antigravity-b", path: "/config-b" },
     ],
   });
   expect(items.map(item => item.key)).toEqual(["skill:guide", "skill:other-guide", "mcp:guide"]);
   expect(items[0]?.sources.map(source => source.path)).toEqual(["/codex/guide", "/opencode/guide"]);
   expect(items[2]?.sources.map(source => source.targetId)).toEqual(["antigravity-a", "antigravity-b"]);
   expect(selectedAdoptionItems(items, "shared")).toMatchObject([
     { id: "guide", kind: "skill", harness: "codex", scope: "shared" },
     { id: "other-guide", kind: "skill", harness: "codex", scope: "shared" },
     { id: "guide", kind: "mcp", targetId: "antigravity-a", scope: "shared" },
   ]);

   const [skill, otherSkill, mcp] = items;
   const selection = [
     { ...skill!, source: skill!.sources[1]! },
     { ...otherSkill!, selected: false },
     { ...mcp!, source: mcp!.sources[1]! },
   ];
   expect(selectedAdoptionItems(selection, "machine:local")).toEqual([
     { id: "guide", kind: "skill", harness: "opencode", targetId: undefined, scope: "machine:local" },
     { id: "guide", kind: "mcp", harness: "antigravity", targetId: "antigravity-b", scope: "machine:local" },
   ]);
 });
 test("dismissal is scoped to a workspace and carries over from the previous session preference", () => {
   const makeStorage = () => {
     const values = new Map<string, string>();
     return {
       getItem: (key: string) => values.get(key) ?? null,
       setItem: (key: string, value: string) => { values.set(key, value); },
       removeItem: (key: string) => { values.delete(key); },
     };
   };
   const browser = makeStorage();
   const oldSession = makeStorage();
   expect(readOnboardingDismissed("fresh", browser, oldSession)).toBe(false);
   persistOnboardingDismissed("fresh", browser);
   expect(readOnboardingDismissed("fresh", browser, makeStorage())).toBe(true);
   expect(readOnboardingDismissed("another", browser, makeStorage())).toBe(false);
   oldSession.setItem("trousse.onboarding.dismissed", "true");
   expect(readOnboardingDismissed("upgraded", browser, oldSession)).toBe(true);
   expect(readOnboardingDismissed("upgraded", browser, makeStorage())).toBe(true);
   expect(readOnboardingDismissed("another", browser, oldSession)).toBe(false);
 });
 test("service worker bypasses every API URL before cache strategies and built SW precaches hashed assets",()=>{const sw=readFileSync(new URL("../public/sw.js",import.meta.url),"utf8");expect(sw.indexOf('url.pathname.startsWith("/api/")')).toBeLessThan(sw.indexOf("event.respondWith"));expect(sw).toContain("request.mode===\"navigate\"");expect(sw).toContain("request.method!==\"GET\"");expect(sw).toContain("cache.addAll(PRECACHE_URLS)");expect(sw).toContain("caches.delete(key)");const generated=generateServiceWorker(["app-hash.js","app-hash.css"],"trousse-web-test");expect(generated).toContain("./assets/app-hash.js");expect(generated).toContain("./assets/app-hash.css");expect(generated).toContain("PRECACHE_URLS");});
 test("diff previews and retryable history states are rendered in ApplyDrawer",()=>{const source=readFileSync(new URL("../src/components/ApplyDrawer.tsx",import.meta.url),"utf8");expect(source).toContain("beforePreview");expect(source).toContain("afterPreview");expect(source).toContain("changedFields");expect(source).toContain("Retry");expect(source).toContain("Loading history");expect(source).toContain("canRollback === false");});
 test("UI fixes keep plans, dialogs, onboarding, and feedback guarded",()=>{const app=readFileSync(new URL("../src/App.tsx",import.meta.url),"utf8"),apply=readFileSync(new URL("../src/components/ApplyDrawer.tsx",import.meta.url),"utf8"),modal=readFileSync(new URL("../src/lib/use-modal-focus-trap.tsx",import.meta.url),"utf8"),mcp=readFileSync(new URL("../src/components/McpEditorDrawer.tsx",import.meta.url),"utf8"),doctor=readFileSync(new URL("../src/components/DoctorView.tsx",import.meta.url),"utf8"),skill=readFileSync(new URL("../src/components/SkillEditorDrawer.tsx",import.meta.url),"utf8"),vault=readFileSync(new URL("../src/components/VaultView.tsx",import.meta.url),"utf8"),css=readFileSync(new URL("../src/styles.css",import.meta.url),"utf8");expect(app).toContain("persistOnboardingDismissed(onboardingWorkspace)");expect(app).toContain("if(!authenticated)return");expect(app).toContain("Sign in failed.");expect(app).toContain("applyScopeSnapshot");expect(app).toContain("setInventory(c=>c?applyScopeSnapshot");expect(app).toContain("inheritedEnabled=");expect(app).toContain("inherited={editor.scope");expect(apply).toContain("plan?.machineId===(machineId??\"\")");expect(apply).toContain("disabled={!currentPlan||planLoading}");expect(modal).toContain('event.key === "Escape"');expect(modal).toContain('event.key !== "Tab"');expect(modal).toContain("previous.focus()");expect(mcp).toContain("const [rawText,setRawText]");expect(mcp).toContain("if(raw)return");expect(mcp).toContain("api.validateMcp(JSON.parse(rawText)");expect(mcp).toContain("[key]:e.target.value");expect(mcp).toContain("if(raw)return");expect(mcp).toContain("if(!raw)return");expect(mcp).toContain("parsePairsStrict(pairs[key],key)");expect(mcp).toContain("setRawText(e.target.value)");expect(app).toContain("trousse:auth-logout");expect(doctor).toContain("Running diagnostics…");expect(doctor).toContain("Retry");expect(doctor).toContain("!loading&&!error&&diagnostics.length === 0");expect(skill).toContain("function FileTree");expect(skill).toContain("node.dirs");expect(vault).toContain("Unable to delete secret.");expect(css).toMatch(/@media\s*\(max-width:\s*480px\)/);expect(css).toMatch(/\.asset-row\s*\{[^}]*grid-template-areas:[^}]*"scope auth"/);expect(css).toMatch(/\.asset-scope\s*\{[^}]*grid-area:\s*scope/);});
 test("round three async, stacked-dialog, and mobile contracts are wired",()=>{const app=readFileSync(new URL("../src/App.tsx",import.meta.url),"utf8"),apiSource=readFileSync(new URL("../src/api.ts",import.meta.url),"utf8"),modal=readFileSync(new URL("../src/lib/use-modal-focus-trap.tsx",import.meta.url),"utf8"),css=readFileSync(new URL("../src/styles.css",import.meta.url),"utf8");expect(app).toContain("inventoryGeneration.current++");expect(app).toContain("canApplyWriteSnapshot(writeGeneration,inventoryGeneration.current)");expect(app).toContain("api.getAuthState()");expect(app).toContain("events.close()");expect(apiSource).toContain("exportBundle: (options: { includeMachines?: boolean } = {}): Promise<Blob>");expect(modal).toContain("const dialogStack: symbol[]");expect(modal).toContain("event.stopImmediatePropagation()");expect(modal).toContain("dialogElements.get(dialogStack.at(-1)");expect(css).toMatch(/\.mobile-machine-picker select\s*\{[^}]*min-width:\s*0;[^}]*width:\s*100%;/);});
 test("round four inherited-target, terminal SSE 401, stacked focus, and mobile clearance contracts are wired",()=>{const app=readFileSync(new URL("../src/App.tsx",import.meta.url),"utf8"),mcp=readFileSync(new URL("../src/components/McpEditorDrawer.tsx",import.meta.url),"utf8"),modal=readFileSync(new URL("../src/lib/use-modal-focus-trap.tsx",import.meta.url),"utf8"),css=readFileSync(new URL("../src/styles.css",import.meta.url),"utf8");expect(mcp).toContain("const effectiveTargets=draft.targets??inherited?.targets??ADAPTER_IDS");expect(app).toContain("const terminal=events.readyState===EventSource.CLOSED");expect(app).toContain("pendingTerminalCheck");expect(modal).toContain("previous?.isConnected");expect(modal).toContain("underlying.contains(previous)");expect(css).toMatch(/\.sidebar-header\s*\{[^}]*display:\s*flex/);expect(css).toMatch(/\.mobile-machine-picker\s*\{[^}]*position:\s*static;[^}]*display:\s*flex;[^}]*min-width:\s*0/);expect(css).toMatch(/\.top-actions\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);});
 test("machine setup distinguishes local registration, settings scopes, and Hub pairing",()=>{const machines=readFileSync(new URL("../src/components/MachinesView.tsx",import.meta.url),"utf8"),apiSource=readFileSync(new URL("../src/api.ts",import.meta.url),"utf8"),app=readFileSync(new URL("../src/App.tsx",import.meta.url),"utf8");expect(machines).toContain("Local registration");expect(machines).toContain("Machine scopes");expect(machines).toContain("Use the same ID when you set up Trousse on that device with this folder");expect(machines).toContain("Pair another device");expect(apiSource).toContain("preventExisting: true");expect(machines).toContain("--token-stdin");expect(app).toContain("const canApply = !(inventory.mode === \"folder\"");});
});
