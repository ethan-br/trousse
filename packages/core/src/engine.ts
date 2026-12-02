import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ConflictError, LockError, SyncConflictError, ValidationError } from "./errors";
import { resolveScope } from "./resolver";
import { ADAPTER_REGISTRY, detectShadowMcps, isCursorAgentCli, type AdapterTarget } from "./adapters";
import {
  decodeBackupJournal, decodeOwnershipState, type OwnershipState,
  type OwnershipEntry, type AdapterId,
} from "./schema";
import { decodeMachineLocalConfig, decodeScopeManifest, ID_PATTERN, type ScopeManifest, type SkillConfig } from "./schema";
import {
  atomicWriteFile, canonicalJsonString, containRoot, detectSyncConflicts, isPortableRelativePath, restoreSnapshot,
  sha256Hex, snapshotPath, type PathSnapshot,
} from "./storage";

export interface EngineContext {
  readonly storeRoot: string;
  readonly stateDir: string;
  readonly machineId: string;
  readonly targets?: readonly AdapterTarget[];
  readonly backupRetention?: number;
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
  readonly plannedOutputs?: {
    readonly config: ReadonlyMap<string, string>;
    readonly skills: ReadonlyMap<string, PathSnapshot | null>;
  };
}

interface JournalV1 {
  readonly version: 1;
  readonly applicationId: string;
  readonly status: "prepared" | "applied" | "rolling-back" | "rolled-back";
  readonly createdAt: string;
  readonly changes: readonly { readonly path: string; readonly backupPath: string; readonly afterHash: string | null }[];
}

