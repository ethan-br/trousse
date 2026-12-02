import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import {
  ID_PATTERN, atomicWriteFile, canonicalJsonString, computeStoreRevision, containRoot, decodeMachineLocalConfig, decodeScopeManifest, withStateLock,
  ADAPTER_REGISTRY, adoptItems, discoverTargets, exportBundle, importBundle, planMachine, applyPlan, rollbackApplication, runDoctor, runVerify,
  resolveScope, validateSkillFrontmatter, isPortableRelativePath,
} from "@trousse/core";
import type { EngineContext, ScopeManifest } from "@trousse/core";
import { authorizeOAuth, ensureVaultKey, makeLiveKeychain, makeVaultService, type VaultApi } from "@trousse/proxy";
import { serveEmbeddedAsset } from "./embedded-web";

export interface UiHubContext {
  readonly ownerAuthorized: (request: Request, modifying?: boolean) => boolean;
  readonly invokePeerRpc: (machineId: string, method: "plan" | "apply" | "rollback" | "doctor", input?: unknown) => Promise<unknown>;
  readonly broadcastStoreUpdated: () => Promise<void>;
  readonly subscribeEvents: (listener: (event: unknown) => void) => () => void;
  readonly listPeers?: () => readonly { machine_id: string; label: string; revoked_at: string | null; last_seen_at: string | null; applied_revision: string | null; drift_summary_json: string | null; online: number }[];
}
export interface UiServerOptions {
  readonly storeRoot: string; readonly stateDir: string; readonly machineId?: string; readonly mode?: "local" | "hub";
  readonly port?: number; readonly hostname?: string; readonly hub?: UiHubContext; readonly vault?: VaultApi;
  readonly publicOrigin?: string; readonly localMachine?: string;
}
type LocalSession = { token: string; csrf: string; expires: number };
const json = (body: unknown, status = 200, headers?: Record<string, string>) => Response.json(body, { status, headers });
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const validScope = (scope: string): boolean => scope === "shared" || /^machine:[a-z0-9][a-z0-9_-]{0,63}$/.test(scope);
const scopePath = (store: string, scope: string) => path.join(store, scope === "shared" ? "shared" : `machines/${scope.slice(8)}`);
const readJson = async (file: string, fallback: unknown = {}) => { try { return JSON.parse(await fs.readFile(file, "utf8")) as unknown; } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback; throw e; } };
const decodeUiManifest = (input: unknown): ScopeManifest => {
  const manifest = decodeScopeManifest(input);
  for (const [id, skill] of Object.entries(manifest.skills ?? {})) if (skill.path !== undefined && !isPortableRelativePath(skill.path)) throw new Error(`Invalid skill path for ${id}`);
  return manifest;
};
const uiPlan = (value: unknown, machineId: string, revision: string): unknown => {
  if (!value || typeof value !== "object") return value;
  const plan = value as { planDigest?: string; actions?: readonly { action?: string; id?: string; kind?: string; targetId?: string; path?: string; changedFields?: readonly string[] }[]; warnings?: readonly string[]; conflicts?: readonly string[]; revision?: string; machineId?: string };
  return { planDigest: plan.planDigest ?? "", revision: plan.revision ?? revision, machineId: plan.machineId ?? machineId,
    changes: (plan.actions ?? []).map(action => ({ kind: action.action === "create" ? "add" : action.action === "remove" ? "remove" : action.action === "update" ? "update" : "unchanged", itemId: action.id ?? "", itemType: action.kind, adapter: action.targetId, path: action.path, changedFields: action.changedFields?.filter(field => !/secret|token|authorization|password|credential|bearer/i.test(field)), beforePreview: "[redacted]", afterPreview: "[redacted]" })),
    warnings: (plan.warnings ?? []).map(message => ({ message })), conflicts: (plan.conflicts ?? []).map(message => ({ itemId: "", message })) };
};

