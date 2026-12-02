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
  atomicWriteFile, canonicalJsonString, containRoot, detectSyncConflicts, restoreSnapshot,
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
  try { handle = await fs.open(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new LockError({ message: "another Trousse operation holds the state lock", lockPath });
    throw error;
  }
  await handle.writeFile(`${process.pid}\n${Date.now()}\n`);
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
      const movedOwnership = ownership.entries.some((entry) => entry.kind === "skill" && entry.id === id && entry.adapter === adapter.id && path.resolve(entry.path) !== path.resolve(destination));
      const current = await snapshotPath(destination);
      const desiredTree = skill.directory ? await snapshotPath(skill.directory) : null;
      const currentHash = current ? sha256Hex(canonicalJsonString(current)) : undefined;
      const desiredHash = desiredTree ? sha256Hex(canonicalJsonString(desiredTree)) : undefined;
      const action = current === null ? "create" : currentHash === desiredHash ? "unchanged" : "update";
      if (current && !owned) conflicts.push(`unmanaged skill collision: ${target.id}/${id}`);
      if (movedOwnership) conflicts.push(`target mapping changed for skill ${id} on ${target.id}; run remap`);
      if (owned && (!current || (owned.sha256 && owned.sha256 !== currentHash))) conflicts.push(`managed skill content edited or missing: ${target.id}/${id}`);
      actions.push({ kind: "skill", id, targetId: target.id, action, path: destination, beforeHash: currentHash, afterHash: desiredHash });
    }
    for (const [id, mcp] of Object.entries(scope.mcps)) {
      if (!mcp.enabled || (mcp.config.targets && !mcp.config.targets.includes(adapter.id))) continue;
      const config = scope.mcps[id]!.config;
      const nativeConfig = adapter.encodeMcp(id, config);
      const current = nativeEntries.get(id);
      const owned = ownership.entries.find((entry) => entry.kind === "mcp" && entry.id === id && entry.adapter === adapter.id && path.resolve(entry.path) === path.resolve(target.config));
      const movedOwnership = ownership.entries.some((entry) => entry.kind === "mcp" && entry.id === id && entry.adapter === adapter.id && path.resolve(entry.path) !== path.resolve(target.config));
      const after = canonicalJsonString(nativeConfig);
      const before = current ? canonicalJsonString(current.value) : null;
      const action = before === null ? "create" : before === after ? "unchanged" : "update";
      desired.add(`mcp:${target.id}:${id}`);
      if (current && !owned) conflicts.push(`unmanaged MCP collision: ${target.id}/${id}`);
      if (movedOwnership) conflicts.push(`target mapping changed for MCP ${id} on ${target.id}; run remap`);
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
  const data = { actions, conflicts: [...new Set(conflicts)].sort(), warnings: [...new Set(warnings)].sort() };
  return { ...data, planDigest: sha256Hex(canonicalJsonString(data)) };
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
      if (mcp?.enabled) doc.setEntry(action.id, adapter.encodeMcp(action.id, mcp.config));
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
    const backupDir = path.join(guard.root, "backups", "snapshots", appId);
    const targets = await defaultTargets(ctx);
    const configOutputs = await collectDesiredConfig(ctx, targets, plan);
    const skillOutputs = await collectDesiredSkills(ctx, targets, plan);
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
    await fs.rm(path.join(dir, "snapshots", journal.applicationId), { recursive: true, force: true });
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
  if (!safeId(applicationId)) throw new ValidationError({ message: "invalid application id" });
  await withStateLock(ctx.stateDir, async () => {
    const filePath = journalPath(ctx, applicationId);
    const guard = await containRoot(ctx.stateDir);
    await guard.assertContained(filePath);
    const journal = parseJournal(await readJson(filePath));
    if (journal.applicationId !== applicationId || journal.status === "rolled-back") return;
    const targets = await defaultTargets(ctx);
    for (const change of journal.changes) {
      const resolved = path.resolve(change.path);
      const allowed = resolved === path.resolve(path.join(ctx.stateDir, "ownership.json")) || targets.some((target) => {
        if (resolved === path.resolve(target.config)) return true;
        const relative = path.relative(path.resolve(target.skills), resolved);
        return relative !== "" && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) && !relative.includes(path.sep) && ID_PATTERN.test(relative);
      });
      if (!allowed) throw new ValidationError({ message: "backup journal contains a path outside configured targets", path: change.path });
      await (await containRoot(path.dirname(change.path))).assertContained(change.path);
      await guard.assertContained(change.backupPath);
    }
    if (journal.status === "applied") {
      for (const change of journal.changes) {
        const current = await snapshotPath(change.path);
        const currentHash = current?.kind === "file" ? current.sha256 : snapshotDigest(current);
        if (currentHash !== change.afterHash) {
          throw new ConflictError({ message: `refusing rollback because ${change.path} changed after apply`, conflicts: [change.path] });
        }
      }
    }
    await writeJson(filePath, { version: 1, applicationId, status: "rolling-back", createdAt: journal.createdAt,
      entries: journal.changes.map((change) => ({ originalPath: change.path, backupPath: change.backupPath, createdAt: journal.createdAt, reason: change.afterHash ?? "<deleted>" })) });
    for (const change of [...journal.changes].reverse()) {
      await restoreSnapshot(change.path, await loadSnapshot(change.backupPath));
    }
    await writeJson(filePath, { version: 1, applicationId, status: "rolled-back", createdAt: journal.createdAt,
      entries: journal.changes.map((change) => ({ originalPath: change.path, backupPath: change.backupPath, createdAt: journal.createdAt, reason: change.afterHash ?? "<deleted>" })) });
  });
};