const now = (): string => new Date().toISOString();
const safeId = (id: string): boolean => /^[a-zA-Z0-9_-]{1,96}$/.test(id);
const textHash = (value: string | null): string | undefined => value === null ? undefined : sha256Hex(value);
const readJson = async (filePath: string): Promise<unknown> => {
  try { return JSON.parse(await fs.readFile(filePath, "utf8")) as unknown; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

const readOwnership = async (stateDir: string): Promise<OwnershipState> => {
  const filePath = path.join(stateDir, "ownership.json");
  await (await containRoot(stateDir)).assertContained(filePath);
  const value = await readJson(filePath);
  return value === undefined ? { version: 1, entries: [] } : decodeOwnershipState(value);
};

const writeJson = async (filePath: string, value: unknown): Promise<void> =>
  atomicWriteFile(filePath, canonicalJsonString(value), 0o600);

export const acquireStateLock = async (stateDir: string): Promise<() => Promise<void>> => {
  await fs.mkdir(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, ".lock");
  let handle;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { handle = await fs.open(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = false;
      try {
        const lock = JSON.parse(await fs.readFile(lockPath, "utf8")) as { pid?: number; createdAt?: number };
        if (typeof lock.pid === "number") {
          try { process.kill(lock.pid, 0); }
          catch (probe) { if ((probe as NodeJS.ErrnoException).code === "ESRCH") stale = true; }
        }
        if (typeof lock.createdAt === "number" && Date.now() - lock.createdAt > 24 * 60 * 60 * 1000) stale = true;
      } catch { stale = true; }
      if (!stale || attempt > 0) throw new LockError({ message: "another Trousse operation holds the state lock", lockPath });
      await fs.rm(lockPath, { force: true });
    }
  }
  if (!handle) throw new LockError({ message: "another Trousse operation holds the state lock", lockPath });
  await handle.writeFile(canonicalJsonString({ pid: process.pid, createdAt: Date.now() }));
  await handle.close();
  return async () => { await fs.rm(lockPath, { force: true }); };
};

export const withStateLock = async <A>(stateDir: string, operation: () => Promise<A>): Promise<A> => {
  const release = await acquireStateLock(stateDir);
  try { return await operation(); } finally { await release(); }
};

const defaultTargets = async (ctx: EngineContext): Promise<readonly AdapterTarget[]> => {
  if (ctx.targets) return ctx.targets;
  const machinePath = path.join(ctx.stateDir, "machine.json");
  await (await containRoot(ctx.stateDir)).assertContained(machinePath);
  const raw = await readJson(machinePath);
  if (raw === undefined) return [];
  const config = decodeMachineLocalConfig(raw);
  return Object.entries(config.targets).map(([id, target]) => ({ id, ...target }));
};

export const planMachine = async (ctx: EngineContext): Promise<PlanResult> => {
  const syncConflicts = await detectSyncConflicts(ctx.storeRoot);
  if (syncConflicts.length > 0) throw new SyncConflictError({ message: "resolve sync conflicts before planning", files: syncConflicts });
  const scope = await resolveScope(ctx.storeRoot, ctx.machineId);
  const targets = await defaultTargets(ctx);
  const ownership = await readOwnership(ctx.stateDir);
  const actions: PlanAction[] = [];
  const conflicts: string[] = [];
  const warnings: string[] = [];
  const desired = new Set<string>();

  for (const target of targets) {
    const adapter = target.adapter ? ADAPTER_REGISTRY[target.adapter] : ADAPTER_REGISTRY[target.id as AdapterId];
    if (!adapter) { warnings.push(`Target ${target.id} has no recognized adapter.`); continue; }
    await (await containRoot(path.dirname(target.config))).assertContained(target.config);
    const native = await adapter.readDocument(target.config);
    const nativeEntries = new Map(native.readEntries().map((entry) => [entry.id, entry]));
    for (const [id, skill] of Object.entries(scope.skills)) {
      if (!skill.enabled || (skill.config.targets && !skill.config.targets.includes(adapter.id))) continue;
      const destination = path.join(target.skills, id);
      desired.add(`skill:${target.id}:${id}`);
      const owned = ownership.entries.find((entry) => entry.kind === "skill" && entry.id === id && entry.adapter === adapter.id && path.resolve(entry.path) === path.resolve(destination));
      const current = await snapshotPath(destination);
      const desiredTree = skill.directory ? await snapshotPath(skill.directory) : null;
      const currentHash = current ? sha256Hex(canonicalJsonString(current)) : undefined;
      const desiredHash = desiredTree ? sha256Hex(canonicalJsonString(desiredTree)) : undefined;
      const action = current === null ? "create" : currentHash === desiredHash ? "unchanged" : "update";
      if (current && !owned) conflicts.push(`unmanaged skill collision: ${target.id}/${id}`);
      if (owned && (!current || (owned.sha256 && owned.sha256 !== currentHash))) conflicts.push(`managed skill content edited or missing: ${target.id}/${id}`);
      actions.push({ kind: "skill", id, targetId: target.id, action, path: destination, beforeHash: currentHash, afterHash: desiredHash });
    }
    for (const [id, mcp] of Object.entries(scope.mcps)) {
      const config = mcp.specs[adapter.id];
      if (!config) continue;
      const nativeConfig = adapter.encodeMcp(id, config);
      const current = nativeEntries.get(id);
      const owned = ownership.entries.find((entry) => entry.kind === "mcp" && entry.id === id && entry.adapter === adapter.id && path.resolve(entry.path) === path.resolve(target.config));
      const after = canonicalJsonString(nativeConfig);
      const before = current ? canonicalJsonString(current.value) : null;
      const action = before === null ? "create" : before === after ? "unchanged" : "update";
      desired.add(`mcp:${target.id}:${id}`);
      if (current && !owned) conflicts.push(`unmanaged MCP collision: ${target.id}/${id}`);
      if (owned && (!current || (owned.sha256 && owned.sha256 !== textHash(before)))) conflicts.push(`managed MCP content edited or missing: ${target.id}/${id}`);
      if (current && owned && before !== after) warnings.push(`Managed MCP ${target.id}/${id} differs from the desired configuration.`);
      actions.push({ kind: "mcp", id, targetId: target.id, action, path: target.config,
        changedFields: current ? Object.keys(nativeConfig).filter((field) => JSON.stringify(current.value[field]) !== JSON.stringify(nativeConfig[field])) : Object.keys(nativeConfig),
        beforeHash: textHash(before), afterHash: textHash(after) });
      const nativeOAuth = config.auth === "oauth" || config.oauth?.mode === "native";
      if (nativeOAuth && !adapter.capabilities.supportsRemoteOAuth) warnings.push(`${adapter.displayName} does not support native OAuth for ${id}; use proxy-managed auth.`);
      if (!adapter.capabilities.supportsEnvInterpolation && (config.env_refs?.length || config.header_refs || Object.values(config.env ?? {}).some((value) => /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(value)))) warnings.push(`${adapter.displayName} does not interpolate environment variables for ${id}; use proxy-managed auth or literal values.`);
    }
    for (const warning of adapter.doctorWarnings?.(target, native.readEntries()) ?? []) warnings.push(warning);
  }
  for (const owned of ownership.entries) {
    const target = targets.find((item) => (item.adapter ?? item.id as AdapterId) === owned.adapter && path.resolve(item.config) === path.resolve(owned.path));
    if (!target || owned.kind !== "mcp" || desired.has(`mcp:${target.id}:${owned.id}`)) continue;
    const adapter = ADAPTER_REGISTRY[owned.adapter];
    await (await containRoot(path.dirname(target.config))).assertContained(target.config);
    const doc = await adapter.readDocument(target.config);
    const current = doc.readEntries().find((entry) => entry.id === owned.id);
    const currentHash = current ? textHash(canonicalJsonString(current.value)) : undefined;
    if (!current || (owned.sha256 && currentHash !== owned.sha256)) conflicts.push(`managed MCP content edited or missing: ${target.id}/${owned.id}`);
    actions.push({ kind: "mcp", id: owned.id, targetId: target.id, action: "remove", path: target.config, beforeHash: currentHash });
  }
  for (const owned of ownership.entries) {
    if (owned.kind !== "skill") continue;
    const target = targets.find((item) => (item.adapter ?? item.id as AdapterId) === owned.adapter && path.resolve(path.join(item.skills, owned.id)) === path.resolve(owned.path));
    if (!target || desired.has(`skill:${target.id}:${owned.id}`)) continue;
    const current = await snapshotPath(owned.path);
    const currentHash = current ? sha256Hex(canonicalJsonString(current)) : undefined;
    if (!current || (owned.sha256 && currentHash !== owned.sha256)) conflicts.push(`managed skill content edited or missing: ${target.id}/${owned.id}`);
    actions.push({ kind: "skill", id: owned.id, targetId: target.id, action: "remove", path: owned.path, beforeHash: currentHash });
  }
  const preimageDigests: Record<string, string | null> = Object.create(null) as Record<string, string | null>;
  for (const target of targets) preimageDigests[target.config] = snapshotDigest(await snapshotPath(target.config));
  for (const action of actions) if (action.kind === "skill") preimageDigests[action.path] = snapshotDigest(await snapshotPath(action.path));
  const ownershipPath = path.join(ctx.stateDir, "ownership.json");
  preimageDigests[ownershipPath] = snapshotDigest(await snapshotPath(ownershipPath));
  const machinePath = path.join(ctx.stateDir, "machine.json");
  preimageDigests[machinePath] = snapshotDigest(await snapshotPath(machinePath));
  const data = { actions, conflicts: [...new Set(conflicts)].sort(), warnings: [...new Set(warnings)].sort(), preimageDigests };
  const draft: PlanResult = { ...data, planDigest: "", plannedOutputs: undefined };
  const config = await collectDesiredConfig(ctx, targets, draft);
  const skills = await collectDesiredSkills(ctx, targets, draft);
  const desiredDigests = {
    config: Object.fromEntries([...config].map(([filePath, contents]) => [filePath, sha256Hex(contents)])),
    skills: Object.fromEntries([...skills].map(([filePath, snapshot]) => [filePath, snapshotDigest(snapshot)])),
  };
  const digestData = { ...data, desiredDigests };
  const result: PlanResult = { ...data, planDigest: sha256Hex(canonicalJsonString(digestData)) };
  Object.defineProperty(result, "plannedOutputs", { value: { config, skills }, enumerable: false });
  return result;
};

const journalPath = (ctx: EngineContext, appId: string): string => path.join(ctx.stateDir, "backups", `${appId}.json`);
const parseJournal = (value: unknown): JournalV1 => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ValidationError({ message: "invalid backup journal" });
  const raw = value as Record<string, unknown>;
  const decoded = decodeBackupJournal(raw);
  if (typeof raw["applicationId"] !== "string" || typeof raw["status"] !== "string") throw new ValidationError({ message: "invalid backup journal state" });
  return { version: decoded.version, applicationId: raw["applicationId"], status: raw["status"] as JournalV1["status"], createdAt: typeof raw["createdAt"] === "string" ? raw["createdAt"] : "", changes: decoded.entries.map((entry) => ({ path: entry.originalPath, backupPath: entry.backupPath, afterHash: entry.reason === "<deleted>" || entry.reason === undefined ? null : entry.reason })) };
};

const snapshotDigest = (snapshot: PathSnapshot | null): string | null => snapshot === null ? null : sha256Hex(canonicalJsonString(snapshot));

const collectDesiredConfig = async (
  ctx: EngineContext,
  targets: readonly AdapterTarget[],
  plan: PlanResult,
): Promise<Map<string, string>> => {
  const outputs = new Map<string, string>();
  for (const target of targets) {
    const adapterId = target.adapter ?? target.id as AdapterId;
    const adapter = ADAPTER_REGISTRY[adapterId];
    if (!adapter) continue;
    const targetActions = plan.actions.filter((action) => action.targetId === target.id && action.kind === "mcp" && action.action !== "unchanged");
    if (targetActions.length === 0) continue;
    const doc = await adapter.readDocument(target.config);
    const scope = await resolveScope(ctx.storeRoot, ctx.machineId);
    for (const action of targetActions) {
      const mcp = scope.mcps[action.id];
      const spec = mcp?.specs[adapter.id];
      if (spec) doc.setEntry(action.id, adapter.encodeMcp(action.id, spec));
      else doc.removeEntry(action.id);
    }
    outputs.set(target.config, doc.render());
  }
  return outputs;
};

const collectDesiredSkills = async (ctx: EngineContext, targets: readonly AdapterTarget[], plan: PlanResult): Promise<Map<string, PathSnapshot | null>> => {
  const scope = await resolveScope(ctx.storeRoot, ctx.machineId);
  const result = new Map<string, PathSnapshot | null>();
  for (const action of plan.actions.filter((item) => item.kind === "skill" && item.action !== "unchanged")) {
    const target = targets.find((item) => item.id === action.targetId);
    const skill = scope.skills[action.id];
    if (!target) continue;
    if (action.action === "remove" || !skill?.directory) { result.set(action.path, null); continue; }
    const tree = await snapshotPath(skill.directory);
    if (tree === null || tree.kind !== "dir") throw new ConflictError({ message: `skill source is unavailable: ${action.id}`, conflicts: [action.id] });
    result.set(action.path, tree);
  }
  return result;
};

const assertNoInterruptedJournals = async (ctx: EngineContext): Promise<void> => {
  const directory = path.join(ctx.stateDir, "backups");
  let files: string[];
  try { files = await fs.readdir(directory); } catch { return; }
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    const value = await readJson(path.join(directory, file));
    if (value === undefined) continue;
    const journal = parseJournal(value);
    if (journal.status === "prepared" || journal.status === "rolling-back") {
      throw new ConflictError({ message: `application ${journal.applicationId} has an interrupted ${journal.status} journal; run rollback first`, conflicts: [journal.applicationId] });
    }
  }
};