export const createUiHandler = (options: UiServerOptions): ((request: Request) => Promise<Response | undefined>) => {
  const machineId = options.machineId ?? "default";
  if (!ID_PATTERN.test(machineId)) throw new Error("invalid machine id");
  const sessions = new Map<string, LocalSession>();
  const eventListeners = new Set<(event: unknown) => void>();
  const broadcast = async () => {
    const event = { type: "store_updated", revision: await computeStoreRevision(options.storeRoot, machineId) };
    if (options.hub) await options.hub.broadcastStoreUpdated();
    else for (const listener of eventListeners) listener(event);
  };
  const csrfByCookie = (request: Request): LocalSession | undefined => {
    const raw = request.headers.get("cookie")?.match(/(?:^|;\s*)trousse_ui=([^;]+)/)?.[1];
    const session = raw ? sessions.get(decodeURIComponent(raw)) : undefined;
    return session && session.expires > Date.now() ? session : undefined;
  };
  const csrfValid = (request: Request, session: LocalSession): boolean => {
    const supplied = request.headers.get("x-csrf-token") ?? "";
    const a = Buffer.from(supplied); const b = Buffer.from(session.csrf);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const vaultPath = path.join(options.storeRoot, "vault", "vault.enc.json");
  const keychain = makeLiveKeychain({ configDir: path.join(options.stateDir, "keychain") });
  const getVault = async (): Promise<{ api: VaultApi; revision: string; unlocked: boolean } | null> => {
    let key: string | undefined;
    try { key = await keychain.getVaultKey(); } catch { return null; }
    if (!key) return null;
    await (await containRoot(options.storeRoot)).assertContained(vaultPath);
    try { await fs.access(vaultPath); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { api: options.vault ?? makeVaultService(vaultPath, key), revision: "empty", unlocked: true }; throw e; }
    return { api: options.vault ?? makeVaultService(vaultPath, key), revision: hash(await fs.readFile(vaultPath)), unlocked: true };
  };
  const getContext = async (): Promise<EngineContext> => {
    const machineConfigPath = path.join(options.stateDir, "machine.json");
    await (await containRoot(options.stateDir)).assertContained(machineConfigPath);
    const rawConfig = await readJson(machineConfigPath, null);
    const config = rawConfig === null ? undefined : decodeMachineLocalConfig(rawConfig);
    const targets = config ? Object.entries(config.targets).map(([id, t]) => ({ id, ...t })) : await discoverTargets();
    return { storeRoot: options.storeRoot, stateDir: options.stateDir, machineId, targets, machineConfigPath };
  };
  const apiGate = async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url); const { pathname } = url;
    if (!pathname.startsWith("/api/")) return undefined;
    const mutating = !["GET", "HEAD", "OPTIONS"].includes(request.method);
    if (options.mode === "hub") {
      if (!options.hub?.ownerAuthorized(request, mutating)) return json({ code: "unauthorized", message: "Authentication required" }, 401);
    } else if (pathname !== "/api/auth/me" && pathname !== "/api/auth/login") {
      const session = csrfByCookie(request);
      if (!session) return json({ code: "unauthorized", message: "Authentication required" }, 401);
      if (mutating && !csrfValid(request, session)) return json({ code: "csrf_mismatch", message: "CSRF token mismatch" }, 403);
    }
    if (pathname === "/api/auth/me" && request.method === "GET") {
      if (options.mode === "hub") return json({ authenticated: true, mode: "hub" });
      let session = csrfByCookie(request); let headers: Record<string, string> | undefined;
      if (!session) { const token = randomBytes(32).toString("base64url"); session = { token, csrf: randomBytes(32).toString("base64url"), expires: Date.now() + 30 * 86400_000 }; sessions.set(token, session); headers = { "set-cookie": `trousse_ui=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` }; }
      return json({ authenticated: true, mode: "local", csrfToken: session.csrf }, 200, { ...headers, "x-trousse-csrf": session.csrf });
    }
    if (pathname === "/api/auth/login" && request.method === "POST") return json({ authenticated: true, mode: options.mode ?? "local" });
    if (pathname === "/api/auth/logout" && request.method === "POST") {
      const session = csrfByCookie(request); if (session) sessions.delete(session.token);
      return json({ ok: true }, 200, { "set-cookie": "trousse_ui=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" });
    }
    const context = await getContext();
    const revision = () => computeStoreRevision(options.storeRoot, machineId);
    const conditionalWrite = async <T>(expected: string | undefined, operation: () => Promise<T>): Promise<{ conflict?: string; value?: T }> => withStateLock(options.stateDir, async () => {
      const current = await revision(); if (expected !== current) return { conflict: current };
      return { value: await operation() };
    });
    if (pathname === "/api/inventory" && request.method === "GET") {
      const [scope, rev, targets, vault] = await Promise.all([resolveScope(options.storeRoot, machineId), revision(), context.targets ?? [], getVault()]);
      const sharedManifest = await readJson(path.join(options.storeRoot, "shared", "config.json")) as ScopeManifest;
      const peers = options.mode === "hub" ? options.hub?.listPeers?.() ?? [] : [];
      const peerIds = peers.map(peer => peer.machine_id);
      const machineManifests: Record<string, ScopeManifest> = {};
      const effective: Record<string, { skills: Record<string, { enabled: boolean; targets: readonly never[] }>; mcps: Record<string, { enabled: boolean; targets: readonly never[] }> }> = {};
      for (const peerId of peerIds) {
        if (!ID_PATTERN.test(peerId)) continue;
        const peerScope = await resolveScope(options.storeRoot, peerId);
        machineManifests[peerId] = await readJson(path.join(options.storeRoot, "machines", peerId, "config.json")) as ScopeManifest;
        effective[peerId] = { skills: Object.fromEntries(Object.entries(peerScope.skills).map(([id, value]) => [id, { enabled: value.enabled, targets: value.config.targets ?? [] }])) as Record<string, { enabled: boolean; targets: readonly never[] }>, mcps: Object.fromEntries(Object.entries(peerScope.mcps).map(([id, value]) => [id, { enabled: value.enabled, targets: value.config.targets ?? [] }])) as Record<string, { enabled: boolean; targets: readonly never[] }> };
      }
      if (options.mode !== "hub" || peerIds.length === 0) effective[machineId] = { skills: Object.fromEntries(Object.entries(scope.skills).map(([id, value]) => [id, { enabled: value.enabled, targets: value.config.targets ?? [] }])) as Record<string, { enabled: boolean; targets: readonly never[] }>, mcps: Object.fromEntries(Object.entries(scope.mcps).map(([id, value]) => [id, { enabled: value.enabled, targets: value.config.targets ?? [] }])) as Record<string, { enabled: boolean; targets: readonly never[] }> };
      const doctor = await runDoctor(context).catch(() => ({ findings: [] }));
      const diagnostics = doctor.findings;
      const machines = options.mode === "hub" ? peers.filter(peer => peer.revoked_at === null).map(peer => ({ id: peer.machine_id, name: peer.label, online: peer.online === 1, drifted: Boolean(peer.drift_summary_json), ...(peer.last_seen_at ? { lastSeen: peer.last_seen_at } : {}) })) : [{ id: machineId, name: machineId, online: true, drifted: false }];
      const localMachine = options.mode === "hub" ? peerIds[0] ?? machineId : machineId;
      const machineOnboardingNeeded = Object.values(machineManifests).every(m => !Object.keys(m.skills ?? {}).length && !Object.keys(m.mcps ?? {}).length);
      return json({ mode: options.mode === "hub" ? "hub" : "folder", localMachine, revision: rev, vaultRevision: vault?.revision ?? "empty", vaultUnlocked: Boolean(vault), machines, scopes: { shared: sharedManifest, machines: options.mode === "hub" ? machineManifests : { [machineId]: await readJson(path.join(options.storeRoot, "machines", machineId, "config.json")) as ScopeManifest } }, effective, targets: Object.fromEntries(targets.map(t => [t.id, t])), doctorSummary: { errors: diagnostics.filter(x => x.level === "error").length, warnings: diagnostics.filter(x => x.level === "warning").length }, onboardingNeeded: !(Object.keys(sharedManifest.skills ?? {}).length || Object.keys(sharedManifest.mcps ?? {}).length) && machineOnboardingNeeded });
    }
    if (pathname === "/api/events" && request.method === "GET") return thisEvents(request, (listener) => { eventListeners.add(listener); const unsubscribeHub = options.hub?.subscribeEvents(listener); return () => { eventListeners.delete(listener); unsubscribeHub?.(); }; });
    if (pathname === "/api/scopes/shared" || /^\/api\/scopes\/machine:[a-z0-9][a-z0-9_-]{0,63}$/.test(pathname)) {
      const scope = decodeURIComponent(pathname.slice("/api/scopes/".length)); if (!validScope(scope)) return json({ code: "invalid_scope", message: "Invalid scope" }, 400);
      if (request.method === "PUT") {
        const body = await request.json() as { manifest?: unknown; expectedRevision?: string };
        let manifest; try { manifest = decodeUiManifest(body.manifest); } catch (e) { return json({ code: "invalid_manifest", message: e instanceof Error ? e.message : "Invalid manifest" }, 400); }
        const target = path.join(scopePath(options.storeRoot, scope), "config.json"); const write = await conditionalWrite(body.expectedRevision, async () => { await (await containRoot(options.storeRoot)).assertContained(target); await atomicWriteFile(target, canonicalJsonString(manifest)); return revision(); });
        if (write.conflict) return json({ code: "revision_conflict", revision: write.conflict }, 409);
        await broadcast(); return json({ revision: await revision() });
      }
    }
    const skillGet = /^\/api\/skills\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (skillGet && request.method === "GET") {
      const scope = decodeURIComponent(skillGet[1]!); const id = decodeURIComponent(skillGet[2]!); if (!validScope(scope) || !ID_PATTERN.test(id)) return json({ message: "Invalid scope or item id" }, 400);
      const base = path.join(scopePath(options.storeRoot, scope), "skills", id); const guard = await containRoot(options.storeRoot); await guard.assertContained(base);
      let skillMd = ""; try { const skillPath = path.join(base, "SKILL.md"); await guard.assertContained(skillPath); skillMd = await fs.readFile(skillPath, "utf8"); } catch {}
      const files: string[] = []; try { for (const entry of await fs.readdir(base)) if (entry !== "SKILL.md") files.push(entry); } catch {}
      return json({ skillMd, files });
    }
    const saveSkill = /^\/api\/scopes\/([^/]+)\/skills\/([^/]+)$/.exec(pathname);
    if (saveSkill && request.method === "PUT") {
      const scope = decodeURIComponent(saveSkill[1]!); const id = decodeURIComponent(saveSkill[2]!); if (!validScope(scope) || !ID_PATTERN.test(id)) return json({ message: "Invalid scope or item id" }, 400);
      const body = await request.json() as { spec?: unknown; markdown?: unknown; expectedRevision?: string };
      if (!body.spec || typeof body.spec !== "object" || typeof body.markdown !== "string") return json({ message: "Invalid skill" }, 400);
      const markdown = body.markdown; const spec = body.spec;
      try { validateSkillFrontmatter(markdown, "SKILL.md"); } catch (e) { return json({ message: e instanceof Error ? e.message : "Invalid frontmatter" }, 400); }
      const manifestFile = path.join(scopePath(options.storeRoot, scope), "config.json"); const guard = await containRoot(options.storeRoot); const dir = path.join(scopePath(options.storeRoot, scope), "skills", id); const md = path.join(dir, "SKILL.md");
      const write = await conditionalWrite(body.expectedRevision, async () => { const manifest = decodeUiManifest(await readJson(manifestFile)); const next = { ...manifest, skills: { ...(manifest.skills ?? {}), [id]: spec } }; await guard.assertContained(manifestFile); await guard.assertContained(md); await fs.mkdir(dir, { recursive: true }); await atomicWriteFile(md, markdown); await atomicWriteFile(manifestFile, canonicalJsonString(decodeUiManifest(next))); return revision(); });
      if (write.conflict) return json({ code: "revision_conflict", revision: write.conflict }, 409); await broadcast(); return json({ revision: await revision() });
    }
    const reset = /^\/api\/scopes\/([^/]+)\/(skills|mcps)\/([^/]+)\/reset$/.exec(pathname);
    if (reset && request.method === "PUT") {
      const scope = decodeURIComponent(reset[1]!); const kind = reset[2]!; const id = decodeURIComponent(reset[3]!); if (!validScope(scope) || !ID_PATTERN.test(id)) return json({ message: "Invalid scope or item id" }, 400);
      const body = await request.json() as { expectedRevision?: string }; const file = path.join(scopePath(options.storeRoot, scope), "config.json");
      const write = await conditionalWrite(body.expectedRevision, async () => { const manifest = decodeUiManifest(await readJson(file)); const items = { ...(manifest[kind as "skills" | "mcps"] ?? {}) }; delete items[id]; const next = { ...manifest, [kind]: items }; await (await containRoot(options.storeRoot)).assertContained(file); await atomicWriteFile(file, canonicalJsonString(decodeUiManifest(next))); return revision(); });
      if (write.conflict) return json({ code: "revision_conflict", revision: write.conflict }, 409); await broadcast(); return json({ revision: await revision() });
    }
    if (pathname === "/api/skills/import-folder" && request.method === "POST") {
      const body = await request.json() as { scope?: string; path?: string; id?: string };
      if (!body.scope || !validScope(body.scope) || !body.path || !path.isAbsolute(body.path) || (body.id !== undefined && !ID_PATTERN.test(body.id))) return json({ message: "Invalid import path or scope" }, 400);
      const source = await containRoot(body.path); const markdown = await fs.readFile(path.join(source.root, "SKILL.md"), "utf8");
      let fields; try { fields = validateSkillFrontmatter(markdown, body.path); } catch (e) { return json({ message: e instanceof Error ? e.message : "Invalid SKILL.md" }, 400); }
      const id = body.id ?? (typeof fields.name === "string" ? fields.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) : ""); if (!ID_PATTERN.test(id)) return json({ message: "Skill frontmatter name does not produce a valid id" }, 400);
      const destination = path.join(scopePath(options.storeRoot, body.scope), "skills", id); const guard = await containRoot(options.storeRoot); await guard.assertContained(destination);
      await fs.mkdir(destination, { recursive: true });
      const copy = async (dir: string, rel = "") => { for (const entry of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) { const name = rel ? `${rel}/${entry.name}` : entry.name; if (!isPortableRelativePath(name)) throw new Error("Nonportable skill file path"); const src = path.join(dir, ...name.split("/")); const dst = path.join(destination, ...name.split("/")); await guard.assertContained(dst); if (entry.isDirectory()) { await fs.mkdir(dst, { recursive: true }); await copy(dir, name); } else if (entry.isFile()) await atomicWriteFile(dst, await fs.readFile(src)); else throw new Error("Unsupported skill file"); } };
      await copy(source.root); const manifestFile = path.join(scopePath(options.storeRoot, body.scope), "config.json"); const manifest = decodeScopeManifest(await readJson(manifestFile)); const skills = { ...(manifest.skills ?? {}), [id]: { enabled: true, path: `skills/${id}` } }; await atomicWriteFile(manifestFile, canonicalJsonString(decodeScopeManifest({ ...manifest, skills }))); await broadcast(); return json({ id, revision: await revision() });
    }
    if (pathname === "/api/bundle/export" && request.method === "GET") {
      const temp = path.join(options.stateDir, `export-${randomBytes(8).toString("hex")}.json`); await (await containRoot(options.stateDir)).assertContained(temp); await exportBundle(options.storeRoot, temp); const bytes = await fs.readFile(temp); await fs.rm(temp, { force: true }); return new Response(bytes, { headers: { "content-type": "application/json", "content-disposition": "attachment; filename=trousse-bundle.json" } });
    }
    if (pathname === "/api/bundle/import" && request.method === "POST") {
      const body = await request.json() as { bundle?: unknown; overwrite?: boolean }; const file = path.join(options.stateDir, `import-${randomBytes(8).toString("hex")}.json`); await (await containRoot(options.stateDir)).assertContained(file); await fs.mkdir(options.stateDir, { recursive: true }); await atomicWriteFile(file, JSON.stringify(body.bundle ?? body), 0o600);
      try { const result = await importBundle(options.storeRoot, file, { overwrite: body.overwrite === true }); await broadcast(); return json(result); } finally { await fs.rm(file, { force: true }); }
    }
    if (pathname === "/api/plan" && request.method === "POST") {
      const body = await request.json().catch(() => ({})) as { machineId?: string };
      if (options.mode === "hub" && body.machineId && body.machineId !== machineId) { const rpc = await options.hub!.invokePeerRpc(body.machineId, "plan", {}); return json(uiPlan((rpc as { result?: unknown })?.result ?? rpc, body.machineId, await revision())); }
      const result = await planMachine(context);
      return json(uiPlan(result, machineId, await revision()));
    }
    if (pathname === "/api/apply" && request.method === "POST") {
      const body = await request.json() as { machineId?: string; expectedPlanDigest?: string; force?: boolean };
      if (typeof body.expectedPlanDigest !== "string" && body.force !== true) return json({ code: "plan_digest_required", message: "expectedPlanDigest is required" }, 400);
      if (options.mode === "hub" && body.machineId && body.machineId !== machineId) { const rpc = await options.hub!.invokePeerRpc(body.machineId, "apply", { expectedPlanDigest: body.expectedPlanDigest, force: body.force }); const result = (rpc as { result?: { applicationId?: string; plan?: { planDigest?: string; actions?: readonly unknown[] } } })?.result; return json({ id: result?.applicationId ?? "", appliedAt: new Date().toISOString(), planDigest: result?.plan?.planDigest ?? body.expectedPlanDigest, summary: `${result?.plan?.actions?.length ?? 0} changes` }); }
      const plan = await planMachine(context); if (body.expectedPlanDigest && body.expectedPlanDigest !== plan.planDigest && !body.force) return json({ code: "plan_digest_mismatch", message: "Plan changed; review it before applying" }, 409);
      const result = await applyPlan(context, { expectedPlanDigest: body.force ? undefined : body.expectedPlanDigest, force: body.force }); await broadcast(); return json({ id: result.applicationId, appliedAt: new Date().toISOString(), planDigest: result.plan.planDigest, summary: `${result.plan.actions.length} changes` });
    }
    if (pathname === "/api/history" && request.method === "GET") {
      const dir = path.join(options.stateDir, "backups"); const applications: unknown[] = [];
      try { const guard = await containRoot(options.stateDir); for (const file of await fs.readdir(dir)) { if (!file.endsWith(".json")) continue; try { const journalPath = path.join(dir, file); await guard.assertContained(journalPath); const journal = await readJson(journalPath); if (journal && typeof journal === "object") { const raw = journal as { applicationId?: string; status?: string; createdAt?: string }; if (raw.status === "applied" || raw.status === "rolled-back") applications.push({ id: raw.applicationId ?? file.slice(0, -5), machineId, appliedAt: raw.createdAt ?? "", planDigest: "", summary: raw.status === "applied" ? "Application" : "Rolled back" }); } } catch {} } } catch {}
      return json({ applications });
    }
    if (pathname === "/api/rollback" && request.method === "POST") {
      const body = await request.json() as { applicationId?: string; machineId?: string }; if (options.mode === "hub" && body.machineId && body.machineId !== machineId) { const rpc = await options.hub!.invokePeerRpc(body.machineId, "rollback", { applicationId: body.applicationId }); return json((rpc as { result?: unknown })?.result ?? rpc); }
      if (typeof body.applicationId !== "string") return json({ message: "applicationId is required" }, 400); await rollbackApplication(context, body.applicationId); await broadcast(); return json({ applicationId: body.applicationId, rolledBack: true });
    }
    if (pathname === "/api/discover" && request.method === "POST") {
      const targets = await discoverTargets(); const scope = await resolveScope(options.storeRoot, machineId);
      const harnesses = targets.map(t => ({ id: t.adapter ?? t.id, name: t.id, path: t.config, available: true }));
      const skills: { id: string; name: string; harness: import("@trousse/core").AdapterId; path: string; adopted: boolean }[] = [];
      const mcps: { id: string; name: string; harness: import("@trousse/core").AdapterId; path: string; adopted: boolean }[] = [];
      for (const target of targets) {
        const adapterId = target.adapter ?? target.id as keyof typeof ADAPTER_REGISTRY; const adapter = ADAPTER_REGISTRY[adapterId]; if (!adapter) continue;
        let document; try { document = await adapter.readDocument(target.config); } catch { document = undefined; }
        for (const entry of document?.readEntries() ?? []) mcps.push({ id: entry.id, name: entry.id, harness: adapter.id, path: target.config, adopted: Boolean(scope.mcps[entry.id]) });
        let dirs: string[] = []; try { dirs = await fs.readdir(target.skills); } catch {}
        for (const id of dirs) { if (!ID_PATTERN.test(id)) continue; const skillFile = path.join(target.skills, id, "SKILL.md"); try { const md = await fs.readFile(skillFile, "utf8"); const frontmatter = validateSkillFrontmatter(md, skillFile); skills.push({ id, name: String(frontmatter.name), harness: adapter.id, path: skillFile, adopted: Boolean(scope.skills[id]) }); } catch {} }
      }
      return json({ harnesses, skills, mcps });
    }
    if (pathname === "/api/adopt" && request.method === "POST") {
      const body = await request.json() as { items?: readonly { id: string; kind: "skill" | "mcp"; harness: string; scope: string }[] };
      if ((body.items ?? []).some(item => !ID_PATTERN.test(item.id) || !validScope(item.scope) || !["skill", "mcp"].includes(item.kind) || (item.scope.startsWith("machine:") && item.scope !== `machine:${machineId}`))) return json({ message: "Invalid adoption item" }, 400);
      const groups = new Map<string, { scope: "shared" | "machine"; harness: string; ids: string[] }>();
      for (const item of body.items ?? []) { const scope = item.scope === "shared" ? "shared" : "machine"; const key = `${scope}\0${item.harness}`; const group = groups.get(key) ?? { scope, harness: item.harness, ids: [] }; group.ids.push(item.id); groups.set(key, group); }
      const adopted: string[] = []; const skipped: string[] = [];
      for (const group of groups.values()) { const result = await adoptItems(context, { ids: group.ids, scope: group.scope, targets: [group.harness] }); adopted.push(...result.adopted); skipped.push(...result.skipped); }
      await broadcast(); return json({ adopted, skipped });
    }
    if (pathname === "/api/doctor" && request.method === "GET") {
      const requestedMachine = url.searchParams.get("machineId");
      if (options.mode === "hub" && requestedMachine && requestedMachine !== machineId) { const rpc = await options.hub!.invokePeerRpc(requestedMachine, "doctor"); const result = (rpc as { result?: { findings?: readonly { level: string; message: string }[] } })?.result; return json({ diagnostics: (result?.findings ?? []).map(item => ({ severity: item.level, message: item.message })) }); }
      const result = await runDoctor(context); return json({ diagnostics: result.findings.map(x => ({ severity: x.level, message: x.message })) });
    }
    if (pathname === "/api/verify" && request.method === "POST") {
      const body = await request.json().catch(() => ({})) as { machineId?: string };
      if (options.mode === "hub" && body.machineId && body.machineId !== machineId) { const rpc = await options.hub!.invokePeerRpc(body.machineId, "doctor"); const result = (rpc as { result?: { findings?: readonly { level: string; message: string }[]; ok?: boolean } })?.result; const diagnostics = (result?.findings ?? []).map(item => ({ severity: item.level, message: item.message })); return json({ ok: result?.ok ?? false, diagnostics }); }
      const results = await runVerify(context); const diagnostics = results.map(x => ({ severity: x.status === "failed" ? "error" : "notice", message: `${x.targetId}: ${x.message}` })); return json({ ok: results.every(x => x.status !== "failed"), diagnostics });
    }
    if (pathname === "/api/vault/status" && request.method === "GET") {
      const vault = await getVault(); if (!vault) return json({ unlocked: false, revision: "empty", secrets: [], oauth: [] });
      if (vault.revision === "empty") return json({ unlocked: true, revision: "empty", secrets: [], oauth: [] });
      const [secrets, oauth] = await Promise.all([Effect.runPromise(vault.api.listSecretNames()), Effect.runPromise(vault.api.listOAuthMcps())]); return json({ unlocked: true, revision: vault.revision, secrets: secrets.map(name => ({ name })), oauth: oauth.map(mcpId => ({ mcpId, connected: true })) });
    }
    if (pathname === "/api/vault/secrets" && request.method === "POST") {
      const body = await request.json() as { name?: string; value?: string }; if (!body.name || !/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(body.name) || typeof body.value !== "string") return json({ message: "Invalid secret" }, 400);
      await (await containRoot(options.storeRoot)).assertContained(vaultPath); const key = await ensureVaultKey(keychain); const vault = options.vault ?? makeVaultService(vaultPath, key); await Effect.runPromise(vault.setSecret(body.name, body.value)); await broadcast(); return json({ name: body.name });
    }
    const deleteSecret = /^\/api\/vault\/secrets\/([^/]+)$/.exec(pathname);
    if (deleteSecret && request.method === "DELETE") {
      const name = decodeURIComponent(deleteSecret[1]!); if (!/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(name)) return json({ message: "Invalid secret name" }, 400); const vault = await getVault(); if (!vault) return json({ code: "vault_locked", message: "Vault is locked" }, 409); await Effect.runPromise(vault.api.deleteSecret(name)); await broadcast(); return json({ ok: true });
    }
    const authMcp = /^\/api\/auth\/mcp\/([^/]+)$/.exec(pathname);
    if (authMcp && request.method === "POST") {
      const id = decodeURIComponent(authMcp[1]!); if (!ID_PATTERN.test(id)) return json({ message: "Invalid MCP id" }, 400); const scope = await resolveScope(options.storeRoot, machineId); const mcp = scope.mcps[id]?.config; if (!mcp?.url || !mcp.oauth) return json({ mode: "native-fallback", instructions: "Configure native MCP authentication." }); await (await containRoot(options.storeRoot)).assertContained(vaultPath); const key = await ensureVaultKey(keychain); const vault = options.vault ?? makeVaultService(vaultPath, key); const result = await authorizeOAuth(id, mcp.oauth.resource ?? mcp.url, vault); return json("status" in result ? { mode: "native-fallback", instructions: result.hints.join(" ") } : { mode: "oauth" });
    }
    return json({ code: "not_found", message: "Not found" }, 404);
  };
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) { try { return await apiGate(request); } catch (error) { return json({ code: "request_failed", message: error instanceof Error ? error.message : "Request failed" }, 400); } }
    if (request.method === "GET") {
      const asset = await serveEmbeddedAsset(url.pathname); if (asset) return asset;
      if (!url.pathname.includes(".")) return await serveEmbeddedAsset("/index.html") ?? new Response("Not found", { status: 404 });
    }
    return undefined;
  };
};