export interface AdoptOptions { readonly ids?: readonly string[]; readonly scope?: "shared" | "machine"; readonly targets?: readonly string[]; }

export const adoptItems = async (ctx: EngineContext, options: AdoptOptions = {}): Promise<{ adopted: readonly string[]; skipped: readonly string[] }> => {
  return withStateLock(ctx.stateDir, async () => {
  const targets = await defaultTargets(ctx);
  const wanted = options.ids ? new Set(options.ids) : undefined;
  const adopted: string[] = [];
  const skipped: string[] = [];
  const targetManifests = new Map<string, ScopeManifest>();
  const ownership = await readOwnership(ctx.stateDir);
  const ownershipEntries: OwnershipEntry[] = [...ownership.entries];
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
      await restoreSnapshot(destination, tree);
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
      ownershipEntries.push({ id: entry.id, kind: "mcp", adapter: adapter.id, path: target.config, sha256: sha256Hex(canonicalJsonString(adapter.encodeMcp(entry.id, config))), installedAt: now() });
      adopted.push(`${target.id}/${entry.id}`);
    }
  }
  const storeGuard = await containRoot(ctx.storeRoot);
  for (const [filePath, manifest] of targetManifests) {
    await storeGuard.assertContained(filePath);
    await writeJson(filePath, decodeScopeManifest(manifest));
  }
  if (ownershipEntries.length !== ownership.entries.length) {
    const ownershipPath = path.join(ctx.stateDir, "ownership.json");
    await (await containRoot(ctx.stateDir)).assertContained(ownershipPath);
    await writeJson(ownershipPath, { version: 1, entries: ownershipEntries });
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
    const ownership = await readOwnership(ctx.stateDir);
    const ownershipPath = path.join(ctx.stateDir, "ownership.json");
    const oldMachine = await snapshotPath(machinePath);
    const oldOwnership = await snapshotPath(ownershipPath);
    const moveCandidates = ownership.entries.filter((entry) => entry.adapter === currentMapping.adapter && (
      entry.kind === "skill" ? path.resolve(entry.path) === path.resolve(path.join(currentMapping.skills, entry.id)) : path.resolve(entry.path) === path.resolve(currentMapping.config)
    )).map((entry) => ({
      source: entry.path,
      destination: entry.kind === "skill" ? path.join(updated.skills, entry.id) : updated.config,
      snapshot: null as PathSnapshot | null,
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
    const entries = ownership.entries.map((entry) => {
      const move = moves.find((item) => path.resolve(item.source) === path.resolve(entry.path));
      return move ? { ...entry, path: move.destination } : entry;
    });
    try {
      for (const move of moves) if (move.snapshot !== null) {
        await restoreSnapshot(move.destination, move.snapshot);
        await restoreSnapshot(move.source, null);
      }
      await writeJson(machinePath, updatedConfig);
      await writeJson(ownershipPath, { version: 1, entries });
    } catch (error) {
      for (const move of [...moves].reverse()) if (move.snapshot !== null) {
        await restoreSnapshot(move.source, move.snapshot).catch(() => undefined);
        await restoreSnapshot(move.destination, null).catch(() => undefined);
      }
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
  readonly run?: (command: readonly string[], timeoutMs: number) => Promise<{ readonly code: number; readonly output: string }>;
  readonly resolveExecutable?: (name: string) => Promise<string | null>;
  readonly timeoutMs?: number;
}
export interface VerifyResult { readonly targetId: string; readonly status: "verified" | "failed" | "skipped"; readonly message: string; }

const execFilePromise = promisify(execFile);
const defaultRunner = async (command: readonly string[], timeoutMs: number): Promise<{ code: number; output: string }> => {
  const [bin, ...args] = command;
  if (!bin) return { code: 127, output: "empty command" };
  try {
    const result = await execFilePromise(bin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 });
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
    if (command[0] === "agent") {
      const resolved = await resolveExecutable("agent");
      if (!isCursorAgentCli(resolved)) { results.push({ targetId: target.id, status: "skipped", message: "agent is missing or belongs to another product; skipping Cursor verification" }); continue; }
    } else if (!(await resolveExecutable(command[0]!))) {
      results.push({ targetId: target.id, status: "skipped", message: `${command[0]} not found on PATH` }); continue;
    }
    const result = await run(command, Math.min(Math.max(options.timeoutMs ?? 5_000, 100), 30_000));
    results.push({ targetId: target.id, status: result.code === 0 ? "verified" : "failed", message: result.code === 0 ? "native CLI responded" : `native CLI exited ${result.code}` });
  }
  return results;
};