export interface ApplyOptions { readonly expectedPlanDigest?: string; readonly force?: boolean; }

export const applyPlan = async (ctx: EngineContext, options: ApplyOptions = {}): Promise<{ applicationId: string; plan: PlanResult }> =>
  withStateLock(ctx.stateDir, async () => {
    await assertNoInterruptedJournals(ctx);
    const plan = await planMachine(ctx);
    if (options.expectedPlanDigest && options.expectedPlanDigest !== plan.planDigest) throw new ConflictError({ message: "plan changed since confirmation", conflicts: ["plan digest mismatch"] });
    if (plan.conflicts.length > 0 && !options.force) throw new ConflictError({ message: "plan has conflicts; pass force to apply explicitly", conflicts: plan.conflicts });
    const appId = `${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`;
    const guard = await containRoot(ctx.stateDir);
    const backupDir = path.join(guard.root, "backups", appId);
    const targets = await defaultTargets(ctx);
    const configOutputs = plan.plannedOutputs?.config ?? new Map<string, string>();
    const skillOutputs = plan.plannedOutputs?.skills ?? new Map<string, PathSnapshot | null>();
    const ownershipPath = path.join(ctx.stateDir, "ownership.json");
    const ownership = await readOwnership(ctx.stateDir);
    const desiredOwnership: OwnershipEntry[] = ownership.entries.filter((entry) => !plan.actions.some((action) => action.action === "remove" && action.id === entry.id && (entry.kind === action.kind) && path.resolve(entry.path) === path.resolve(action.path)));
    for (const action of plan.actions.filter((item) => item.kind === "mcp" && item.action !== "unchanged" && item.action !== "remove")) {
      const target = targets.find((candidate) => candidate.id === action.targetId);
      if (!target) continue;
      const adapter = target.adapter ?? target.id as AdapterId;
      const existing = desiredOwnership.findIndex((entry) => entry.kind === "mcp" && entry.id === action.id && entry.adapter === adapter && path.resolve(entry.path) === path.resolve(target.config));
      const entry: OwnershipEntry = { id: action.id, kind: "mcp", adapter, path: target.config, sha256: action.afterHash, installedAt: now() };
      if (existing >= 0) desiredOwnership[existing] = entry; else desiredOwnership.push(entry);
    }
    for (const action of plan.actions.filter((item) => item.kind === "skill" && item.action !== "unchanged" && item.action !== "remove")) {
      const target = targets.find((candidate) => candidate.id === action.targetId);
      if (!target) continue;
      const adapter = target.adapter ?? target.id as AdapterId;
      const existing = desiredOwnership.findIndex((entry) => entry.kind === "skill" && entry.id === action.id && entry.adapter === adapter && path.resolve(entry.path) === path.resolve(action.path));
      const entry: OwnershipEntry = { id: action.id, kind: "skill", adapter, path: action.path, sha256: action.afterHash, installedAt: now() };
      if (existing >= 0) desiredOwnership[existing] = entry; else desiredOwnership.push(entry);
    }
    const nextOwnership = canonicalJsonString({ version: 1, entries: desiredOwnership });
    const outputs = new Map(configOutputs);
    outputs.set(ownershipPath, nextOwnership);
    // Verify every destination before creating any backup or touching a target.
    for (const targetPath of [...outputs.keys(), ...skillOutputs.keys(), path.join(ctx.stateDir, "machine.json")]) {
      if (targetPath === ownershipPath || targetPath === path.join(ctx.stateDir, "machine.json")) await guard.assertContained(targetPath);
      else if (outputs.has(targetPath)) await (await containRoot(path.dirname(targetPath))).assertContained(targetPath);
      else {
        const targetRoot = targets.find((target) => targetPath.startsWith(`${path.resolve(target.skills)}${path.sep}`))?.skills;
        if (!targetRoot) throw new ValidationError({ message: `skill destination is not under a configured target: ${targetPath}` });
        await (await containRoot(targetRoot)).assertContained(targetPath);
      }
      if (snapshotDigest(await snapshotPath(targetPath)) !== plan.preimageDigests[targetPath]) throw new ConflictError({ message: `destination changed since planning: ${targetPath}`, conflicts: [targetPath] });
    }
    const changes: { path: string; backupPath: string; afterHash: string | null }[] = [];
    let index = 0;
    for (const [targetPath, next] of outputs) {
      if (targetPath !== ownershipPath) await (await containRoot(path.dirname(targetPath))).assertContained(targetPath);
      else await guard.assertContained(targetPath);
      const before = await snapshotPath(targetPath);
      const backupPath = path.join(backupDir, `${index++}.json`);
      await writeJson(backupPath, before);
      changes.push({ path: targetPath, backupPath, afterHash: sha256Hex(next) });
    }
    for (const [targetPath, next] of skillOutputs) {
      const targetRoot = targets.find((target) => targetPath.startsWith(`${path.resolve(target.skills)}${path.sep}`))?.skills;
      if (!targetRoot) throw new ValidationError({ message: `skill destination is not under a configured target: ${targetPath}` });
      await (await containRoot(targetRoot)).assertContained(targetPath);
      const before = await snapshotPath(targetPath);
      const backupPath = path.join(backupDir, `${index++}.json`);
      await writeJson(backupPath, before);
      changes.push({ path: targetPath, backupPath, afterHash: snapshotDigest(next) });
    }
    const journal = {
      version: 1 as const, applicationId: appId, status: "prepared" as const, createdAt: now(),
      entries: changes.map((change) => ({ originalPath: change.path, backupPath: change.backupPath, createdAt: now(), reason: change.afterHash ?? "<deleted>" })),
    };
    const jPath = journalPath(ctx, appId);
    await guard.assertContained(jPath);
    await writeJson(jPath, journal);
    for (const [targetPath, next] of outputs) await atomicWriteFile(targetPath, next, 0o600);
    for (const [targetPath, next] of skillOutputs) await restoreSnapshot(targetPath, next);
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
      const journal = parseJournal(await readJson(filePath));
      if (journal.status === "applied" || journal.status === "rolled-back") rows.push({ path: filePath, time: Date.parse(journal.createdAt) || 0 });
    } catch { /* Keep malformed recovery data for manual inspection. */ }
  }
  rows.sort((a, b) => b.time - a.time);
  for (const row of rows.slice(Math.max(0, retention))) {
    const journal = parseJournal(await readJson(row.path));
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

export const rollbackApplication = async (ctx: EngineContext, applicationId: string): Promise<void> => {
  if (!/^[a-f0-9-]{8,64}$/.test(applicationId)) throw new ValidationError({ message: "invalid application id" });
  await withStateLock(ctx.stateDir, async () => {
    const filePath = journalPath(ctx, applicationId);
    const guard = await containRoot(ctx.stateDir);
    await guard.assertContained(filePath);
    const journal = parseJournal(await readJson(filePath));
    if (journal.applicationId !== applicationId || journal.status === "rolled-back") return;
    const targets = await defaultTargets(ctx);
    const scope = await resolveScope(ctx.storeRoot, ctx.machineId);
    const preimages = new Map<string, PathSnapshot | null>();
    for (const [index, change] of journal.changes.entries()) {
      const resolved = path.resolve(change.path);
      const allowed = resolved === path.resolve(path.join(ctx.stateDir, "ownership.json")) || targets.some((target) => {
        if (resolved === path.resolve(target.config)) return true;
        const relative = path.relative(path.resolve(target.skills), resolved);
        return relative !== "" && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) && !relative.includes(path.sep) && ID_PATTERN.test(relative);
      });
      if (!allowed) throw new ValidationError({ message: "backup journal contains a path outside configured targets", path: change.path });
      await (await containRoot(path.dirname(change.path))).assertContained(change.path);
      await guard.assertContained(change.backupPath);
      const expectedBackup = path.join(ctx.stateDir, "backups", applicationId, `${index}.json`);
      if (path.resolve(expectedBackup) !== path.resolve(change.backupPath)) throw new ValidationError({ message: "backup snapshot path does not match application journal", path: change.backupPath });
      const preimage = await loadSnapshot(change.backupPath);
      validateSnapshot(preimage, change.backupPath);
      preimages.set(change.path, preimage);
    }
    for (const change of journal.changes) {
      const current = await snapshotPath(change.path);
      const currentHash = current?.kind === "file" ? current.sha256 : snapshotDigest(current);
      const preimage = preimages.get(change.path) ?? null;
      const preimageHash = preimage?.kind === "file" ? preimage.sha256 : snapshotDigest(preimage);
      const skillTarget = targets.find((target) => {
        const relative = path.relative(path.resolve(target.skills), path.resolve(change.path));
        return relative && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) && !relative.includes(path.sep);
      });
      const skillId = skillTarget ? path.relative(path.resolve(skillTarget.skills), path.resolve(change.path)) : undefined;
      const skill = skillId ? scope.skills[skillId] : undefined;
      const expectedTree = skill?.enabled && skill.directory ? await snapshotPath(skill.directory) : null;
      const treeCompatible = current?.kind === "dir" && expectedTree?.kind === "dir" && snapshotTreeIsSubset(current, expectedTree);
      if (currentHash !== change.afterHash && currentHash !== preimageHash && !treeCompatible) {
        throw new ConflictError({ message: `refusing rollback because ${change.path} changed after apply`, conflicts: [change.path] });
      }
    }
    await writeJson(filePath, { version: 1, applicationId, status: "rolling-back", createdAt: journal.createdAt,
      entries: journal.changes.map((change) => ({ originalPath: change.path, backupPath: change.backupPath, createdAt: journal.createdAt, reason: change.afterHash ?? "<deleted>" })) });
    for (const change of [...journal.changes].reverse()) {
      await restoreSnapshot(change.path, preimages.get(change.path) ?? null);
    }
    await writeJson(filePath, { version: 1, applicationId, status: "rolled-back", createdAt: journal.createdAt,
      entries: journal.changes.map((change) => ({ originalPath: change.path, backupPath: change.backupPath, createdAt: journal.createdAt, reason: change.afterHash ?? "<deleted>" })) });
  });
};