const thisEvents = (request: Request, subscribe: (listener: (event: unknown) => void) => () => void): Response => {
  const encoder = new TextEncoder(); let unsubscribe = () => {}; let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    const push = (event: unknown) => { try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); } catch {} };
    controller.enqueue(encoder.encode(": connected\n\n"));
    unsubscribe = subscribe(push);
    heartbeat = setInterval(() => { try { controller.enqueue(encoder.encode(": heartbeat\n\n")); } catch {} }, 10_000);
    request.signal.addEventListener("abort", () => { clearInterval(heartbeat); unsubscribe(); try { controller.close(); } catch {} }, { once: true });
  }, cancel() { if (heartbeat) clearInterval(heartbeat); unsubscribe(); } });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
};

export const startLocalUiServer = async (options: UiServerOptions): Promise<ReturnType<typeof Bun.serve>> => {
  const hostname = options.mode === "hub" ? options.hostname ?? "0.0.0.0" : "127.0.0.1";
  const handler = createUiHandler(options);
  const server = Bun.serve({ hostname, port: options.port ?? 3141, idleTimeout: 255, fetch: async (request, serverRef) => {
    const host = request.headers.get("host") ?? ""; const port = serverRef.port ?? options.port ?? 3141;
    const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
    if (options.mode !== "hub") {
      if (!allowedHosts.includes(host.toLowerCase())) return json({ message: "Invalid host" }, 403);
      const origin = request.headers.get("origin"); if (origin !== null) { try { const parsed = new URL(origin); if (!allowedHosts.includes(parsed.host.toLowerCase()) || !["http:", "https:"].includes(parsed.protocol)) return json({ message: "Invalid origin" }, 403); } catch { return json({ message: "Invalid origin" }, 403); } }
    }
    return await handler(request);
  }, websocket: { open() {}, message() {}, close() {} } });
  return server;
};
