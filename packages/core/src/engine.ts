import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ConflictError, LockError, StorageError, SyncConflictError, ValidationError } from "./errors";
import { resolveScope } from "./resolver";
import { ADAPTER_REGISTRY, detectInstalledAdapters, detectShadowMcps, discoverTargets, grokPathIdentity, isProviderDefaultMcp, resolveExecutableOnPath, resolveGrokExecutable, resolveGrokHome, type AdapterTarget, type HarnessAdapter } from "./adapters";
import { DAEMON_ENDPOINT_MISMATCH, DAEMON_PROXY_WARNING, isTrousseManagedNative, shouldProxyMcp, unmanagedEnvRefs, wiredMcpConfig } from "./mcp-wire";
import { ensureProxyEndpoint, localDaemonStatus, readProxyEndpoint, type ProxyEndpoint } from "./proxy-state";
import {
  decodeBackupJournal, decodeOwnershipState, type OwnershipState,
  type OwnershipEntry, type AdapterId,
} from "./schema";
import { decodeMachineLocalConfig, decodeScopeManifest, ID_PATTERN, TARGET_ID_PATTERN, type McpConfig, type ScopeManifest, type SkillConfig } from "./schema";
import {
  atomicWriteFile, canonicalJsonString, canonicalizePath, containRoot, detectSyncConflicts, isPortableRelativePath, restoreSnapshot,
  sha256Hex, snapshotPath, type PathSnapshot,
} from "./storage";

export interface EngineContext {
  readonly storeRoot: string;
  readonly stateDir: string;
  readonly machineId: string;
  /** The machine user's home, which may differ from a daemon's HOME. */
  readonly homeDir?: string;
  /** Runtime environment override, primarily for callers that manage a separate machine environment. */
  readonly env?: NodeJS.ProcessEnv;
  readonly targets?: readonly AdapterTarget[];
  readonly machineConfigPath?: string;
  readonly backupRetention?: number;
  /** Command written for vault-backed stdio MCPs. Defaults to `trousse` on PATH. */
  readonly trousseExecutable?: string;
}

export interface PlanAction {
  readonly kind: "skill" | "mcp";
  readonly id: string;
  readonly targetId: string;
  readonly action: "create" | "update" | "remove" | "unchanged";
  readonly path: string;
  readonly changedFields?: readonly string[];
  readonly beforeHash?: string;
  readonly afterHash?: string;
}

export interface PlanResult {
  readonly actions: readonly PlanAction[];
  readonly conflicts: readonly string[];
  readonly warnings: readonly string[];
  readonly planDigest: string;
  readonly preimageDigests: Readonly<Record<string, string | null>>;
}

interface PlanInternals {
  readonly config: ReadonlyMap<string, string>;
  readonly skills: ReadonlyMap<string, PathSnapshot | null>;
  readonly preimages: ReadonlyMap<string, PathSnapshot | null>;
  readonly ownership: readonly OwnershipEntry[];
  readonly targets: readonly AdapterTarget[];
}

/** Rendered configs stay off the public plan object so a proxy token cannot leak through enumeration. */
const planInternals = new WeakMap<PlanResult, PlanInternals>();

interface JournalV1 {
  readonly version: 1;
  readonly applicationId: string;
  readonly status: "prepared" | "applied" | "rolling-back" | "rolled-back";
  readonly createdAt: string;
  readonly roots: readonly string[];
  readonly changes: readonly { readonly path: string; readonly backupPath: string; readonly before: PathSnapshot | null; readonly after: PathSnapshot | null; readonly afterHash: string | null }[];
}