const snapshotTreeIsSubset = (actual: Extract<PathSnapshot, { kind: "dir" }>, expected: Extract<PathSnapshot, { kind: "dir" }>): boolean => {
  if (actual.dirs.some((directory) => !expected.dirs.includes(directory))) return false;
  for (const [filePath, file] of Object.entries(actual.files)) {
    const expectedFile = expected.files[filePath];
    if (!expectedFile || expectedFile.sha256 !== file.sha256) return false;
  }
  return true;
};

const validateSnapshot = (snapshot: PathSnapshot | null, filePath: string): void => {
  const validateFile = (file: unknown, relative?: string): void => {
    if (file === null || typeof file !== "object" || Array.isArray(file)) throw new ValidationError({ message: "invalid rollback snapshot file", path: filePath });
    const item = file as Record<string, unknown>;
    if (Object.keys(item).sort().join(",") !== "bytes,mode,sha256" || typeof item["bytes"] !== "string" || typeof item["sha256"] !== "string" || !/^[a-f0-9]{64}$/.test(item["sha256"]) || typeof item["mode"] !== "number" || !Number.isInteger(item["mode"]) || item["mode"] < 0 || item["mode"] > 0o777) throw new ValidationError({ message: "invalid rollback snapshot file", path: filePath });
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
  if (Object.keys(snapshot).sort().join(",") !== "dirs,files,kind") throw new ValidationError({ message: "invalid rollback directory snapshot", path: filePath });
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

export interface AdoptOptions { readonly ids?: readonly string[]; readonly scope?: "shared" | "machine"; readonly targets?: readonly string[]; }

export const adoptItems = async (ctx: EngineContext, options: AdoptOptions = {}): Promise<{ adopted: readonly string[]; skipped: readonly string[] }> => {
  return withStateLock(ctx.stateDir, async () => {
  const syncConflicts = await detectSyncConflicts(ctx.storeRoot);
  if (syncConflicts.length > 0) throw new SyncConflictError({ message: "resolve sync conflicts before adopting", files: syncConflicts });
  const targets = await defaultTargets(ctx);
  const wanted = options.ids ? new Set(options.ids) : undefined;
  const adopted: string[] = [];
  const skipped: string[] = [];
  const targetManifests = new Map<string, ScopeManifest>();
  const ownership = await readOwnership(ctx.stateDir);
  const ownershipEntries: OwnershipEntry[] = [...ownership.entries];
  const skillCopies: { destination: string; snapshot: PathSnapshot }[] = [];
  for (const target of targets) {
    if (options.targets && !options.targets.includes(target.id)) continue;
    const adapterId = target.adapter ?? target.id as AdapterId;
    const adapter = ADAPTER_REGISTRY[adapterId];
    if (!adapter) continue;
    const layer = options.scope === "shared" ? path.join(ctx.storeRoot, "shared", "config.json") : path.join(ctx.storeRoot, "machines", ctx.machineId, "config.json");
    let manifest = targetManifests.get(layer);
    if (!manifest) {
      manifest = decodeScopeManifest((await readJson(layer)) ?? {});
      targetManifests.set(layer, manifest);
    }
    let skillNames: string[] = [];
    try { skillNames = await fs.readdir(target.skills); } catch { /* No native skills folder. */ }
    for (const id of skillNames.sort()) {
      if (wanted && !wanted.has(id)) continue;
      if (!ID_PATTERN.test(id)) { skipped.push(`${target.id}/${id}: invalid id`); continue; }
      if (Object.hasOwn(manifest.skills ?? {}, id)) { skipped.push(`${target.id}/${id}: manifest already contains id`); continue; }
      const source = path.join(target.skills, id);
      await (await containRoot(target.skills)).assertContained(source);
      const tree = await snapshotPath(source);
      if (tree === null || tree.kind !== "dir" || !Object.hasOwn(tree.files, "SKILL.md")) { skipped.push(`${target.id}/${id}: invalid or missing SKILL.md`); continue; }
      const destination = path.join(path.dirname(layer), "skills", id);
      await (await containRoot(path.dirname(layer))).assertContained(destination);
      if (await snapshotPath(destination) !== null) { skipped.push(`${target.id}/${id}: store skill destination already exists`); continue; }
      skillCopies.push({ destination, snapshot: tree });
      const skills: Record<string, SkillConfig> = Object.assign(Object.create(null) as Record<string, SkillConfig>, manifest.skills ?? {});
      skills[id] = { enabled: true, targets: [adapter.id] };
      manifest = { ...manifest, skills };
      targetManifests.set(layer, manifest);
      ownershipEntries.push({ id, kind: "skill", adapter: adapter.id, path: source, sha256: sha256Hex(canonicalJsonString(tree)), installedAt: now() });
      adopted.push(`${target.id}/${id}`);
    }
    let doc;
    try {
      await (await containRoot(path.dirname(target.config))).assertContained(target.config);
      doc = await adapter.readDocument(target.config);
    } catch { continue; }
    for (const entry of doc.readEntries()) {
      if (wanted && !wanted.has(entry.id)) continue;
      if (!ID_PATTERN.test(entry.id)) { skipped.push(`${target.id}/${entry.id}: invalid id`); continue; }
      const config = adapter.decodeMcp(entry.id, entry.value);
      if (config === null) { skipped.push(`${target.id}/${entry.id}: unsupported native shape`); continue; }
      manifest = targetManifests.get(layer) ?? manifest;
      const current = { ...(manifest.mcps ?? Object.create(null) as Record<string, typeof config>) };
      if (Object.hasOwn(current, entry.id)) { skipped.push(`${target.id}/${entry.id}: manifest already contains id`); continue; }
      current[entry.id] = { ...config, targets: [adapter.id] };
      targetManifests.set(layer, { ...manifest, mcps: current });
      ownershipEntries.push({ id: entry.id, kind: "mcp", adapter: adapter.id, path: target.config, sha256: sha256Hex(canonicalJsonString(entry.value)), installedAt: now() });
      adopted.push(`${target.id}/${entry.id}`);
    }
  }
  const storeGuard = await containRoot(ctx.storeRoot);
  const manifestOutputs = new Map<string, string>();
  const manifestPreimages = new Map<string, PathSnapshot | null>();
  for (const [filePath, manifest] of targetManifests) {
    await storeGuard.assertContained(filePath);
    manifestOutputs.set(filePath, canonicalJsonString(decodeScopeManifest(manifest)));
    manifestPreimages.set(filePath, await snapshotPath(filePath));
  }
  const ownershipPath = path.join(ctx.stateDir, "ownership.json");
  const writeOwnership = ownershipEntries.length !== ownership.entries.length;
  let ownershipPreimage: PathSnapshot | null = null;
  if (writeOwnership) {
    await (await containRoot(ctx.stateDir)).assertContained(ownershipPath);
    ownershipPreimage = await snapshotPath(ownershipPath);
  }
  for (const copy of skillCopies) {
    await storeGuard.assertContained(copy.destination);
    if (await snapshotPath(copy.destination) !== null) throw new ConflictError({ message: `adopt destination appeared during preflight: ${copy.destination}`, conflicts: [copy.destination] });
  }
  const copied: string[] = [];
  try {
    for (const copy of skillCopies) { copied.push(copy.destination); await restoreSnapshot(copy.destination, copy.snapshot); }
    for (const [filePath, contents] of manifestOutputs) await atomicWriteFile(filePath, contents, 0o600);
    if (writeOwnership) await writeJson(ownershipPath, { version: 1, entries: ownershipEntries });
  } catch (error) {
    for (const destination of copied.reverse()) await restoreSnapshot(destination, null).catch(() => undefined);
    for (const [filePath, before] of manifestPreimages) await restoreSnapshot(filePath, before).catch(() => undefined);
    if (writeOwnership) await restoreSnapshot(ownershipPath, ownershipPreimage).catch(() => undefined);
    throw error;
  }
  return { adopted: adopted.sort(), skipped: skipped.sort() };
  });
};

export const remapTarget = async (ctx: EngineContext, targetId: string, nextPaths: { readonly config?: string; readonly skills?: string }): Promise<void> => {
  if (!safeId(targetId)) throw new ValidationError({ message: "invalid target id" });
  await withStateLock(ctx.stateDir, async () => {
    const machinePath = path.join(ctx.stateDir, "machine.json");
    await (await containRoot(ctx.stateDir)).assertContained(machinePath);
    const raw = await readJson(machinePath);
    if (raw === undefined) throw new ValidationError({ message: "machine config is missing" });
    const decoded = decodeMachineLocalConfig(raw);
    const currentMapping = decoded.targets[targetId];
    if (!currentMapping) throw new ValidationError({ message: `unknown target ${targetId}` });
    const updated = { ...currentMapping, ...nextPaths };
    const updatedConfig = { ...decoded, targets: { ...decoded.targets, [targetId]: updated } };
    decodeMachineLocalConfig(updatedConfig);
    const ownership = await readOwnership(ctx.stateDir);
    const ownershipPath = path.join(ctx.stateDir, "ownership.json");
    const oldMachine = await snapshotPath(machinePath);
    const oldOwnership = await snapshotPath(ownershipPath);
    const moveCandidates = ownership.entries.filter((entry) => entry.kind === "skill" && entry.adapter === currentMapping.adapter && path.resolve(entry.path) === path.resolve(path.join(currentMapping.skills, entry.id))).map((entry) => ({
      source: entry.path, destination: path.join(updated.skills, entry.id), snapshot: null as PathSnapshot | null,
    })).filter((move) => path.resolve(move.source) !== path.resolve(move.destination));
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
    if (path.resolve(currentMapping.config) !== path.resolve(updated.config)) {
      const adapter = ADAPTER_REGISTRY[currentMapping.adapter];
      const ownedMcps = ownership.entries.filter((entry) => entry.kind === "mcp" && entry.adapter === currentMapping.adapter && path.resolve(entry.path) === path.resolve(currentMapping.config));
      if (ownedMcps.length > 0) {
        const sourceDoc = await adapter.readDocument(currentMapping.config);
        const destinationDoc = await adapter.readDocument(updated.config);
        const destinationIds = new Set(destinationDoc.readEntries().map((entry) => entry.id));
        for (const entry of ownedMcps) {
          const sourceEntry = sourceDoc.readEntries().find((item) => item.id === entry.id);
          if (!sourceEntry) continue;
          if (destinationIds.has(entry.id)) throw new ConflictError({ message: `remap MCP destination already contains ${entry.id}`, conflicts: [entry.id] });
          destinationDoc.setEntry(entry.id, sourceEntry.value);
          sourceDoc.removeEntry(entry.id);
        }
        nativeWrites.set(currentMapping.config, sourceDoc.render());
        nativeWrites.set(updated.config, destinationDoc.render());
        for (const configPath of nativeWrites.keys()) {
          await (await containRoot(path.dirname(configPath))).assertContained(configPath);
          nativePreimages.set(configPath, await snapshotPath(configPath));
        }
      }
    }
    const entries = ownership.entries.map((entry) => {
      const skillMove = moves.find((item) => path.resolve(item.source) === path.resolve(entry.path));
      if (skillMove) return { ...entry, path: skillMove.destination };
      if (entry.kind === "mcp" && path.resolve(entry.path) === path.resolve(currentMapping.config) && path.resolve(currentMapping.config) !== path.resolve(updated.config)) return { ...entry, path: updated.config };
      return entry;
    });
    try {
      for (const move of moves) if (move.snapshot !== null) {
        await restoreSnapshot(move.destination, move.snapshot);
        await restoreSnapshot(move.source, null);
      }
      for (const [configPath, contents] of nativeWrites) await atomicWriteFile(configPath, contents, 0o600);
      await writeJson(machinePath, updatedConfig);
      await writeJson(ownershipPath, { version: 1, entries });
    } catch (error) {
      for (const move of [...moves].reverse()) if (move.snapshot !== null) {
        await restoreSnapshot(move.source, move.snapshot).catch(() => undefined);
        await restoreSnapshot(move.destination, null).catch(() => undefined);
      }
      for (const [configPath, snapshot] of nativePreimages) await restoreSnapshot(configPath, snapshot).catch(() => undefined);
      await restoreSnapshot(machinePath, oldMachine).catch(() => undefined);
      await restoreSnapshot(ownershipPath, oldOwnership).catch(() => undefined);
      throw error;
    }
  });
};

export interface DoctorOptions { readonly checkExecutables?: boolean; }
export interface DoctorResult { readonly ok: boolean; readonly findings: readonly { readonly level: "error" | "warning"; readonly message: string }[]; }

const resolveExecutableOnPath = async (command: string): Promise<string | null> => {
  const candidates = (process.env[process.platform === "win32" ? "PATH" : "PATH"] ?? "").split(path.delimiter);
  for (const dir of candidates) {
    const file = path.join(dir, command);
    try { await fs.access(file, fsConstants.X_OK); return await fs.realpath(file); } catch { /* Try next PATH entry. */ }
    if (process.platform === "win32") {
      for (const ext of (process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT").split(";")) {
        try { await fs.access(`${file}${ext}`, fsConstants.F_OK); return await fs.realpath(`${file}${ext}`); } catch { /* Try next extension. */ }
      }
    }
  }
  return null;
};

const executableOnPath = async (command: string): Promise<boolean> => (await resolveExecutableOnPath(command)) !== null;

export const runDoctor = async (ctx: EngineContext, options: DoctorOptions = {}): Promise<DoctorResult> => {
  const findings: { level: "error" | "warning"; message: string }[] = [];
  for (const file of await detectSyncConflicts(ctx.storeRoot)) findings.push({ level: "error", message: `sync conflict file: ${file}` });
  const targets = await defaultTargets(ctx);
  const scope = await resolveScope(ctx.storeRoot, ctx.machineId);
  for (const target of targets) {
    try {
      await fs.access(path.dirname(target.config));
    } catch { findings.push({ level: "warning", message: `target config directory is missing: ${target.id}` }); }
    try { await fs.access(target.skills); }
    catch { findings.push({ level: "warning", message: `target skills directory is missing: ${target.id}` }); }
    const adapterId = target.adapter ?? target.id as AdapterId;
    const adapter = ADAPTER_REGISTRY[adapterId];
    if (!adapter) { findings.push({ level: "warning", message: `unknown adapter for ${target.id}` }); continue; }
    if (adapter.id === "cursor") {
      const agentPath = await resolveExecutableOnPath("agent");
      if (agentPath !== null && !isCursorAgentCli(agentPath)) findings.push({ level: "warning", message: "agent resolves to a different product; Cursor CLI checks were skipped." });
    }
    if (target.id.startsWith("t3-antigravity-")) {
      const home = process.env["HOME"] ?? process.env["USERPROFILE"] ?? "";
      const expectedRoot = path.join(home, ".t3", "userdata", "providers", "antigravity");
      if (!home || !path.resolve(target.config).startsWith(`${path.resolve(expectedRoot)}${path.sep}`)) findings.push({ level: "warning", message: `T3 provider home for ${target.id} differs from the current provider path; rediscover targets.` });
    }
    try {
      await (await containRoot(path.dirname(target.config))).assertContained(target.config);
      const doc = await adapter.readDocument(target.config);
      for (const mcp of doc.legacyEntries ?? []) findings.push({ level: "warning", message: `OpenCode ${mcp} uses legacy mcp.servers format; move it to top-level mcp.${mcp}.` });
      const warnings = adapter.doctorWarnings?.(target, doc.readEntries()) ?? [];
      for (const message of warnings) findings.push({ level: "warning", message });
      if (options.checkExecutables !== false) {
        for (const entry of doc.readEntries()) {
          const commandValue = entry.value["command"];
          const command = typeof commandValue === "string" ? commandValue : Array.isArray(commandValue) && typeof commandValue[0] === "string" ? commandValue[0] : undefined;
          if (command && !path.isAbsolute(command) && !(await executableOnPath(command))) findings.push({ level: "warning", message: `local executable is missing for ${target.id}/${entry.id}` });
        }
      }
    } catch (error) { findings.push({ level: "error", message: `cannot read target config for ${target.id}: ${error instanceof Error ? error.message : String(error)}` }); }
    for (const [id, item] of Object.entries(scope.mcps)) {
      if (!item.enabled || (item.config.targets && !item.config.targets.includes(adapter.id))) continue;
      const config = item.config;
      const nativeOAuth = config.auth === "oauth" || config.oauth?.mode === "native";
      if (nativeOAuth && !adapter.capabilities.supportsRemoteOAuth) findings.push({ level: "warning", message: `${adapter.displayName} does not support native OAuth for ${id}; use proxy-managed auth.` });
      if (nativeOAuth && adapter.capabilities.loginCommandHint) findings.push({ level: "warning", message: `After applying ${id}, run ${adapter.capabilities.loginCommandHint}.` });
      if (config.oauth?.mode === "proxy") continue;
      const refs = [...(config.env_refs ?? []), ...Object.values(config.header_refs ?? {}), ...(config.bearer_env ? [config.bearer_env] : []), ...(config.oauth?.client_secret_env ? [config.oauth.client_secret_env] : [])];
      for (const ref of refs) if (process.env[ref] === undefined) findings.push({ level: "warning", message: `environment reference ${ref} is missing for ${adapter.displayName}/${id}` });
    }
  }
  for (const shadow of await detectShadowMcps(targets)) findings.push({ level: "warning", message: `${shadow.reason}: ${shadow.targetId}/${shadow.mcpId}` });
  return { ok: findings.every((item) => item.level !== "error"), findings };
};

export interface VerifyOptions {
  readonly run?: (command: readonly string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<{ readonly code: number; readonly output: string }>;
  readonly resolveExecutable?: (name: string) => Promise<string | null>;
  readonly timeoutMs?: number;
}
export interface VerifyResult { readonly targetId: string; readonly status: "verified" | "failed" | "skipped"; readonly message: string; }

const execFilePromise = promisify(execFile);
const defaultRunner = async (command: readonly string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<{ code: number; output: string }> => {
  const [bin, ...args] = command;
  if (!bin) return { code: 127, output: "empty command" };
  try {
    const result = await execFilePromise(bin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024, env: { ...process.env, ...env } });
    return { code: 0, output: `${result.stdout}${result.stderr}`.slice(0, 16_384) };
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === "number" ? e.code : 1, output: `${e.stdout ?? ""}${e.stderr ?? ""}`.slice(0, 16_384) };
  }
};

export const runVerify = async (ctx: EngineContext, options: VerifyOptions = {}): Promise<readonly VerifyResult[]> => {
  const results: VerifyResult[] = [];
  const run = options.run ?? defaultRunner;
  const resolveExecutable = options.resolveExecutable ?? resolveExecutableOnPath;
  for (const target of await defaultTargets(ctx)) {
    const adapterId = target.adapter ?? target.id as AdapterId;
    const adapter = ADAPTER_REGISTRY[adapterId];
    if (!adapter) { results.push({ targetId: target.id, status: "skipped", message: "unknown adapter" }); continue; }
    const command = adapter.capabilities.verifyCommand;
    const env: NodeJS.ProcessEnv = {};
    const targetHome = adapterId === "codex" || adapterId === "cursor"
      ? path.dirname(path.dirname(target.config))
      : adapterId === "opencode"
        ? path.dirname(path.dirname(path.dirname(target.config)))
        : adapterId === "antigravity"
          ? path.dirname(path.dirname(path.dirname(target.config)))
          : path.dirname(target.config);
    env["HOME"] = targetHome;
    env["USERPROFILE"] = targetHome;
    if (adapterId === "codex") env["CODEX_HOME"] = path.dirname(target.config);
    if (adapterId === "opencode") env["XDG_CONFIG_HOME"] = path.dirname(path.dirname(target.config));
    if (adapterId === "antigravity") env["GEMINI_CLI_HOME"] = path.dirname(path.dirname(target.config));
    if (adapterId === "claude-code") env["CLAUDE_CONFIG_DIR"] = path.dirname(target.config);
    if (command[0] === "agent") {
      const resolved = await resolveExecutable("agent");
      if (!resolved) { results.push({ targetId: target.id, status: "skipped", message: "agent not found on PATH; skipping Cursor verification" }); continue; }
      let identity = await run([resolved, "--version"], Math.min(Math.max(options.timeoutMs ?? 5_000, 100), 30_000), env);
      if (!/cursor/i.test(identity.output)) identity = await run([resolved, "--help"], Math.min(Math.max(options.timeoutMs ?? 5_000, 100), 30_000), env);
      if (identity.code !== 0 || !/cursor/i.test(identity.output)) { results.push({ targetId: target.id, status: "skipped", message: "agent did not identify itself as Cursor; skipping verification" }); continue; }
      const result = await run([resolved!, ...command.slice(1)], Math.min(Math.max(options.timeoutMs ?? 5_000, 100), 30_000), env);
      results.push({ targetId: target.id, status: result.code === 0 ? "verified" : "failed", message: result.code === 0 ? "native CLI responded" : `native CLI exited ${result.code}` });
      continue;
    } else if (!(await resolveExecutable(command[0]!))) {
      results.push({ targetId: target.id, status: "skipped", message: `${command[0]} not found on PATH` }); continue;
    }
    const resolved = await resolveExecutable(command[0]!);
    const result = await run([resolved!, ...command.slice(1)], Math.min(Math.max(options.timeoutMs ?? 5_000, 100), 30_000), env);
    results.push({ targetId: target.id, status: result.code === 0 ? "verified" : "failed", message: result.code === 0 ? "native CLI responded" : `native CLI exited ${result.code}` });
  }
  return results;
};