const now = (): string => new Date().toISOString();
const textHash = (value: string | null): string | undefined => value === null ? undefined : sha256Hex(value);
const readJson = async (filePath: string): Promise<unknown> => {
  try { return JSON.parse(await fs.readFile(filePath, "utf8")) as unknown; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

const readOwnershipCaptured = async (stateDir: string): Promise<{ readonly ownership: OwnershipState; readonly snapshot: PathSnapshot | null }> => {
  const filePath = path.join(stateDir, "ownership.json");
  await (await containRoot(stateDir)).assertContained(filePath);
  const snapshot = await snapshotPath(filePath);
  const value = snapshot?.kind === "file" ? JSON.parse(Buffer.from(snapshot.bytes, "base64").toString("utf8")) as unknown : undefined;
  return { ownership: value === undefined ? { version: 1, entries: [] } : decodeOwnershipState(value), snapshot };
};
const writeJson = async (filePath: string, value: unknown): Promise<void> =>
  atomicWriteFile(filePath, canonicalJsonString(value), 0o600);

export const acquireStateLock = async (stateDir: string): Promise<() => Promise<void>> => {
  await fs.mkdir(stateDir, { recursive: true });
  const resolved = path.resolve(stateDir, ".lock");
  const realDir = await fs.realpath(path.dirname(resolved));
  const canonicalLock = path.join(realDir, path.basename(resolved));
  const createAtomicExclusiveFile = async (targetPath: string, token: string): Promise<{ dev: number; ino: number }> => {
    const tempPath = path.join(path.dirname(targetPath), `.lock-${randomUUID()}.tmp`);
    const handle = await fs.open(tempPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    try { await handle.writeFile(canonicalJsonString({ pid: process.pid, token, createdAt: Date.now() })); await handle.sync(); }
    finally { await handle.close(); }
    try { await fs.link(tempPath, targetPath); return await fs.stat(targetPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
      throw new StorageError({ message: "atomic hard-link lock creation is unavailable", path: targetPath });
    }
    finally { await fs.rm(tempPath, { force: true }); }
  };
  const isDeadOwnerLock = (raw: string): boolean => {
    try {
      const lock = JSON.parse(raw) as { pid?: unknown; token?: unknown };
      if (typeof lock.pid !== "number" || !Number.isInteger(lock.pid) || lock.pid <= 0 || typeof lock.token !== "string") return false;
      try { process.kill(lock.pid, 0); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    } catch { return false; }
  };
  const tryReclaimStaleFile = async (rootLock: string, targetPath: string, depth: number): Promise<void> => {
    let raw: string;
    try { raw = await fs.readFile(targetPath, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (!isDeadOwnerLock(raw)) throw new LockError({ message: "another Trousse operation holds the state lock", lockPath: rootLock });
    const guardPath = `${rootLock}.r${depth}-${sha256Hex(raw).slice(0, 16)}`;
    const guardToken = randomBytes(16).toString("hex");
    let guardIdentity: { dev: number; ino: number };
    try { guardIdentity = await createAtomicExclusiveFile(guardPath, guardToken); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (depth >= 4) throw new LockError({ message: "stale lock reclamation is already in progress", lockPath: rootLock });
      await tryReclaimStaleFile(rootLock, guardPath, depth + 1);
      return;
    }
    try {
      let currentRaw: string;
      try { currentRaw = await fs.readFile(targetPath, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      if (currentRaw !== raw || !isDeadOwnerLock(currentRaw)) return;
      await fs.unlink(targetPath).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    } finally {
      try {
        const guardRaw = await fs.readFile(guardPath, "utf8");
        const guardData = JSON.parse(guardRaw) as { token?: unknown };
        const current = await fs.stat(guardPath);
        if (guardData.token === guardToken && current.dev === guardIdentity.dev && current.ino === guardIdentity.ino) await fs.unlink(guardPath);
      } catch { /* Another reclaimer already removed it. */ }
    }
  };
  const token = randomBytes(16).toString("hex");
  let identity: { dev: number; ino: number } | undefined;
  for (let attempt = 0; attempt < 6 && identity === undefined; attempt++) {
    try { identity = await createAtomicExclusiveFile(canonicalLock, token); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await tryReclaimStaleFile(canonicalLock, canonicalLock, 0);
    }
  }
  if (!identity) throw new LockError({ message: "another Trousse operation holds the state lock", lockPath: canonicalLock });
  return async () => {
    try {
      const raw = await fs.readFile(canonicalLock, "utf8");
      const parsed = JSON.parse(raw) as { token?: unknown };
      const current = await fs.stat(canonicalLock);
      if (parsed.token === token && current.dev === identity.dev && current.ino === identity.ino) await fs.unlink(canonicalLock);
    } catch { /* Already reclaimed. */ }
  };
};

export const withStateLock = async <A>(stateDir: string, operation: () => Promise<A>): Promise<A> => {
  const release = await acquireStateLock(stateDir);
  try { return await operation(); } finally { await release(); }
};

const defaultTargets = async (ctx: EngineContext, capturedMachine?: PathSnapshot | null): Promise<readonly AdapterTarget[]> => {
  const machinePath = ctx.machineConfigPath ?? path.join(ctx.stateDir, "machine.json");
  await (await containRoot(path.dirname(machinePath))).assertContained(machinePath);
  const machineSnapshot = capturedMachine !== undefined ? capturedMachine : await snapshotPath(machinePath);
  const raw = machineSnapshot?.kind === "file" ? JSON.parse(Buffer.from(machineSnapshot.bytes, "base64").toString("utf8")) as unknown : undefined;
  if (raw === undefined) return ctx.targets ?? [];
  const config = decodeMachineLocalConfig(raw);
  return Object.entries(config.targets).map(([id, target]) => ({ id, ...target }));
};

const homeFromTarget = (target: AdapterTarget): string | undefined => {
  const adapterId = target.adapter ?? target.id as AdapterId;
  const config = path.resolve(target.config);
  const parent = path.dirname(config);
  if (adapterId === "claude-code" && path.basename(config) === ".claude.json") return parent;
  if (adapterId === "codex" && path.basename(config) === "config.toml" && path.basename(parent) === ".codex") return path.dirname(parent);
  if (adapterId === "cursor" && path.basename(config) === "mcp.json" && path.basename(parent) === ".cursor") return path.dirname(parent);
  if (adapterId === "grok" && path.basename(config) === "config.toml" && path.basename(parent) === ".grok") return path.dirname(parent);
  if (adapterId === "opencode" && path.basename(config) === "opencode.json" && path.basename(parent) === "opencode" && path.basename(path.dirname(parent)) === ".config") return path.dirname(path.dirname(parent));
  if (adapterId === "antigravity" && path.basename(config) === "mcp_config.json" && path.basename(parent) === "config" && path.basename(path.dirname(parent)) === ".gemini") return path.dirname(path.dirname(parent));
  if (adapterId === "antigravity" && target.id.startsWith("t3-antigravity-")) {
    const marker = `${path.sep}.t3${path.sep}userdata${path.sep}providers${path.sep}antigravity${path.sep}`;
    const index = config.indexOf(marker);
    if (index >= 0) return config.slice(0, index) || path.parse(config).root;
  }
  return undefined;
};

const machineHome = (ctx: EngineContext, targets: readonly AdapterTarget[]): string | undefined => {
  if (ctx.homeDir) return ctx.homeDir;
  const configuredHome = targets.map(homeFromTarget).find((home): home is string => home !== undefined);
  return configuredHome ?? (ctx.env ?? process.env)[process.platform === "win32" ? "USERPROFILE" : "HOME"];
};

const hasTargetProfile = async (target: AdapterTarget): Promise<boolean> =>
  (await fs.stat(target.config).then((stat) => stat.isFile(), () => false))
  || (await fs.stat(target.skills).then((stat) => stat.isDirectory(), () => false));

const isInstalledTarget = async (target: AdapterTarget, installed: ReadonlySet<AdapterId>): Promise<boolean> => {
  const adapter = target.adapter ?? target.id as AdapterId;
  if (adapter === "antigravity" && target.id.startsWith("t3-antigravity-")) return hasTargetProfile(target);
  return installed.has(adapter) || ((adapter === "antigravity" || adapter === "grok") && await hasTargetProfile(target));
};

const inspectionTargets = async (ctx: EngineContext, configured: readonly AdapterTarget[], options: { installedAdapters?: ReadonlySet<AdapterId>; sourcesOnly?: boolean } = {}): Promise<readonly AdapterTarget[]> => {
  const env = ctx.env ?? process.env;
  const homeDir = machineHome(ctx, configured);
  const configuredIds = new Set(configured.map(target => target.id));
  const configuredAdapters = new Set(configured.map(target => target.adapter ?? target.id));
  const discovered = await discoverTargets({ homeDir, env, ...options });
  const profilePath = async (target: AdapterTarget) => {
    if (target.adapter === "grok") return grokPathIdentity(target.config, homeDir);
    const config = await canonicalizePath(target.config).catch(() => path.resolve(target.config));
    return process.platform === "win32" ? config.toLowerCase() : config;
  };
  const mappedProfiles = new Map<string, Set<string>>();
  const additions: AdapterTarget[] = [];
  for (const target of discovered) {
    if (configuredIds.has(target.id)) continue;
    const adapter = target.adapter ?? target.id;
    if (!configuredAdapters.has(adapter)) {
      additions.push(target);
    } else if (adapter === "grok" || (adapter === "antigravity" && target.id.startsWith("t3-antigravity-"))) {
      let paths = mappedProfiles.get(adapter);
      if (!paths) {
        const mappings = configured.filter(mapping => (mapping.adapter ?? mapping.id) === adapter);
        paths = new Set(await Promise.all(mappings.map(profilePath)));
        mappedProfiles.set(adapter, paths);
      }
      if (!paths.has(await profilePath(target))) additions.push(target);
    }
  }
  return [...configured, ...additions];
};

export const listAdoptionTargets = async (ctx: EngineContext): Promise<readonly AdapterTarget[]> =>
  inspectionTargets(ctx, await defaultTargets(ctx), { sourcesOnly: true });

const planMachineUnlocked = async (ctx: EngineContext): Promise<PlanResult> => {
  const syncConflicts = await detectSyncConflicts(ctx.storeRoot);
  if (syncConflicts.length > 0) throw new SyncConflictError({ message: "resolve sync conflicts before planning", files: syncConflicts });
  const scope = await resolveScope(ctx.storeRoot, ctx.machineId);
  const actions: PlanAction[] = [];
  const conflicts: string[] = [];
  const warnings: string[] = [];
  const desired = new Set<string>();
  const desiredPhysicalSkills = new Set<string>();
  const claimedPhysicalSkills = new Set<string>();
  const snapshots = new Map<string, PathSnapshot | null>();
  const capture = async (filePath: string): Promise<PathSnapshot | null> => {
    if (!snapshots.has(filePath)) snapshots.set(filePath, await snapshotPath(filePath));
    return snapshots.get(filePath) ?? null;
  };
  const machinePath = ctx.machineConfigPath ?? path.join(ctx.stateDir, "machine.json");
  const capturedMachine = await capture(machinePath);
  const targets = await defaultTargets(ctx, capturedMachine);
  const installedAdapters = await detectInstalledAdapters({ env: ctx.env });
  const ownershipPath = path.join(ctx.stateDir, "ownership.json");
  const ownershipSnapshot = await capture(ownershipPath);
  const ownershipValue = ownershipSnapshot?.kind === "file" ? JSON.parse(Buffer.from(ownershipSnapshot.bytes, "base64").toString("utf8")) as unknown : undefined;
  const ownership = ownershipValue === undefined ? { version: 1 as const, entries: [] } : decodeOwnershipState(ownershipValue);
  const documents = new Map<string, { readEntries: () => readonly { id: string; value: Readonly<Record<string, unknown>> }[]; setEntry: (id: string, value: Readonly<Record<string, unknown>>) => void; removeEntry: (id: string) => void; render: () => string }>();
  const documentsByPath = new Map<string, { readEntries: () => readonly { id: string; value: Readonly<Record<string, unknown>> }[]; setEntry: (id: string, value: Readonly<Record<string, unknown>>) => void; removeEntry: (id: string) => void; render: () => string }>();
  const adapterByPhysicalConfig = new Map<string, AdapterId>();
  const adapterByConfigInode = new Map<string, AdapterId>();
  const desiredTrees = new Map<string, PathSnapshot | null>();
  const sourceTrees = new Map<string, PathSnapshot | null>();
  // Created only when a remote MCP needs the proxy. Reusing the file keeps the
  // plan digest identical when apply replans under the same state lock.
  let proxyEndpoint: ProxyEndpoint | undefined;
  const loadProxyEndpoint = async (): Promise<ProxyEndpoint> => {
    proxyEndpoint ??= await ensureProxyEndpoint(ctx.stateDir);
    return proxyEndpoint;
  };
  const encodeDesired = async (adapter: HarnessAdapter, id: string, spec: McpConfig): Promise<Readonly<Record<string, unknown>>> =>
    adapter.encodeMcp(id, await wiredMcpConfig(id, spec, adapter, ctx, loadProxyEndpoint));

  for (const target of targets) {
    const adapter = target.adapter ? ADAPTER_REGISTRY[target.adapter] : ADAPTER_REGISTRY[target.id as AdapterId];
    if (!adapter) { warnings.push(`Target ${target.id} has no recognized adapter.`); continue; }
    await (await containRoot(path.dirname(target.config))).assertContained(target.config);
    const physicalConfig = await canonicalizePath(target.config);
    const priorAdapter = adapterByPhysicalConfig.get(physicalConfig);
    if (priorAdapter !== undefined && priorAdapter !== adapter.id) {
      throw new ValidationError({ message: `incompatible adapters (${priorAdapter} and ${adapter.id}) share config file`, path: physicalConfig });
    }
    adapterByPhysicalConfig.set(physicalConfig, adapter.id);
    try {
      const stat = await fs.stat(physicalConfig);
      if (stat.ino !== 0) {
        const inodeKey = `${stat.dev}:${stat.ino}`;
        const priorInodeAdapter = adapterByConfigInode.get(inodeKey);
        if (priorInodeAdapter !== undefined && priorInodeAdapter !== adapter.id) {
          throw new ValidationError({ message: `incompatible adapters (${priorInodeAdapter} and ${adapter.id}) share config file`, path: physicalConfig });
        }
        adapterByConfigInode.set(inodeKey, adapter.id);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const configPreimage = await capture(physicalConfig);
    const documentKey = `${adapter.id}\0${physicalConfig}`;
    let native = documentsByPath.get(documentKey);
    if (!native) {
      native = await adapter.readDocument(physicalConfig);
      if (snapshotDigest(await snapshotPath(physicalConfig)) !== snapshotDigest(configPreimage)) throw new ConflictError({ message: `target config changed while planning: ${target.config}`, conflicts: [target.config] });
      documentsByPath.set(documentKey, native);
    }
    documents.set(target.id, native);
    const noticesEligible = await isInstalledTarget(target, installedAdapters);
    const nativeEntries = new Map(native.readEntries().map((entry) => [entry.id, entry]));
    const physicalSkillsRoot = await canonicalizePath(target.skills);
    for (const [id, skill] of Object.entries(scope.skills)) {
      if (!skill.enabled || (skill.config.targets && !skill.config.targets.includes(adapter.id))) continue;
      const destination = path.join(physicalSkillsRoot, id);
      desiredPhysicalSkills.add(destination);
      desired.add(`skill:${target.id}:${id}`);
      let owned: OwnershipEntry | undefined;
      for (const candidate of ownership.entries) {
        if (candidate.kind !== "skill" || candidate.id !== id || candidate.adapter !== adapter.id) continue;
        if (candidate.targetId === target.id || await canonicalizePath(candidate.path) === destination) { owned = candidate; break; }
      }
      if (owned && await canonicalizePath(owned.path) !== destination) conflicts.push(`target mapping changed; run trousse remap (${target.id}/${id})`);
      const current = await capture(destination);
      let desiredTree: PathSnapshot | null = null;
      if (skill.directory) {
        if (!sourceTrees.has(skill.directory)) sourceTrees.set(skill.directory, await snapshotPath(skill.directory));
        desiredTree = sourceTrees.get(skill.directory) ?? null;
      }
      desiredTrees.set(destination, desiredTree);
      const currentHash = skillSnapshotHash(current);
      const desiredHash = skillSnapshotHash(desiredTree);
      const action = current === null ? "create" : currentHash === desiredHash ? "unchanged" : "update";
      if (current && !owned && !claimedPhysicalSkills.has(destination)) conflicts.push(`unmanaged skill collision: ${target.id}/${id}`);
      if (owned && (!current || !matchesOwnedSkillHash(owned.sha256, current))) conflicts.push(`managed skill content edited or missing: ${target.id}/${id}`);
      actions.push({ kind: "skill", id, targetId: target.id, action, path: destination, beforeHash: currentHash, afterHash: desiredHash });
      claimedPhysicalSkills.add(destination);
    }
    for (const [id, mcp] of Object.entries(scope.mcps)) {
      const config = mcp.specs[adapter.id];
      if (!config) continue;
      const proxied = shouldProxyMcp(config, adapter);
      const nativeConfig = await encodeDesired(adapter, id, config);
      const current = nativeEntries.get(id);
      let owned: OwnershipEntry | undefined;
      for (const entry of ownership.entries) {
        if (entry.kind !== "mcp" || entry.id !== id || entry.adapter !== adapter.id) continue;
        if (entry.targetId === target.id || (entry.targetId === undefined && await canonicalizePath(entry.path) === physicalConfig)) { owned = entry; break; }
      }
      if (owned && await canonicalizePath(owned.path) !== physicalConfig) conflicts.push(`target mapping changed; run trousse remap (${target.id}/${id})`);
      const after = canonicalJsonString(nativeConfig);
      const before = current ? canonicalJsonString(current.value) : null;
      const action = before === null ? "create" : before === after ? "unchanged" : "update";
      desired.add(`mcp:${target.id}:${id}`);
      if (current && !owned) conflicts.push(`unmanaged MCP collision: ${target.id}/${id}`);
      if (owned && (!current || (owned.sha256 && owned.sha256 !== textHash(before)))) conflicts.push(`managed MCP content edited or missing: ${target.id}/${id}`);
      if (current && owned && before !== after) warnings.push(`Managed MCP ${target.id}/${id} differs from the desired configuration.`);
      actions.push({ kind: "mcp", id, targetId: target.id, action, path: physicalConfig,
        changedFields: current ? Object.keys(nativeConfig).filter((field) => JSON.stringify(current.value[field]) !== JSON.stringify(nativeConfig[field])) : Object.keys(nativeConfig),
        beforeHash: textHash(before), afterHash: textHash(after) });
      const nativeOAuth = config.auth === "oauth" || config.oauth?.mode === "native";
      if (noticesEligible && !proxied && nativeOAuth && !adapter.capabilities.supportsRemoteOAuth) warnings.push(`${adapter.displayName} does not support native OAuth for ${id}; use proxy-managed auth.`);
      const literalInterpolation = Object.values(config.env ?? {}).some((value) => /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(value));
      const unhandledRefs = unmanagedEnvRefs(config, adapter).length > 0 || (!proxied && Boolean(config.header_refs && Object.keys(config.header_refs).length > 0));
      if (noticesEligible && !adapter.capabilities.supportsEnvInterpolation && (unhandledRefs || literalInterpolation)) warnings.push(`${adapter.displayName} does not interpolate environment variables for ${id}; use proxy-managed auth or literal values.`);
    }
    if (noticesEligible) {
      for (const warning of adapter.doctorWarnings?.(target, native.readEntries()) ?? []) warnings.push(warning);
    }
  }
  for (const owned of ownership.entries) {
    if (owned.kind !== "mcp") continue;
    const ownedPhysical = await canonicalizePath(owned.path);
    let target: AdapterTarget | undefined;
    for (const item of targets) {
      if (owned.targetId ? item.id === owned.targetId : (item.adapter ?? item.id as AdapterId) === owned.adapter && await canonicalizePath(item.config) === ownedPhysical) { target = item; break; }
    }
    if (!target || desired.has(`mcp:${target.id}:${owned.id}`)) continue;
    const targetPhysical = await canonicalizePath(target.config);
    const adapter = ADAPTER_REGISTRY[owned.adapter];
    await (await containRoot(path.dirname(target.config))).assertContained(target.config);
    const doc = documents.get(target.id) ?? await adapter.readDocument(targetPhysical);
    const current = doc.readEntries().find((entry) => entry.id === owned.id);
    const currentHash = current ? textHash(canonicalJsonString(current.value)) : undefined;
    if (!current || (owned.sha256 && currentHash !== owned.sha256)) conflicts.push(`managed MCP content edited or missing: ${target.id}/${owned.id}`);
    actions.push({ kind: "mcp", id: owned.id, targetId: target.id, action: "remove", path: targetPhysical, beforeHash: currentHash });
  }
  for (const owned of ownership.entries) {
    if (owned.kind !== "skill") continue;
    const ownedPhysicalPath = await canonicalizePath(owned.path);
    let target: AdapterTarget | undefined;
    for (const item of targets) {
      if (owned.targetId ? item.id === owned.targetId : (item.adapter ?? item.id as AdapterId) === owned.adapter && await canonicalizePath(path.join(item.skills, owned.id)) === ownedPhysicalPath) { target = item; break; }
    }
    if (!target || desired.has(`skill:${target.id}:${owned.id}`)) continue;
    if (await canonicalizePath(path.join(target.skills, owned.id)) !== ownedPhysicalPath) { conflicts.push(`target mapping changed; run trousse remap (${target.id}/${owned.id})`); continue; }
    if (desiredPhysicalSkills.has(ownedPhysicalPath)) continue;
    const current = await capture(ownedPhysicalPath);
    const currentHash = skillSnapshotHash(current);
    if (!current || !matchesOwnedSkillHash(owned.sha256, current)) conflicts.push(`managed skill content edited or missing: ${target.id}/${owned.id}`);
    actions.push({ kind: "skill", id: owned.id, targetId: target.id, action: "remove", path: ownedPhysicalPath, beforeHash: currentHash });
  }
  const preimageDigests: Record<string, string | null> = Object.create(null) as Record<string, string | null>;
  for (const target of targets) {
    const physicalConfig = await canonicalizePath(target.config);
    preimageDigests[physicalConfig] = snapshotDigest(await capture(physicalConfig));
  }
  for (const action of actions) if (action.kind === "skill") preimageDigests[action.path] = snapshotDigest(await capture(action.path));
  preimageDigests[ownershipPath] = snapshotDigest(await capture(ownershipPath));
  preimageDigests[machinePath] = snapshotDigest(await capture(machinePath));
  const data = { actions, conflicts: [...new Set(conflicts)].sort(), warnings: [...new Set(warnings)].sort(), preimageDigests };
  const config = new Map<string, string>();
  for (const target of targets) {
    const doc = documents.get(target.id);
    if (!doc) continue;
    const targetActions = actions.filter((action) => action.targetId === target.id && action.kind === "mcp" && action.action !== "unchanged");
    for (const action of targetActions) {
      const adapter = ADAPTER_REGISTRY[(target.adapter ?? target.id) as AdapterId];
      const spec = adapter ? scope.mcps[action.id]?.specs[adapter.id] : undefined;
      if (spec && adapter) doc.setEntry(action.id, await encodeDesired(adapter, action.id, spec));
      else doc.removeEntry(action.id);
    }
    if (targetActions.length) config.set(await canonicalizePath(target.config), doc.render());
  }
  const skills = new Map<string, PathSnapshot | null>();
  for (const action of actions.filter((item) => item.kind === "skill" && item.action !== "unchanged")) {
    if (action.action === "remove") skills.set(action.path, null);
    else skills.set(action.path, desiredTrees.get(action.path) ?? null);
  }
  const canonicalOwnershipEntries = await Promise.all(ownership.entries.map(async (entry) => ({ entry, canonicalPath: await canonicalizePath(entry.path) })));
  const canonicalActions = await Promise.all(actions.map(async (action) => ({ action, canonicalPath: await canonicalizePath(action.path) })));
  const desiredOwnership: OwnershipEntry[] = canonicalOwnershipEntries
    .filter(({ entry, canonicalPath }) => !canonicalActions.some(({ action, canonicalPath: actionCanonical }) => action.action === "remove" && action.kind === entry.kind && action.id === entry.id && (entry.targetId !== undefined ? entry.targetId === action.targetId : canonicalPath === actionCanonical)))
    .map(({ entry }) => entry);
  for (const { action, canonicalPath: actionCanonical } of canonicalActions.filter(({ action }) => action.action !== "unchanged" && action.action !== "remove")) {
    const target = targets.find((candidate) => candidate.id === action.targetId);
    if (!target) continue;
    const adapter = (target.adapter ?? target.id) as AdapterId;
    const entry: OwnershipEntry = { id: action.id, targetId: target.id, kind: action.kind, adapter, path: action.path, sha256: action.afterHash, installedAt: now() };
    let existing = desiredOwnership.findIndex((item) => item.targetId === target.id && item.kind === action.kind && item.id === action.id);
    if (existing < 0) {
      for (let i = 0; i < desiredOwnership.length; i += 1) {
        const item = desiredOwnership[i]!;
        if (item.targetId === undefined && item.kind === action.kind && item.id === action.id && item.adapter === adapter && await canonicalizePath(item.path) === actionCanonical) {
          existing = i;
          break;
        }
      }
    }
    if (existing >= 0) desiredOwnership[existing] = entry; else desiredOwnership.push(entry);
  }
  const desiredDigests = {
    config: Object.fromEntries([...config].map(([filePath, contents]) => [filePath, sha256Hex(contents)])),
    skills: Object.fromEntries([...skills].map(([filePath, snapshot]) => [filePath, snapshotDigest(snapshot)])),
  };
  const digestData = { ...data, desiredDigests };
  const result: PlanResult = { ...data, planDigest: sha256Hex(canonicalJsonString(digestData)) };
  planInternals.set(result, { config, skills, preimages: snapshots, ownership: desiredOwnership, targets });
  return result;
};

export const planMachine = async (ctx: EngineContext): Promise<PlanResult> =>
  withStateLock(ctx.stateDir, () => planMachineUnlocked(ctx));

const journalPath = (ctx: EngineContext, appId: string): string => path.join(ctx.stateDir, "backups", `${appId}.json`);
const parseJournal = (filePath: string, value: unknown): JournalV1 => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ValidationError({ message: "invalid backup journal" });
  const raw = value as Record<string, unknown>;
  const decoded = decodeBackupJournal(raw);
  if (typeof raw["applicationId"] !== "string" || !/^[a-f0-9-]{8,64}$/.test(raw["applicationId"]) || raw["applicationId"] !== path.basename(filePath, ".json") || typeof raw["status"] !== "string") throw new ValidationError({ message: "invalid backup journal state", path: filePath });
  const seen = new Set<string>();
  const changes = decoded.entries.map((entry, index) => {
    const key = path.resolve(entry.originalPath);
    if (seen.has(key)) throw new ValidationError({ message: "duplicate backup journal destination", path: entry.originalPath });
    seen.add(key);
    const rawEntry = raw["entries"] as Record<string, unknown>[];
    const source = rawEntry[index]!;
    const afterHash = source["afterHash"] ?? (source["reason"] === "<deleted>" ? null : source["reason"] ?? null);
    if (afterHash !== null && (typeof afterHash !== "string" || !/^[a-f0-9]{64}$/.test(afterHash))) throw new ValidationError({ message: "invalid backup journal hash", path: entry.originalPath });
    const before = (source["before"] ?? null) as PathSnapshot | null;
    const after = (source["after"] ?? null) as PathSnapshot | null;
    validateSnapshot(before, entry.backupPath);
    validateSnapshot(after, entry.backupPath);
    if (afterHash !== snapshotDigest(after)) throw new ValidationError({ message: "backup journal postimage hash mismatch", path: entry.originalPath });
    return { path: entry.originalPath, backupPath: entry.backupPath, before, after, afterHash: afterHash as string | null };
  });
  const roots = decoded.roots ?? [];
  if (roots.some((root) => !path.isAbsolute(root))) throw new ValidationError({ message: "invalid backup journal roots", path: filePath });
  return { version: decoded.version, applicationId: raw["applicationId"], status: raw["status"] as JournalV1["status"], createdAt: typeof raw["createdAt"] === "string" ? raw["createdAt"] : "", roots, changes };
};

const stripDirModes = (snapshot: PathSnapshot | null): PathSnapshot | null => {
  if (snapshot === null || snapshot.kind !== "dir") return snapshot;
  return { kind: "dir", files: snapshot.files, dirs: snapshot.dirs };
};
const isLegacyDirSnapshot = (snapshot: PathSnapshot | null): snapshot is Extract<PathSnapshot, { kind: "dir" }> =>
  snapshot !== null && snapshot.kind === "dir" && snapshot.mode === undefined && snapshot.dirModes === undefined;
const matchesSnapshot = (current: PathSnapshot | null, expected: PathSnapshot | null): boolean =>
  isLegacyDirSnapshot(expected)
    ? snapshotDigest(stripDirModes(current)) === snapshotDigest(expected)
    : snapshotDigest(current) === snapshotDigest(expected);
const normalizeSnapshotForPlatform = (snapshot: PathSnapshot): PathSnapshot => {
  if (process.platform !== "win32") return snapshot;
  if (snapshot.kind === "file") return { ...snapshot, mode: 0 };
  const files = Object.fromEntries(Object.entries(snapshot.files).map(([name, file]) => [name, { ...file, mode: 0 }]));
  return { kind: "dir", files, dirs: snapshot.dirs };
};
const snapshotDigest = (snapshot: PathSnapshot | null): string | null => snapshot === null ? null : sha256Hex(canonicalJsonString(normalizeSnapshotForPlatform(snapshot)));
const skillSnapshotHash = (snapshot: PathSnapshot | null): string | undefined => snapshotDigest(snapshot) ?? undefined;
const matchesOwnedSkillHash = (ownedSha256: string | undefined, current: PathSnapshot | null): boolean => {
  if (!ownedSha256) return true;
  if (ownedSha256 === skillSnapshotHash(current)) return true;
  return current?.kind === "dir" && ownedSha256 === skillSnapshotHash(stripDirModes(current));
};
const fileSnapshot = (contents: string): PathSnapshot => ({ kind: "file", bytes: Buffer.from(contents).toString("base64"), sha256: sha256Hex(contents), mode: 0o600 });

/** Call while holding the state lock before modifying files that rollback may need. */
export const assertNoInterruptedJournals = async (ctx: EngineContext): Promise<void> => {
  const directory = path.join(ctx.stateDir, "backups");
  let files: string[];
  try { files = await fs.readdir(directory); } catch { return; }
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    const value = await readJson(path.join(directory, file));
    if (value === undefined) continue;
    const journal = parseJournal(path.join(directory, file), value);
    if (journal.status === "prepared" || journal.status === "rolling-back") {
      throw new ConflictError({ code: "interrupted_application", message: `application ${journal.applicationId} has an interrupted ${journal.status} journal; run rollback first`, conflicts: [journal.applicationId] });
    }
  }
};

export interface ApplyOptions { readonly expectedPlanDigest?: string; readonly force?: boolean; }

export const applyPlan = async (ctx: EngineContext, options: ApplyOptions = {}): Promise<{ applicationId: string; plan: PlanResult }> =>
  withStateLock(ctx.stateDir, async () => {
    await assertNoInterruptedJournals(ctx);
    const plan = await planMachineUnlocked(ctx);
    const internal = planInternals.get(plan);
    if (!internal) throw new ValidationError({ message: "plan is missing internal outputs" });
    if (options.expectedPlanDigest && options.expectedPlanDigest !== plan.planDigest) throw new ConflictError({ code: "plan_digest_mismatch", message: "plan changed since confirmation", conflicts: ["plan digest mismatch"] });
    if (plan.conflicts.length > 0 && !options.force) throw new ConflictError({ code: "plan_conflict", message: "plan has conflicts; pass force to apply explicitly", conflicts: plan.conflicts });
    const appId = `${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
    const guard = await containRoot(ctx.stateDir);
    const backupDir = path.join(guard.root, "backups", appId);
    const targets = internal.targets;
    const configOutputs = internal.config;
    const skillOutputs = internal.skills;
    const machinePath = ctx.machineConfigPath ?? path.join(ctx.stateDir, "machine.json");
    const ownershipPath = path.join(ctx.stateDir, "ownership.json");
    const desiredOwnership = internal.ownership;
    const nextOwnership = canonicalJsonString({ version: 1, entries: desiredOwnership });
    const outputs = new Map(configOutputs);
    outputs.set(ownershipPath, nextOwnership);
    const canonicalSkillRoots = await Promise.all(targets.map(async (target) => ({ root: target.skills, canonical: await canonicalizePath(target.skills) })));
    // Verify every destination before creating any backup or touching a target.
    for (const targetPath of [...outputs.keys(), ...skillOutputs.keys(), machinePath]) {
      if (targetPath === ownershipPath) await guard.assertContained(targetPath);
      else if (targetPath === machinePath) await (await containRoot(path.dirname(machinePath))).assertContained(machinePath);
      else if (outputs.has(targetPath)) await (await containRoot(path.dirname(targetPath))).assertContained(targetPath);
      else {
        const targetRoot = canonicalSkillRoots.find((row) => targetPath.startsWith(`${row.canonical}${path.sep}`))?.canonical;
        if (!targetRoot) throw new ValidationError({ message: `skill destination is not under a configured target: ${targetPath}` });
        await (await containRoot(targetRoot)).assertContained(targetPath);
      }
      if (snapshotDigest(await snapshotPath(targetPath)) !== plan.preimageDigests[targetPath]) throw new ConflictError({ code: "destination_changed", message: `destination changed since planning: ${targetPath}`, conflicts: [targetPath] });
    }
    const changes: { path: string; backupPath: string; before: PathSnapshot | null; after: PathSnapshot | null; afterHash: string | null }[] = [];
    let index = 0;
    for (const [targetPath, next] of outputs) {
      if (targetPath !== ownershipPath) await (await containRoot(path.dirname(targetPath))).assertContained(targetPath);
      else await guard.assertContained(targetPath);
      const before = internal.preimages.get(targetPath) ?? null;
      const backupPath = path.join(backupDir, `${index++}.json`);
      await writeJson(backupPath, before);
      changes.push({ path: targetPath, backupPath, before, after: fileSnapshot(next), afterHash: sha256Hex(next) });
    }
    for (const [targetPath, next] of skillOutputs) {
      const targetRoot = canonicalSkillRoots.find((row) => targetPath.startsWith(`${row.canonical}${path.sep}`))?.canonical;
      if (!targetRoot) throw new ValidationError({ message: `skill destination is not under a configured target: ${targetPath}` });
      await (await containRoot(targetRoot)).assertContained(targetPath);
      const before = internal.preimages.get(targetPath) ?? null;
      const backupPath = path.join(backupDir, `${index++}.json`);
      await writeJson(backupPath, before);
      changes.push({ path: targetPath, backupPath, before, after: next, afterHash: snapshotDigest(next) });
    }
    const rawRoots = [ctx.stateDir, ...targets.flatMap((target) => [path.dirname(target.config), target.skills])];
    const canonicalRoots = [...new Set(await Promise.all(rawRoots.map((root) => canonicalizePath(root))))];
    const journal = {
      version: 1 as const, applicationId: appId, status: "prepared" as const, createdAt: now(),
      roots: canonicalRoots,
      entries: changes.map((change) => ({ originalPath: change.path, backupPath: change.backupPath, createdAt: now(), before: change.before, after: change.after, afterHash: snapshotDigest(change.after), reason: change.afterHash ?? "<deleted>" })),
    };
    const jPath = journalPath(ctx, appId);
    await guard.assertContained(jPath);
    await writeJson(jPath, journal);
    if (snapshotDigest(await snapshotPath(machinePath)) !== plan.preimageDigests[machinePath]) throw new ConflictError({ message: `machine config changed before replacement: ${machinePath}`, conflicts: [machinePath] });
    for (const [targetPath, next] of outputs) {
      if (snapshotDigest(await snapshotPath(targetPath)) !== snapshotDigest(internal.preimages.get(targetPath) ?? null)) throw new ConflictError({ message: `destination changed before replacement: ${targetPath}`, conflicts: [targetPath] });
      await atomicWriteFile(targetPath, next, 0o600);
    }
    for (const [targetPath, next] of skillOutputs) {
      if (snapshotDigest(await snapshotPath(targetPath)) !== snapshotDigest(internal.preimages.get(targetPath) ?? null)) throw new ConflictError({ message: `destination changed before replacement: ${targetPath}`, conflicts: [targetPath] });
      await restoreSnapshot(targetPath, next);
    }
    await writeJson(jPath, { ...journal, status: "applied" });
    await pruneBackups(ctx, ctx.backupRetention ?? 20);
    return { applicationId: appId, plan };
  });

const pruneBackups = async (ctx: EngineContext, retention: number): Promise<void> => {
  const dir = path.join(ctx.stateDir, "backups");
  let files: string[];
  try { files = await fs.readdir(dir); } catch { return; }
  const rows: { path: string; time: number }[] = [];
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    const filePath = path.join(dir, file);
    try {
      const journal = parseJournal(filePath, await readJson(filePath));
      if (journal.status === "applied" || journal.status === "rolled-back") rows.push({ path: filePath, time: Date.parse(journal.createdAt) || 0 });
    } catch { /* Keep malformed recovery data for manual inspection. */ }
  }
  rows.sort((a, b) => b.time - a.time);
  for (const row of rows.slice(Math.max(0, retention))) {
    const journal = parseJournal(row.path, await readJson(row.path));
    await fs.rm(path.join(dir, journal.applicationId), { recursive: true, force: true });
    await fs.rm(row.path, { force: true });
  }
};

const loadSnapshot = async (filePath: string): Promise<PathSnapshot | null> => {
  const value = await readJson(filePath);
  if (value === null) return null;
  if (value === undefined || typeof value !== "object" || Array.isArray(value)) throw new ValidationError({ message: "invalid rollback snapshot", path: filePath });
  return value as PathSnapshot;
};

export const listApplications = async (ctx: EngineContext) => withStateLock(ctx.stateDir, async () => {
  const directory = path.join(ctx.stateDir, "backups");
  const guard = await containRoot(ctx.stateDir);
  await guard.assertContained(directory);
  let names: string[];
  try { names = await fs.readdir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const applications = [];
  for (const name of names) {
    if (!/^[a-f0-9-]{8,64}\.json$/.test(name)) continue;
    const file = path.join(directory, name);
    try {
      await guard.assertContained(file);
      const journal = parseJournal(file, await readJson(file));
      if (!["prepared", "applied", "rolling-back", "rolled-back"].includes(journal.status)) continue;
      applications.push({
        id: journal.applicationId,
        appliedAt: journal.createdAt,
        status: journal.status,
        canRollback: journal.status !== "rolled-back",
      });
    } catch { /* An unreadable journal cannot be used for rollback. */ }
  }
  return applications.sort((a, b) => b.appliedAt.localeCompare(a.appliedAt) || b.id.localeCompare(a.id));
});

export const rollbackApplication = async (ctx: EngineContext, applicationId: string): Promise<void> => {
  if (!/^[a-f0-9-]{8,64}$/.test(applicationId)) throw new ValidationError({ message: "invalid application id" });
  await withStateLock(ctx.stateDir, async () => {
    const filePath = journalPath(ctx, applicationId);
    const guard = await containRoot(ctx.stateDir);
    await guard.assertContained(filePath);
    const journal = parseJournal(filePath, await readJson(filePath));
    if (journal.applicationId !== applicationId || journal.status === "rolled-back") return;
    const preimages = new Map<string, PathSnapshot | null>();
    const physicalDestinations = new Set<string>();
    const canonicalRoots = await Promise.all(journal.roots.map((root) => canonicalizePath(root)));
    const canonicalOwnership = await canonicalizePath(path.join(ctx.stateDir, "ownership.json"));
    for (const [index, change] of journal.changes.entries()) {
      const physicalPath = await canonicalizePath(change.path);
      if (physicalDestinations.has(physicalPath)) throw new ValidationError({ message: "backup journal contains duplicate physical destinations", path: change.path });
      physicalDestinations.add(physicalPath);
      const allowed = physicalPath === canonicalOwnership || canonicalRoots.some((root) => {
        const relative = path.relative(root, physicalPath);
        return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
      });
      if (!allowed) throw new ValidationError({ message: "backup journal contains a path outside its recorded roots", path: change.path });
      let contained = false;
      for (const root of canonicalRoots) {
        try { await (await containRoot(root)).assertContained(physicalPath); contained = true; break; } catch { /* Try another recorded root. */ }
      }
      if (!contained) throw new ValidationError({ message: "backup journal destination is not contained", path: change.path });
      await guard.assertContained(change.backupPath);
      const actualBackup = await canonicalizePath(change.backupPath);
      const expectedBackup = await canonicalizePath(path.join(ctx.stateDir, "backups", applicationId, `${index}.json`));
      if (expectedBackup !== actualBackup) throw new ValidationError({ message: "backup snapshot path does not match application journal", path: change.backupPath });
      const backup = await loadSnapshot(change.backupPath);
      validateSnapshot(backup, change.backupPath);
      if (snapshotDigest(backup) !== snapshotDigest(change.before)) throw new ValidationError({ message: "backup does not match journal preimage", path: change.backupPath });
      preimages.set(change.path, change.before);
    }
    for (const change of journal.changes) {
      const current = await snapshotPath(change.path);
      const matchesBefore = matchesSnapshot(current, change.before);
      const matchesAfter = matchesSnapshot(current, change.after);
      const treeCompatible = current?.kind === "dir" && (
        (change.after?.kind === "dir" && snapshotTreeIsSubset(current, change.after, journal.status === "rolling-back" && change.before === null)) ||
        (change.before?.kind === "dir" && snapshotTreeIsSubset(current, change.before, (journal.status === "prepared" || journal.status === "rolling-back") && change.after === null))
      );
      const interruptedReplacement = journal.status === "rolling-back" && current === null && change.before !== null && change.after !== null;
      const accepted = journal.status === "applied" ? matchesAfter : matchesBefore || matchesAfter || treeCompatible || interruptedReplacement;
      if (!accepted) {
        throw new ConflictError({ message: `refusing rollback because ${change.path} changed after apply`, conflicts: [change.path] });
      }
    }
    await writeJson(filePath, { version: 1, applicationId, status: "rolling-back", createdAt: journal.createdAt, roots: journal.roots,
      entries: journal.changes.map((change) => ({ originalPath: change.path, backupPath: change.backupPath, createdAt: journal.createdAt, before: change.before, after: change.after, afterHash: snapshotDigest(change.after), reason: change.afterHash ?? "<deleted>" })) });
    for (const change of [...journal.changes].reverse()) {
      await restoreSnapshot(change.path, preimages.get(change.path) ?? null);
    }
    await writeJson(filePath, { version: 1, applicationId, status: "rolled-back", createdAt: journal.createdAt, roots: journal.roots,
      entries: journal.changes.map((change) => ({ originalPath: change.path, backupPath: change.backupPath, createdAt: journal.createdAt, before: change.before, after: change.after, afterHash: snapshotDigest(change.after), reason: change.afterHash ?? "<deleted>" })) });
  });
};

const dirModeMatches = (actualMode: number | undefined, expectedMode: number | undefined, allowRemovalWidening: boolean): boolean => {
  if (process.platform === "win32" || expectedMode === undefined) return true;
  if (actualMode === expectedMode) return true;
  return allowRemovalWidening && (expectedMode & 0o700) !== 0o700 && actualMode === (expectedMode | 0o700);
};

const snapshotTreeIsSubset = (
  actual: Extract<PathSnapshot, { kind: "dir" }>,
  expected: Extract<PathSnapshot, { kind: "dir" }>,
  allowRemovalWidening = false,
): boolean => {
  if (!dirModeMatches(actual.mode, expected.mode, allowRemovalWidening)) return false;
  if (actual.dirs.some((directory) => !expected.dirs.includes(directory))) return false;
  if (process.platform !== "win32" && expected.dirModes !== undefined) {
    for (const directory of actual.dirs) {
      if (!dirModeMatches(actual.dirModes?.[directory], expected.dirModes[directory], allowRemovalWidening)) return false;
    }
  }
  for (const [filePath, file] of Object.entries(actual.files)) {
    const expectedFile = expected.files[filePath];
    if (!expectedFile || expectedFile.sha256 !== file.sha256) return false;
    if (process.platform !== "win32" && expectedFile.mode !== file.mode) return false;
  }
  return true;
};

const validateSnapshot = (snapshot: PathSnapshot | null, filePath: string): void => {
  const validateFile = (file: unknown, relative?: string): void => {
    if (file === null || typeof file !== "object" || Array.isArray(file)) throw new ValidationError({ message: "invalid rollback snapshot file", path: filePath });
    const item = file as Record<string, unknown>;
    const keys = Object.keys(item).sort().join(",");
    if (keys !== (relative === undefined ? "bytes,kind,mode,sha256" : "bytes,mode,sha256") || (relative === undefined && item["kind"] !== "file") || typeof item["bytes"] !== "string" || typeof item["sha256"] !== "string" || !/^[a-f0-9]{64}$/.test(item["sha256"]) || typeof item["mode"] !== "number" || !Number.isInteger(item["mode"]) || item["mode"] < 0 || item["mode"] > 0o777) throw new ValidationError({ message: "invalid rollback snapshot file", path: filePath });
    if (relative !== undefined && !isPortableRelativePath(relative)) throw new ValidationError({ message: "unsafe rollback snapshot path", path: relative });
    const bytes = Buffer.from(item["bytes"], "base64");
    if (bytes.toString("base64") !== item["bytes"] || sha256Hex(bytes) !== item["sha256"]) throw new ValidationError({ message: "rollback snapshot integrity mismatch", path: filePath });
  };
  if (snapshot === null) return;
  if (snapshot.kind === "file") {
    if (Object.keys(snapshot).sort().join(",") !== "bytes,kind,mode,sha256") throw new ValidationError({ message: "invalid rollback file snapshot", path: filePath });
    validateFile(snapshot); return;
  }
  if (snapshot.kind !== "dir" || !snapshot.files || typeof snapshot.files !== "object" || !Array.isArray(snapshot.dirs)) throw new ValidationError({ message: "invalid rollback directory snapshot", path: filePath });
  if (Object.keys(snapshot).filter((key) => key !== "mode" && key !== "dirModes").sort().join(",") !== "dirs,files,kind") throw new ValidationError({ message: "invalid rollback directory snapshot", path: filePath });
  if (snapshot.mode !== undefined && (typeof snapshot.mode !== "number" || !Number.isInteger(snapshot.mode) || snapshot.mode < 0 || snapshot.mode > 0o777)) throw new ValidationError({ message: "invalid rollback directory mode", path: filePath });
  if (snapshot.dirModes !== undefined) {
    if (snapshot.dirModes === null || typeof snapshot.dirModes !== "object" || Array.isArray(snapshot.dirModes)) throw new ValidationError({ message: "invalid rollback directory modes", path: filePath });
    for (const [relative, mode] of Object.entries(snapshot.dirModes)) {
      if (!isPortableRelativePath(relative) || !snapshot.dirs.includes(relative) || typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777) throw new ValidationError({ message: "invalid rollback directory mode", path: relative });
    }
  }
  const files = Object.keys(snapshot.files);
  const dirs = snapshot.dirs;
  const allPaths = [...files, ...dirs];
  const folded = new Set<string>();
  for (const relative of allPaths) {
    if (!isPortableRelativePath(relative)) throw new ValidationError({ message: "unsafe rollback snapshot path", path: relative });
    const normalized = relative.toLowerCase();
    if (folded.has(normalized)) throw new ValidationError({ message: "duplicate rollback snapshot path", path: relative });
    folded.add(normalized);
  }
  for (const relative of files) {
    validateFile(snapshot.files[relative], relative);
    if (allPaths.some((other) => other !== relative && other.startsWith(`${relative}/`))) throw new ValidationError({ message: "rollback file path collides with a directory", path: relative });
    const parent = path.posix.dirname(relative);
    if (parent !== "." && !dirs.includes(parent)) throw new ValidationError({ message: "rollback snapshot file parent is missing", path: relative });
  }
  for (const directory of dirs) {
    const parent = path.posix.dirname(directory);
    if (parent !== "." && !dirs.includes(parent)) throw new ValidationError({ message: "rollback snapshot directory parent is missing", path: directory });
  }
};

export interface AdoptGroupOptions { readonly ids?: readonly string[]; readonly scope?: "shared" | "machine"; readonly targets?: readonly string[]; readonly kind?: "skill" | "mcp"; }
export interface AdoptOptions extends AdoptGroupOptions {
  readonly discoverSources?: boolean;
  /** Adopt several scope/target/kind groups under one state lock and journal. */
  readonly groups?: readonly AdoptGroupOptions[];
  /** Validate each staged manifest before any adoption output is committed. */
  readonly validateManifest?: (manifest: ScopeManifest) => void | Promise<void>;
}

/**
 * Runs adoption while the caller already holds `withStateLock(ctx.stateDir)`.
 * UI callers can use this inside the shared state/UI transaction lock order.
 */
export const adoptItemsWithStateLockHeld = async (ctx: EngineContext, options: AdoptOptions = {}): Promise<{ adopted: readonly string[]; skipped: readonly string[] }> => {
  await assertNoInterruptedJournals(ctx);
  const syncConflicts = await detectSyncConflicts(ctx.storeRoot);
  if (syncConflicts.length > 0) throw new SyncConflictError({ message: "resolve sync conflicts before adopting", files: syncConflicts });
  const machinePath = ctx.machineConfigPath ?? path.join(ctx.stateDir, "machine.json");
  const capturedMachine = await snapshotPath(machinePath);
  const configured = await defaultTargets(ctx, capturedMachine);
  const targets = options.discoverSources ? await inspectionTargets(ctx, configured, { sourcesOnly: true }) : configured;
  const groups = options.groups ?? [options];
  const adopted: string[] = [];
  const skipped: string[] = [];
  const targetManifests = new Map<string, ScopeManifest>();
  const manifestPreimages = new Map<string, PathSnapshot | null>();
  const storeGuard = await containRoot(ctx.storeRoot);
  const { ownership, snapshot: ownershipStatePreimage } = await readOwnershipCaptured(ctx.stateDir);
  const ownershipEntries: OwnershipEntry[] = [...ownership.entries];
  const skillCopies: { destination: string; snapshot: PathSnapshot }[] = [];
  const nativePreimages = new Map<string, PathSnapshot | null>();
  nativePreimages.set(machinePath, capturedMachine);
  for (const group of groups) {
    const wanted = group.ids ? new Set(group.ids) : undefined;
    const scope = group.scope ?? options.scope ?? "machine";
    const layer = scope === "shared" ? path.join(ctx.storeRoot, "shared", "config.json") : path.join(ctx.storeRoot, "machines", ctx.machineId, "config.json");
    for (const target of targets) {
      if (group.targets && !group.targets.includes(target.id)) continue;
      const adapterId = target.adapter ?? target.id as AdapterId;
      const adapter = ADAPTER_REGISTRY[adapterId];
      if (!adapter) continue;
      let manifest = targetManifests.get(layer);
      if (!manifest) {
        await storeGuard.assertContained(layer);
        const before = await snapshotPath(layer);
        if (before && before.kind !== "file") throw new ValidationError({ message: "adoption manifest must be a file", path: layer });
        const raw: unknown = before ? JSON.parse(Buffer.from(before.bytes, "base64").toString("utf8")) : undefined;
        manifest = decodeScopeManifest(raw ?? {});
        manifestPreimages.set(layer, before);
        targetManifests.set(layer, manifest);
      }
      let skillNames: string[] = [];
      try { if (group.kind !== "mcp") skillNames = await fs.readdir(target.skills); } catch { /* No native skills folder. */ }
      for (const id of skillNames.sort()) {
        if (wanted && !wanted.has(id)) continue;
        if (!ID_PATTERN.test(id)) { skipped.push(`${target.id}/${id}: invalid id`); continue; }
        if (Object.hasOwn(manifest.skills ?? {}, id)) { skipped.push(`${target.id}/${id}: manifest already contains id`); continue; }
        const source = path.join(target.skills, id);
        await (await containRoot(target.skills)).assertContained(source);
        if (!nativePreimages.has(source)) nativePreimages.set(source, await snapshotPath(source));
        const tree = nativePreimages.get(source);
        if (!tree || tree.kind !== "dir" || !Object.hasOwn(tree.files, "SKILL.md")) { skipped.push(`${target.id}/${id}: invalid or missing SKILL.md`); continue; }
        const destination = path.join(path.dirname(layer), "skills", id);
        await (await containRoot(path.dirname(layer))).assertContained(destination);
        if (await snapshotPath(destination) !== null) { skipped.push(`${target.id}/${id}: store skill destination already exists`); continue; }
        skillCopies.push({ destination, snapshot: tree });
        const skills: Record<string, SkillConfig> = Object.assign(Object.create(null) as Record<string, SkillConfig>, manifest.skills ?? {});
        skills[id] = { enabled: true, targets: [adapter.id] };
        manifest = { ...manifest, skills };
        targetManifests.set(layer, manifest);
        ownershipEntries.push({ id, targetId: target.id, kind: "skill", adapter: adapter.id, path: source, sha256: skillSnapshotHash(tree), installedAt: now() });
        adopted.push(`${target.id}/${id}`);
      }
      if (group.kind === "skill") continue;
      let doc;
      try {
        await (await containRoot(path.dirname(target.config))).assertContained(target.config);
        if (!nativePreimages.has(target.config)) nativePreimages.set(target.config, await snapshotPath(target.config));
        doc = await adapter.readDocument(target.config);
      } catch { continue; }
      for (const entry of doc.readEntries()) {
        if (wanted && !wanted.has(entry.id)) continue;
        if (isProviderDefaultMcp(adapter.id, entry, target.id)) { skipped.push(`${target.id}/${entry.id}: provider default MCP`); continue; }
        if (!ID_PATTERN.test(entry.id)) { skipped.push(`${target.id}/${entry.id}: invalid id`); continue; }
        if (isTrousseManagedNative(entry.value, ctx.trousseExecutable)) { skipped.push(`${target.id}/${entry.id}: already managed by Trousse proxy/exec`); continue; }
        const config = adapter.decodeMcp(entry.id, entry.value);
        if (config === null) { skipped.push(`${target.id}/${entry.id}: unsupported native shape`); continue; }
        manifest = targetManifests.get(layer) ?? manifest;
        const current = { ...(manifest.mcps ?? Object.create(null) as Record<string, typeof config>) };
        if (Object.hasOwn(current, entry.id)) { skipped.push(`${target.id}/${entry.id}: manifest already contains id`); continue; }
        current[entry.id] = { ...config, targets: [adapter.id] };
        targetManifests.set(layer, { ...manifest, mcps: current });
        ownershipEntries.push({ id: entry.id, targetId: target.id, kind: "mcp", adapter: adapter.id, path: target.config, sha256: sha256Hex(canonicalJsonString(entry.value)), installedAt: now() });
        adopted.push(`${target.id}/${entry.id}`);
      }
    }
  }
  const manifestOutputs = new Map<string, string>();
  for (const [filePath, manifest] of targetManifests) {
    const validated = decodeScopeManifest(manifest);
    await options.validateManifest?.(validated);
    manifestOutputs.set(filePath, canonicalJsonString(validated));
  }
  const ownershipPath = path.join(ctx.stateDir, "ownership.json");
  const writeOwnership = ownershipEntries.length !== ownership.entries.length;
  let ownershipPreimage: PathSnapshot | null = null;
  if (writeOwnership) {
    await (await containRoot(ctx.stateDir)).assertContained(ownershipPath);
    ownershipPreimage = ownershipStatePreimage;
  }
  for (const copy of skillCopies) {
    await storeGuard.assertContained(copy.destination);
    if (await snapshotPath(copy.destination) !== null) throw new ConflictError({ message: `adopt destination appeared during preflight: ${copy.destination}`, conflicts: [copy.destination] });
  }
  const appId = `${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
  const backupDir = path.join(ctx.stateDir, "backups", appId);
  const journalChanges: { path: string; backupPath: string; before: PathSnapshot | null; after: PathSnapshot | null; afterHash: string | null }[] = [];
  const nextValues = new Map<string, { before: PathSnapshot | null; after: PathSnapshot | null }>();
  for (const copy of skillCopies) nextValues.set(copy.destination, { before: null, after: copy.snapshot });
  for (const [filePath, contents] of manifestOutputs) nextValues.set(filePath, { before: manifestPreimages.get(filePath) ?? null, after: fileSnapshot(contents) });
  if (writeOwnership) nextValues.set(ownershipPath, { before: ownershipPreimage, after: fileSnapshot(canonicalJsonString({ version: 1, entries: ownershipEntries })) });
  let journalIndex = 0;
  for (const [filePath, value] of nextValues) {
    const backupPath = path.join(backupDir, `${journalIndex++}.json`);
    await writeJson(backupPath, value.before);
    journalChanges.push({ path: filePath, backupPath, ...value, afterHash: snapshotDigest(value.after) });
  }
  const jPath = journalPath(ctx, appId);
  const adoptRoots = [...new Set(await Promise.all([ctx.storeRoot, ctx.stateDir].map((root) => canonicalizePath(root))))];
  const journal = { version: 1 as const, applicationId: appId, status: "prepared" as const, createdAt: now(), roots: adoptRoots,
    entries: journalChanges.map((change) => ({ originalPath: change.path, backupPath: change.backupPath, createdAt: now(), before: change.before, after: change.after, afterHash: snapshotDigest(change.after), reason: change.afterHash ?? "<deleted>" })) };
  await writeJson(jPath, journal);
  const mutatedPaths = new Set<string>();
  try {
    for (const [filePath, before] of nativePreimages) if (snapshotDigest(await snapshotPath(filePath)) !== snapshotDigest(before)) throw new ConflictError({ message: `native config changed during adoption: ${filePath}`, conflicts: [filePath] });
    for (const copy of skillCopies) {
      if (snapshotDigest(await snapshotPath(copy.destination)) !== null) throw new ConflictError({ message: `adopt destination appeared during commit: ${copy.destination}`, conflicts: [copy.destination] });
      mutatedPaths.add(copy.destination); await restoreSnapshot(copy.destination, copy.snapshot);
    }
    for (const [filePath, contents] of manifestOutputs) {
      await storeGuard.assertContained(filePath);
      if (snapshotDigest(await snapshotPath(filePath)) !== snapshotDigest(manifestPreimages.get(filePath) ?? null)) throw new ConflictError({ message: `manifest changed during adoption: ${filePath}`, conflicts: [filePath] });
      mutatedPaths.add(filePath); await atomicWriteFile(filePath, contents, 0o600);
    }
    if (writeOwnership) {
      if (snapshotDigest(await snapshotPath(ownershipPath)) !== snapshotDigest(ownershipPreimage)) throw new ConflictError({ message: `ownership changed during adoption: ${ownershipPath}`, conflicts: [ownershipPath] });
      mutatedPaths.add(ownershipPath); await writeJson(ownershipPath, { version: 1, entries: ownershipEntries });
    }
    await writeJson(jPath, { ...journal, status: "applied" });
  } catch (error) {
    await writeJson(jPath, { ...journal, status: "rolling-back" }).catch(() => undefined);
    let restored = true;
    for (const change of [...journalChanges].reverse()) {
      if (!mutatedPaths.has(change.path)) continue;
      try {
        const current = await snapshotPath(change.path);
        if (snapshotDigest(current) === snapshotDigest(change.before)) continue;
        if (snapshotDigest(current) !== snapshotDigest(change.after)) throw new ConflictError({ message: `adopt rollback found unexpected content: ${change.path}`, conflicts: [change.path] });
        await restoreSnapshot(change.path, change.before);
      } catch { restored = false; }
    }
    if (restored) await writeJson(jPath, { ...journal, status: "rolled-back" }).catch(() => undefined);
    throw error;
  }
  return { adopted: adopted.sort(), skipped: skipped.sort() };
};

export const adoptItems = async (ctx: EngineContext, options: AdoptOptions = {}): Promise<{ adopted: readonly string[]; skipped: readonly string[] }> =>
  withStateLock(ctx.stateDir, () => adoptItemsWithStateLockHeld(ctx, options));

export const remapTarget = async (ctx: EngineContext, targetId: string, nextPaths: { readonly config?: string; readonly skills?: string }, expectedMapping?: Pick<AdapterTarget, "config" | "skills" | "adapter">): Promise<void> => {
  if (!TARGET_ID_PATTERN.test(targetId)) throw new ValidationError({ message: "invalid target id" });
  await withStateLock(ctx.stateDir, async () => {
    await assertNoInterruptedJournals(ctx);
    const machinePath = ctx.machineConfigPath ?? path.join(ctx.stateDir, "machine.json");
    await (await containRoot(path.dirname(machinePath))).assertContained(machinePath);
    const oldMachine = await snapshotPath(machinePath);
    const raw = oldMachine?.kind === "file" ? JSON.parse(Buffer.from(oldMachine.bytes, "base64").toString("utf8")) as unknown : undefined;
    if (raw === undefined) throw new ValidationError({ message: "machine config is missing" });
    const decoded = decodeMachineLocalConfig(raw);
    const currentMapping = decoded.targets[targetId];
    if (!currentMapping) throw new ValidationError({ message: `unknown target ${targetId}` });
    if (expectedMapping && (expectedMapping.config !== currentMapping.config || expectedMapping.skills !== currentMapping.skills || expectedMapping.adapter !== currentMapping.adapter)) {
      throw new ConflictError({ code: "target_mapping_changed", message: "Target mapping changed. Review the latest paths before remapping.", conflicts: [targetId] });
    }
    const updated = { ...currentMapping, ...nextPaths };
    const updatedConfig = { ...decoded, targets: { ...decoded.targets, [targetId]: updated } };
    decodeMachineLocalConfig(updatedConfig);
    const { ownership, snapshot: oldOwnership } = await readOwnershipCaptured(ctx.stateDir);
    const ownershipPath = path.join(ctx.stateDir, "ownership.json");
    const currentPhysicalRoot = await canonicalizePath(currentMapping.skills);
    const updatedPhysicalRoot = await canonicalizePath(updated.skills);
    const currentPhysicalConfig = await canonicalizePath(currentMapping.config);
    const belongsToTarget = async (entry: OwnershipEntry): Promise<boolean> => {
      if (entry.targetId === targetId) return true;
      if (entry.targetId !== undefined || entry.adapter !== currentMapping.adapter) return false;
      const entryPhysical = await canonicalizePath(entry.path);
      return entry.kind === "mcp" ? entryPhysical === currentPhysicalConfig : entryPhysical.startsWith(`${currentPhysicalRoot}${path.sep}`);
    };
    const moveCandidates: { source: string; destination: string; snapshot: PathSnapshot | null; removeSource: boolean }[] = [];
    for (const entry of ownership.entries) {
      if (entry.kind !== "skill" || !(await belongsToTarget(entry))) continue;
      const source = await canonicalizePath(entry.path);
      const expectedSource = path.join(currentPhysicalRoot, entry.id);
      if (source !== expectedSource) continue;
      const destination = path.join(updatedPhysicalRoot, entry.id);
      const remainsUsed = await Promise.all(Object.entries(decoded.targets).filter(([otherId]) => otherId !== targetId).map(async ([, other]) => path.join(await canonicalizePath(other.skills), entry.id) === source));
      if (source !== destination) moveCandidates.push({ source, destination, snapshot: null, removeSource: !remainsUsed.some(Boolean) });
    }
    const moves = [...new Map(moveCandidates.map((move) => [`${path.resolve(move.source)}\0${path.resolve(move.destination)}`, move])).values()];
    for (const move of moves) {
      move.snapshot = await snapshotPath(move.source);
      if (move.snapshot === null) continue;
      const collision = await snapshotPath(move.destination);
      if (collision !== null) throw new ConflictError({ message: `remap destination already exists: ${move.destination}`, conflicts: [move.destination] });
      await (await containRoot(path.dirname(move.source))).assertContained(move.source);
      await (await containRoot(path.dirname(move.destination))).assertContained(move.destination);
    }
    const nativeWrites = new Map<string, string>();
    const nativePreimages = new Map<string, PathSnapshot | null>();
    const updatedPhysicalConfig = await canonicalizePath(updated.config);
    if (currentPhysicalConfig !== updatedPhysicalConfig) {
      const adapter = ADAPTER_REGISTRY[currentMapping.adapter];
      const ownedMcps: OwnershipEntry[] = [];
      for (const entry of ownership.entries) {
        if (entry.kind === "mcp" && await belongsToTarget(entry) && await canonicalizePath(entry.path) === currentPhysicalConfig) ownedMcps.push(entry);
      }
      const keepSourceChecks = await Promise.all(Object.entries(decoded.targets).filter(([otherId]) => otherId !== targetId).map(async ([, other]) => await canonicalizePath(other.config) === currentPhysicalConfig));
      const keepSourceConfig = keepSourceChecks.some(Boolean);
      if (ownedMcps.length > 0) {
        const sourceDoc = await adapter.readDocument(currentMapping.config);
        const destinationDoc = await adapter.readDocument(updated.config);
        const destinationIds = new Set(destinationDoc.readEntries().map((entry) => entry.id));
        for (const entry of ownedMcps) {
          const sourceEntry = sourceDoc.readEntries().find((item) => item.id === entry.id);
          if (!sourceEntry) continue;
          if (destinationIds.has(entry.id)) throw new ConflictError({ message: `remap MCP destination already contains ${entry.id}`, conflicts: [entry.id] });
          destinationDoc.setEntry(entry.id, sourceEntry.value);
          if (!keepSourceConfig) sourceDoc.removeEntry(entry.id);
        }
        nativeWrites.set(currentMapping.config, sourceDoc.render());
        nativeWrites.set(updated.config, destinationDoc.render());
        for (const configPath of nativeWrites.keys()) {
          await (await containRoot(path.dirname(configPath))).assertContained(configPath);
          nativePreimages.set(configPath, await snapshotPath(configPath));
        }
      }
    }
    const entries = await Promise.all(ownership.entries.map(async (entry) => {
      const canonicalEntryPath = await canonicalizePath(entry.path);
      const skillMove = moves.find((item) => item.source === canonicalEntryPath);
      if (skillMove && await belongsToTarget(entry)) return { ...entry, targetId, path: skillMove.destination };
      if (entry.kind === "mcp" && await belongsToTarget(entry) && canonicalEntryPath === currentPhysicalConfig && currentPhysicalConfig !== updatedPhysicalConfig) return { ...entry, targetId, path: updated.config };
      return entry;
    }));
    const afterValues = new Map<string, { before: PathSnapshot | null; after: PathSnapshot | null }>();
    for (const move of moves) if (move.snapshot !== null) {
      afterValues.set(move.destination, { before: null, after: move.snapshot });
      if (move.removeSource) afterValues.set(move.source, { before: move.snapshot, after: null });
    }
    for (const [configPath, contents] of nativeWrites) afterValues.set(configPath, { before: nativePreimages.get(configPath) ?? null, after: fileSnapshot(contents) });
    afterValues.set(machinePath, { before: oldMachine, after: fileSnapshot(canonicalJsonString(updatedConfig)) });
    afterValues.set(ownershipPath, { before: oldOwnership, after: fileSnapshot(canonicalJsonString({ version: 1, entries })) });
    const appId = `${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
    const backupDir = path.join(ctx.stateDir, "backups", appId);
    const journalChanges: { path: string; backupPath: string; before: PathSnapshot | null; after: PathSnapshot | null; afterHash: string | null }[] = [];
    let journalIndex = 0;
    for (const [filePath, value] of afterValues) {
      const backupPath = path.join(backupDir, `${journalIndex++}.json`);
      await writeJson(backupPath, value.before);
      journalChanges.push({ path: filePath, backupPath, ...value, afterHash: snapshotDigest(value.after) });
    }
    const jPath = journalPath(ctx, appId);
    const roots = [...new Set(await Promise.all([ctx.stateDir, path.dirname(machinePath), ctx.storeRoot, path.dirname(currentMapping.config), path.dirname(updated.config), currentMapping.skills, updated.skills].map((root) => canonicalizePath(root))))];
    const journal = { version: 1 as const, applicationId: appId, status: "prepared" as const, createdAt: now(), roots,
      entries: journalChanges.map((change) => ({ originalPath: change.path, backupPath: change.backupPath, createdAt: now(), before: change.before, after: change.after, afterHash: snapshotDigest(change.after), reason: change.afterHash ?? "<deleted>" })) };
    await writeJson(jPath, journal);
    const mutatedPaths = new Set<string>();
    try {
      for (const move of moves) if (move.snapshot !== null) {
        if (snapshotDigest(await snapshotPath(move.destination)) !== null) throw new ConflictError({ message: `remap destination changed: ${move.destination}`, conflicts: [move.destination] });
        if (snapshotDigest(await snapshotPath(move.source)) !== snapshotDigest(move.snapshot)) throw new ConflictError({ message: `remap source changed: ${move.source}`, conflicts: [move.source] });
        if (move.removeSource) {
          await fs.mkdir(path.dirname(move.destination), { recursive: true });
          try {
            await fs.rename(move.source, move.destination);
            mutatedPaths.add(move.destination);
            mutatedPaths.add(move.source);
          } catch (renameError) {
            if ((renameError as NodeJS.ErrnoException).code !== "EXDEV") throw renameError;
            mutatedPaths.add(move.destination);
            await restoreSnapshot(move.destination, move.snapshot);
            if (snapshotDigest(await snapshotPath(move.source)) !== snapshotDigest(move.snapshot)) throw new ConflictError({ message: `remap source changed: ${move.source}`, conflicts: [move.source] });
            mutatedPaths.add(move.source);
            await restoreSnapshot(move.source, null);
          }
        } else {
          mutatedPaths.add(move.destination);
          await restoreSnapshot(move.destination, move.snapshot);
        }
      }
      for (const [configPath, contents] of nativeWrites) {
        if (snapshotDigest(await snapshotPath(configPath)) !== snapshotDigest(nativePreimages.get(configPath) ?? null)) throw new ConflictError({ message: `remap config changed: ${configPath}`, conflicts: [configPath] });
        mutatedPaths.add(configPath);
        await atomicWriteFile(configPath, contents, 0o600);
      }
      if (snapshotDigest(await snapshotPath(machinePath)) !== snapshotDigest(oldMachine)) throw new ConflictError({ message: `remap machine config changed: ${machinePath}`, conflicts: [machinePath] });
      mutatedPaths.add(machinePath);
      await writeJson(machinePath, updatedConfig);
      if (snapshotDigest(await snapshotPath(ownershipPath)) !== snapshotDigest(oldOwnership)) throw new ConflictError({ message: `remap ownership changed: ${ownershipPath}`, conflicts: [ownershipPath] });
      mutatedPaths.add(ownershipPath);
      await writeJson(ownershipPath, { version: 1, entries });
      await writeJson(jPath, { ...journal, status: "applied" });
    } catch (error) {
      await writeJson(jPath, { ...journal, status: "rolling-back" }).catch(() => undefined);
      let restored = true;
      for (const change of [...journalChanges].reverse()) {
        if (!mutatedPaths.has(change.path)) continue;
        try {
          const current = await snapshotPath(change.path);
          if (snapshotDigest(current) === snapshotDigest(change.before)) continue;
          if (snapshotDigest(current) !== snapshotDigest(change.after)) throw new ConflictError({ message: `remap rollback found unexpected content: ${change.path}`, conflicts: [change.path] });
          await restoreSnapshot(change.path, change.before);
        } catch { restored = false; }
      }
      if (restored) await writeJson(jPath, { ...journal, status: "rolled-back" }).catch(() => undefined);
      throw error;
    }
  });
};

export interface DoctorOptions {
  readonly checkExecutables?: boolean;
  readonly resolveExecutable?: (name: string) => Promise<string | null>;
}
export interface DoctorResult { readonly ok: boolean; readonly findings: readonly { readonly level: "error" | "warning"; readonly message: string }[]; }

export const runDoctor = async (ctx: EngineContext, options: DoctorOptions = {}): Promise<DoctorResult> => {
  const findings: { level: "error" | "warning"; message: string }[] = [];
  for (const file of await detectSyncConflicts(ctx.storeRoot)) findings.push({ level: "error", message: `sync conflict file: ${file}` });
  const env = ctx.env ?? process.env;
  const installedAdapters = await detectInstalledAdapters({
    env,
    resolveExecutable: options.resolveExecutable,
  });
  const targets = await inspectionTargets(ctx, await defaultTargets(ctx), { installedAdapters });
  const resolve = options.resolveExecutable ?? ((command: string) => resolveExecutableOnPath(command, env));
  const scope = await resolveScope(ctx.storeRoot, ctx.machineId);
  let proxiedMcp = false;
  const installedTargets: AdapterTarget[] = [];
  for (const target of targets) {
    const adapterId = target.adapter ?? target.id as AdapterId;
    const adapter = ADAPTER_REGISTRY[adapterId];
    if (!adapter) { findings.push({ level: "warning", message: `unknown adapter for ${target.id}` }); continue; }
    const noticesEligible = await isInstalledTarget(target, installedAdapters);
    if (noticesEligible) installedTargets.push(target);
    if (noticesEligible) {
      try { await fs.access(path.dirname(target.config)); }
      catch { findings.push({ level: "warning", message: `target config directory is missing: ${target.id}` }); }
      try { await fs.access(target.skills); }
      catch { findings.push({ level: "warning", message: `target skills directory is missing: ${target.id}` }); }
    }
    if (noticesEligible && target.id.startsWith("t3-antigravity-")) {
      const home = machineHome(ctx, targets) ?? env["HOME"] ?? env["USERPROFILE"] ?? "";
      const expectedRoot = path.join(home, ".t3", "userdata", "providers", "antigravity");
      if (!home || !path.resolve(target.config).startsWith(`${path.resolve(expectedRoot)}${path.sep}`)) findings.push({ level: "warning", message: `T3 provider home for ${target.id} differs from the current provider path; rediscover targets.` });
    }
    if (noticesEligible) {
      try {
        await (await containRoot(path.dirname(target.config))).assertContained(target.config);
        const doc = await adapter.readDocument(target.config);
        for (const mcp of doc.legacyEntries ?? []) findings.push({ level: "warning", message: `OpenCode ${mcp} uses legacy mcp.servers format; move it to top-level mcp.${mcp}.` });
        const warnings = adapter.doctorWarnings?.(target, doc.readEntries()) ?? [];
        for (const message of warnings) findings.push({ level: "warning", message });
        if (options.checkExecutables !== false) {
          for (const entry of doc.readEntries()) {
            if (isProviderDefaultMcp(adapter.id, entry, target.id)) continue;
            const commandValue = entry.value["command"];
            const command = typeof commandValue === "string" ? commandValue : Array.isArray(commandValue) && typeof commandValue[0] === "string" ? commandValue[0] : undefined;
            if (command && !path.isAbsolute(command) && !(await resolve(command))) findings.push({ level: "warning", message: `local executable is missing for ${target.id}/${entry.id}` });
          }
        }
      } catch (error) { findings.push({ level: "error", message: `cannot read target config for ${target.id}: ${error instanceof Error ? error.message : String(error)}` }); }
    }
    for (const [id, item] of Object.entries(scope.mcps)) {
      const config = item.specs[adapter.id];
      if (!item.enabled || !config) continue;
      const proxied = shouldProxyMcp(config, adapter);
      if (proxied) proxiedMcp = true;
      const nativeOAuth = config.auth === "oauth" || config.oauth?.mode === "native";
      if (noticesEligible) {
        if (!proxied && nativeOAuth && !adapter.capabilities.supportsRemoteOAuth) findings.push({ level: "warning", message: `${adapter.displayName} does not support native OAuth for ${id}; use proxy-managed auth.` });
        if (!proxied && nativeOAuth && adapter.capabilities.loginCommandHint) findings.push({ level: "warning", message: `After applying ${id}, run ${adapter.capabilities.loginCommandHint}.` });
        for (const ref of unmanagedEnvRefs(config, adapter)) if (env[ref] === undefined) findings.push({ level: "warning", message: `environment reference ${ref} is missing for ${adapter.displayName}/${id}` });
      }
    }
  }
  if (proxiedMcp) {
    let endpoint: ProxyEndpoint | undefined;
    let endpointInvalid = false;
    try { endpoint = await readProxyEndpoint(ctx.stateDir); }
    catch { endpointInvalid = true; findings.push({ level: "warning", message: "stateDir/proxy.json is unreadable or invalid. Repair it before using proxied MCPs." }); }
    const daemon = await localDaemonStatus(ctx.stateDir);
    if (!daemon.running) findings.push({ level: "warning", message: DAEMON_PROXY_WARNING });
    else if (!endpointInvalid && endpoint && daemon.port !== undefined && daemon.proxyToken !== undefined && (daemon.port !== endpoint.port || daemon.proxyToken !== endpoint.proxyToken)) findings.push({ level: "warning", message: DAEMON_ENDPOINT_MISMATCH });
  }
  for (const shadow of await detectShadowMcps(installedTargets)) findings.push({ level: "warning", message: `${shadow.reason}: ${shadow.targetId}/${shadow.mcpId}` });
  return { ok: findings.every((item) => item.level !== "error"), findings };
};

export interface VerifyOptions {
  readonly run?: (command: readonly string[], timeoutMs: number, env?: NodeJS.ProcessEnv, cwd?: string) => Promise<{ readonly code: number; readonly output: string }>;
  readonly resolveExecutable?: (name: string) => Promise<string | null>;
  readonly timeoutMs?: number;
}
export interface VerifyResult { readonly targetId: string; readonly status: "verified" | "failed" | "skipped"; readonly message: string; }

const execFilePromise = promisify(execFile);
const defaultRunner = async (command: readonly string[], timeoutMs: number, env?: NodeJS.ProcessEnv, cwd?: string): Promise<{ code: number; output: string }> => {
  const [bin, ...args] = command;
  if (!bin) return { code: 127, output: "empty command" };
  try {
    const result = await execFilePromise(bin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024, env: { ...process.env, ...env }, cwd });
    return { code: 0, output: `${result.stdout}${result.stderr}`.slice(0, 16_384) };
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === "number" ? e.code : 1, output: `${e.stdout ?? ""}${e.stderr ?? ""}`.slice(0, 16_384) };
  }
};

export const runVerify = async (ctx: EngineContext, options: VerifyOptions = {}): Promise<readonly VerifyResult[]> => {
  const results: VerifyResult[] = [];
  const run = options.run ?? defaultRunner;
  const baseEnv = ctx.env ?? process.env;
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 5_000, 100), 30_000);
  const lookup = options.resolveExecutable ?? ((name: string) => resolveExecutableOnPath(name, baseEnv));
  const cache = new Map<string, Promise<string | null>>();
  const resolveExecutable = (name: string): Promise<string | null> => {
    const pending = cache.get(name) ?? lookup(name);
    cache.set(name, pending);
    return pending;
  };
  const installedAdapters = await detectInstalledAdapters({ resolveExecutable });
  const configured = await defaultTargets(ctx);
  const homeDir = machineHome(ctx, configured) ?? baseEnv.USERPROFILE ?? os.homedir();
  for (const target of await inspectionTargets(ctx, configured, { installedAdapters })) {
    const adapterId = target.adapter ?? target.id as AdapterId;
    const adapter = ADAPTER_REGISTRY[adapterId];
    if (!adapter) { results.push({ targetId: target.id, status: "skipped", message: "unknown adapter" }); continue; }
    const command = adapter.capabilities.verifyCommand;
    const env: NodeJS.ProcessEnv = { ...baseEnv };
    if (adapterId === "antigravity") {
      if (await isInstalledTarget(target, installedAdapters)) results.push({ targetId: target.id, status: "skipped", message: "Native verification is unavailable for Antigravity." });
      continue;
    }
    if (adapterId === "grok") {
      const grokHome = resolveGrokHome(homeDir, { GROK_HOME: path.dirname(target.config) });
      const resolved = await resolveGrokExecutable(homeDir, baseEnv, resolveExecutable, grokHome);
      if (!resolved) continue;
      if (path.basename(target.config) !== "config.toml") {
        results.push({ targetId: target.id, status: "skipped", message: "custom config filename cannot be verified via Grok Build CLI" });
        continue;
      }
      env.HOME = env.USERPROFILE = homeDir;
      env.GROK_HOME = grokHome;
      env.GROK_DISABLE_AUTOUPDATER = "1";
      const result = await run([resolved, ...command.slice(1)], timeoutMs, env);
      results.push({ targetId: target.id, status: result.code === 0 ? "verified" : "failed", message: result.code === 0 ? "native CLI responded" : `native CLI exited ${result.code}` });
      continue;
    }
    const cursorAgent = adapterId === "cursor" ? await resolveExecutable("cursor-agent") : null;
    const resolved = cursorAgent ?? await resolveExecutable(command[0]!);
    if (!resolved) continue;
    const targetHome = adapterId === "claude-code" ? path.dirname(target.config)
      : adapterId === "opencode" ? path.dirname(path.dirname(path.dirname(target.config)))
        : path.dirname(path.dirname(target.config));
    env["HOME"] = targetHome;
    env["USERPROFILE"] = targetHome;
    if (adapterId === "codex") {
      if (path.basename(target.config) !== "config.toml") { results.push({ targetId: target.id, status: "skipped", message: "custom config path cannot be verified via codex CLI" }); continue; }
      env["CODEX_HOME"] = path.dirname(target.config);
    }
    if (adapterId === "opencode") {
      const xdg = path.dirname(path.dirname(target.config));
      if (path.basename(target.config) !== "opencode.json" || path.basename(path.dirname(target.config)) !== "opencode" || path.resolve(target.config) !== path.resolve(xdg, "opencode", "opencode.json")) { results.push({ targetId: target.id, status: "skipped", message: "custom config path cannot be verified via opencode CLI" }); continue; }
      env["XDG_CONFIG_HOME"] = xdg;
      env["OPENCODE_CONFIG"] = undefined;
      env["OPENCODE_CONFIG_DIR"] = undefined;
    }
    if (adapterId === "cursor") {
      if (!cursorAgent) {
        let identity = await run([resolved, "--version"], timeoutMs, env);
        if (identity.code !== 0 || !/\bcursor\b/i.test(identity.output)) identity = await run([resolved, "--help"], timeoutMs, env);
        if (identity.code !== 0 || !/\bcursor\b/i.test(identity.output)) continue;
      }
      const home = path.dirname(path.dirname(target.config));
      if (path.basename(target.config) !== "mcp.json" || path.basename(path.dirname(target.config)) !== ".cursor" || path.resolve(target.config) !== path.resolve(home, ".cursor", "mcp.json")) { results.push({ targetId: target.id, status: "skipped", message: "custom config path cannot be verified via Cursor CLI" }); continue; }
      env["HOME"] = home;
      env["USERPROFILE"] = home;
    }
    if (adapterId === "claude-code" && path.resolve(target.config) !== path.resolve(targetHome, ".claude.json")) {
      results.push({ targetId: target.id, status: "skipped", message: "custom config path cannot be verified via Claude Code CLI" }); continue;
    }
    let cwd: string | undefined;
    if (adapterId === "opencode") cwd = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-opencode-verify-"));
    let result: { code: number; output: string };
    try { result = await run([resolved, ...command.slice(1)], timeoutMs, env, cwd); }
    finally { if (cwd) await fs.rm(cwd, { recursive: true, force: true }); }
    results.push({ targetId: target.id, status: result.code === 0 ? "verified" : "failed", message: result.code === 0 ? "native CLI responded" : `native CLI exited ${result.code}` });
  }
  return results;
};
