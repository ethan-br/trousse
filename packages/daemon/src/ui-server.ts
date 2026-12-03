import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import {
  ID_PATTERN, TARGET_ID_PATTERN, ADAPTER_IDS, atomicWriteFile, canonicalJsonString, canonicalizePath, computeStoreRevision, containRoot, decodeMachineLocalConfig, decodeScopeManifest, withStateLock, snapshotPath, restoreSnapshot, sha256Hex,
  ADAPTER_REGISTRY, adoptItemsWithStateLockHeld, discoverTargets, exportBundle, grokPathIdentity, importBundle, isProviderDefaultMcp, isTrousseManagedNative, listAdoptionTargets, planMachine, applyPlan, rollbackApplication, remapTarget, runDoctor, runVerify, VaultLockedError,
  assertNoInterruptedJournals, ConflictError, listApplications, localDaemonStatus,
  resolveScope, validateSkillFrontmatter, isPortableRelativePath, normalizeMachineDisplayName,
} from "@trousse/core";
import type { AdapterId, EngineContext, McpConfig, ScopeManifest, PathSnapshot } from "@trousse/core";
import { authorizeOAuth, ensureVaultKey, makeLiveKeychain, makeVaultService, oauthTokenId, withFileLock, type VaultApi } from "@trousse/proxy";
import { serveEmbeddedAsset } from "./embedded-web";
import { configureFolderSync, configureHubSync, defaultFolderStorePath, getSyncOverview, isValidPeerRpcResult, validateHubUrl, type PeerRpcMethod } from "@trousse/sync";

export interface UiHubContext {
  readonly ownerAuthorized: (request: Request, modifying?: boolean) => boolean;
  readonly invokePeerRpc: (machineId: string, method: PeerRpcMethod, input?: unknown) => Promise<unknown>;
  readonly broadcastStoreUpdated: () => Promise<void>;
  readonly broadcastVaultUpdated?: () => Promise<void>;
  readonly subscribeEvents: (listener: (event: unknown) => void) => () => void;
  readonly listPeers?: () => readonly { machine_id: string; label: string; revoked_at: string | null; last_seen_at: string | null; applied_revision: string | null; drift_summary_json: string | null; online: number }[];
  readonly runWriteLock?: <A>(fn: () => Promise<A>) => Promise<A>;
  readonly sessionToken?: (request: Request) => string | undefined;
  readonly sessionValid?: (token: string) => boolean;
}
export interface UiServerOptions {
  readonly storeRoot: string; readonly stateDir: string; readonly machineId?: string; readonly mode?: "local" | "hub";
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly port?: number; readonly hostname?: string; readonly hub?: UiHubContext; readonly vault?: VaultApi;
  readonly publicOrigin?: string; readonly localMachine?: string;
  readonly staticDir?: string; readonly webAssets?: Readonly<Record<string, { readonly contentType: string; readonly base64: string; readonly cacheControl: string }>>;
  readonly writeSkillFile?: (file: string, data: string | Uint8Array, mode?: number) => Promise<void>;
}
type LocalSession = { token: string; csrf: string; expires: number };
class AdoptionInlineCredentialsError extends Error {}
class SyncRestartRequiredError extends Error {}
const json = (body: unknown, status = 200, headers?: Record<string, string>) => Response.json(body, { status, headers });
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const validScope = (scope: string): boolean => scope === "shared" || /^machine:[a-z0-9][a-z0-9_-]{0,63}$/.test(scope);
const secretKey = /authorization|token|(?:api[-_]?)?key|secret|cookie|pass|pwd|credential|cred|bearer|\bpat\b|private[-_]?key|refresh[-_]?token|access[-_]?token|client[-_]?secret|session|jwt|sig/i;
const urlField = (key: string) => /(?:url|uri|resource)$/i.test(key);
const credentialFlag = /^--?(?:[a-z0-9]*[-_]*)?(?:client[-_]?secret|secret|token|api[-_]?key|apikey|password|passwd|pwd|pass|auth|bearer|pat|access[-_]?token|refresh[-_]?token|private[-_]?key|credential|cookie|sig|key|k|p)$/i;
const looksSecret = (value: unknown): boolean => typeof value === "string" && (/^Bearer\s+\S+/i.test(value) || /(?:^|\s)Bearer\s+\S+/i.test(value) || /^(?:sk-[A-Za-z0-9_-]{3,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.)/i.test(value) || (value.length >= 20 && !/\s/.test(value) && /^[A-Za-z0-9._~+/=-]+$/.test(value)));
const secretUrl = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  try { const url = new URL(value); if (url.username || url.password) return true; for (const [key, item] of url.searchParams) if (item !== "redacted" && (secretKey.test(key) || looksSecret(item))) return true; } catch {}
  return false;
};
const isSplitCredentialFlag = (arg: unknown): arg is string => typeof arg === "string" && !arg.includes("=") && credentialFlag.test(arg);
const sanitizeArgs = (args: readonly unknown[]): unknown[] => args.map((item, index, all) => {
  if (typeof item !== "string") return item;
  const eq = item.indexOf("=");
  const flag = eq < 0 ? item : item.slice(0, eq);
  if (credentialFlag.test(flag) && eq >= 0) return `${flag}=<redacted>`;
  if (index > 0 && isSplitCredentialFlag(all[index - 1])) return "<redacted>";
  return looksSecret(item) ? "<redacted>" : item;
});
const secretArgs = (value: unknown): boolean => Array.isArray(value) && sanitizeArgs(value).some((item, index) => item !== value[index]);
const sanitizeUrl = (value: string): string => {
  const url = new URL(value);
  url.username = "";
  url.password = "";
  const entries = [...url.searchParams.entries()];
  url.search = "";
  for (const [name, entry] of entries) url.searchParams.append(name, secretKey.test(name) || looksSecret(entry) ? "redacted" : entry);
  return url.toString();
};
const manifestHasInlineCredentials = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(manifestHasInlineCredentials);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(([key, child]) =>
    ((key === "headers" || key === "env") && child && typeof child === "object" && !Array.isArray(child) && Object.entries(child as Record<string, unknown>).some(([name, entry]) => (secretKey.test(name) && entry !== "<redacted>") || looksSecret(entry))) ||
    (key === "args" && secretArgs(child)) || (urlField(key) && secretUrl(child)) || manifestHasInlineCredentials(child));
}
const sanitizeManifestForClient = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(sanitizeManifestForClient) as T;
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (urlField(key) && secretUrl(child)) {
      try { out[key] = sanitizeUrl(String(child)); }
      catch { out[key] = String(child); }
    }
    else if (key === "args" && secretArgs(child)) out[key] = sanitizeArgs(child as unknown[]);
    else if ((key === "headers" || key === "env") && child && typeof child === "object" && !Array.isArray(child)) {
      out[key] = Object.fromEntries(Object.entries(child as Record<string, unknown>).map(([name, entry]) => [name, secretKey.test(name) || looksSecret(entry) ? "<redacted>" : entry]));
    } else out[key] = sanitizeManifestForClient(child);
  }
  return out as T;
};
const restoreArgs = (next: unknown[], previous: unknown): unknown[] => {
  const old = Array.isArray(previous) ? previous : [];
  const sanitizedOld = sanitizeArgs(old);
  return next.map((value, index) => {
    if (typeof value !== "string") return value;
    const eq = value.indexOf("="); const flag = eq < 0 ? value : value.slice(0, eq);
    const oldValue = old[index];
    if (eq >= 0 && value.slice(eq + 1) === "<redacted>") {
      if (oldValue === undefined || typeof oldValue !== "string" || !oldValue.startsWith(`${flag}=`) || !credentialFlag.test(flag)) throw new Error("Redacted argument context changed");
      return oldValue;
    }
    if (value === "<redacted>") {
      if (index > 0 && isSplitCredentialFlag(next[index - 1]) && old[index - 1] === next[index - 1] && typeof oldValue === "string") return oldValue;
      if (!(index > 0 && isSplitCredentialFlag(old[index - 1])) && typeof oldValue === "string" && looksSecret(oldValue) && sanitizedOld[index] === "<redacted>") return oldValue;
      throw new Error("Redacted argument context changed");
    }
    if (looksSecret(value) || (isSplitCredentialFlag(value) && next[index + 1] !== undefined && next[index + 1] !== "<redacted>") || (credentialFlag.test(flag) && eq >= 0)) throw new Error("Inline credentials are not accepted; use credential references");
    return value;
  });
};
const restoreUrl = (value: string, previous: unknown): string => {
  let url: URL;
  try { url = new URL(value); } catch { return value; }
  let old: URL | undefined;
  if (typeof previous === "string") { try { old = new URL(previous); } catch { return value; } }
  if (old && (url.origin !== old.origin || url.pathname !== old.pathname)) return value;
  const queues = new Map<string, { value: string; redacted: boolean }[]>();
  if (old) {
    for (const [key, item] of old.searchParams.entries()) {
      const queue = queues.get(key) ?? [];
      queue.push({ value: item, redacted: secretKey.test(key) || looksSecret(item) });
      queues.set(key, queue);
    }
  }
  const entries = [...url.searchParams.entries()];
  url.search = "";
  for (const [key, item] of entries) {
    const prior = queues.get(key)?.shift();
    if (item !== "redacted" && (secretKey.test(key) || looksSecret(item))) throw new Error("Inline credentials are not accepted; use credential references");
    if (item === "redacted" && prior?.redacted) { url.searchParams.append(key, prior.value); continue; }
    if (item === "redacted" && (secretKey.test(key) || looksSecret(item))) throw new Error("Redacted argument context changed");
    url.searchParams.append(key, item);
  }
  return url.toString();
};
const preserveRedacted = (next: unknown, previous: unknown): unknown => {
  if (Array.isArray(next)) return next.map((item, index) => preserveRedacted(item, Array.isArray(previous) ? previous[index] : undefined));
  if (!next || typeof next !== "object") return next;
  const result: Record<string, unknown> = {};
  const prior = previous && typeof previous === "object" && !Array.isArray(previous) ? previous as Record<string, unknown> : {};
  for (const [field, raw] of Object.entries(next as Record<string, unknown>)) {
    if (urlField(field) && raw !== "<redacted>" && secretUrl(raw)) throw new Error("Inline credentials are not accepted; use credential references");
    if (urlField(field) && typeof raw === "string" && raw !== "<redacted>") { result[field] = restoreUrl(raw, prior[field]); continue; }
    if (urlField(field) && raw !== "<redacted>" && secretUrl(raw)) throw new Error("Inline credentials are not accepted; use credential references");
    if ((urlField(field) && raw === "<redacted>") || (field === "args" && Array.isArray(raw))) {
      const old = prior[field];
      if (urlField(field) && raw === "<redacted>" && old !== undefined) result[field] = old;
      else if (field === "args" && Array.isArray(raw)) result[field] = restoreArgs(raw, old);
      else result[field] = raw;
    } else if ((field === "headers" || field === "env") && raw && typeof raw === "object" && !Array.isArray(raw)) {
      const old = prior[field] && typeof prior[field] === "object" ? prior[field] as Record<string, unknown> : {};
      const values: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (value === "<redacted>" && Object.prototype.hasOwnProperty.call(old, key)) values[key] = old[key];
        else if (secretKey.test(key) || looksSecret(value)) throw new Error("Inline credentials are not accepted; use header_refs, env_refs, or bearer_env");
        else values[key] = value;
      }
      result[field] = values;
    } else result[field] = preserveRedacted(raw, prior[field]);
  }
  return result;
};
const scopePath = (store: string, scope: string) => path.join(store, scope === "shared" ? "shared" : `machines/${scope.slice(8)}`);
const readJson = async (file: string, fallback: unknown = {}) => { try { return JSON.parse(await fs.readFile(file, "utf8")) as unknown; } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback; throw e; } };
// Keep the label beside the manifest so older clients can read the same scope.
const machineNamePath = (scopeDir: string): string => path.join(scopeDir, "machine-name.json");
const folderMachineScopes = async (storeRoot: string, localMachine: string) => {
  const guard = await containRoot(storeRoot);
  const root = path.join(guard.root, "machines");
  const ids = new Set([localMachine]);
  await guard.assertContained(root);
  try {
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && ID_PATTERN.test(entry.name)) ids.add(entry.name);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const scopes: { id: string; name: string; manifest: ScopeManifest }[] = [];
  for (const id of [...ids].sort()) {
    try {
      const scopeDir = path.join(root, id);
      const configFile = path.join(scopeDir, "config.json");
      const nameFile = machineNamePath(scopeDir);
      await guard.assertContained(configFile);
      await guard.assertContained(nameFile);
      const metadata = await readJson(nameFile, null).catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      const displayName = metadata && typeof metadata === "object" && "displayName" in metadata
        ? normalizeMachineDisplayName(metadata.displayName)
        : undefined;
      scopes.push({ id, name: displayName ?? id, manifest: decodeUiManifest(await readJson(configFile)) });
    } catch (error) {
      if (id === localMachine) throw error;
      // An unreadable sibling scope must not block access to the local workspace.
    }
  }
  return scopes;
};
const uiTransactionTails = new Map<string, Promise<void>>();
const localOperationTails = new Map<string, Promise<void>>();
const withKeyedTail = async <T>(tails: Map<string, Promise<void>>, key: string, fn: () => Promise<T>): Promise<T> => {
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.then(() => gate);
  tails.set(key, queued);
  await previous;
  try { return await fn(); }
  finally { release(); if (tails.get(key) === queued) tails.delete(key); }
};
const withLocalOperationQueue = async <T>(stateDir: string, fn: () => Promise<T>): Promise<T> => {
  await fs.mkdir(stateDir, { recursive: true });
  return withKeyedTail(localOperationTails, await fs.realpath(stateDir), fn);
};
const UI_TX_LOCK_OPTIONS = { maxAttempts: 2400, retryDelayMs: 25 } as const;
const withUiTransactionLock = async <T>(stateDir: string, fn: () => Promise<T>): Promise<T> => withKeyedTail(uiTransactionTails, path.resolve(stateDir), async () => {
  await fs.mkdir(stateDir, { recursive: true });
  const canonical = await fs.realpath(stateDir);
  const run = () => withFileLock(path.join(canonical, "ui-tx.lock"), fn, UI_TX_LOCK_OPTIONS);
  return canonical === path.resolve(stateDir) ? run() : withKeyedTail(uiTransactionTails, canonical, run);
});
type UiTransaction = { treePath: string; tree: PathSnapshot | null; manifestPath: string; manifest: PathSnapshot | null };
type LegacyUiTransaction = { treePath: string; treeExisted: boolean; files: { relative: string; data: string }[]; manifestPath: string; manifest: string | null };
const fileSnapshotFromLegacy = (data: string): Extract<PathSnapshot, { kind: "file" }> => {
  const bytes = Buffer.from(data, "base64");
  return { kind: "file", bytes: bytes.toString("base64"), sha256: sha256Hex(bytes), mode: 0o600 };
};
const legacyTreeSnapshot = (files: { relative: string; data: string }[]): PathSnapshot => {
  const treeFiles = Object.create(null) as Record<string, { sha256: string; mode: number; bytes: string }>;
  const dirs: string[] = [];
  for (const file of files) {
    if (typeof file?.relative !== "string" || typeof file.data !== "string" || !isPortableRelativePath(file.relative)) throw new Error("Invalid legacy journal path");
    const snapshot = fileSnapshotFromLegacy(file.data);
    Object.defineProperty(treeFiles, file.relative, { value: { sha256: snapshot.sha256, mode: snapshot.mode, bytes: snapshot.bytes }, enumerable: true, writable: true, configurable: true });
    const parts = file.relative.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      const dir = parts.slice(0, index).join("/");
      if (!dirs.includes(dir)) dirs.push(dir);
    }
  }
  return { kind: "dir", files: treeFiles, dirs };
};
const decodeUiTransaction = (value: unknown): UiTransaction => {
  if (!value || typeof value !== "object") throw new Error("Invalid UI transaction journal");
  const tx = value as Partial<UiTransaction> & Partial<LegacyUiTransaction>;
  if (tx.tree === undefined && typeof tx.treeExisted === "boolean") {
    if (typeof tx.treePath !== "string" || typeof tx.manifestPath !== "string" || !Array.isArray(tx.files)) throw new Error("Invalid legacy UI transaction journal");
    const manifest = typeof tx.manifest === "string" ? fileSnapshotFromLegacy(tx.manifest) : null;
    if (tx.manifest !== null && typeof tx.manifest !== "string") throw new Error("Invalid legacy UI transaction journal");
    return { treePath: tx.treePath, tree: tx.treeExisted ? legacyTreeSnapshot(tx.files) : null, manifestPath: tx.manifestPath, manifest };
  }
  if (typeof tx.treePath !== "string" || typeof tx.manifestPath !== "string" || !("tree" in tx) || !("manifest" in tx)) throw new Error("Invalid UI transaction journal");
  return { treePath: tx.treePath, tree: tx.tree ?? null, manifestPath: tx.manifestPath, manifest: tx.manifest ?? null };
};
const rollbackUiTransaction = async (journalPath: string, tx: unknown): Promise<void> => {
  const decoded = decodeUiTransaction(tx);
  await restoreSnapshot(decoded.treePath, decoded.tree);
  await restoreSnapshot(decoded.manifestPath, decoded.manifest);
  await fs.rm(journalPath, { force: true });
};
const recoverPendingUiTransactionsUnlocked = async (stateDir: string, storeRoot: string): Promise<void> => {
  const txRoot = path.join(stateDir, "ui-tx"); await fs.mkdir(txRoot, { recursive: true }); const txGuard = await containRoot(stateDir); await txGuard.assertContained(txRoot);
  const storeGuard = await containRoot(storeRoot);
  for (const name of await fs.readdir(txRoot)) {
    if (!/^[a-f0-9]{24}\.json$/.test(name)) continue;
    const journalPath = path.join(txRoot, name); await txGuard.assertContained(journalPath);
    const tx = decodeUiTransaction(JSON.parse(await fs.readFile(journalPath, "utf8")));
    await storeGuard.assertContained(tx.treePath); await storeGuard.assertContained(tx.manifestPath);
    await rollbackUiTransaction(journalPath, tx);
  }
};
export const recoverPendingUiTransactions = async (stateDir: string, storeRoot: string): Promise<void> => {
  await withUiTransactionLock(stateDir, () => recoverPendingUiTransactionsUnlocked(stateDir, storeRoot));
};
const beginUiTransaction = async (stateDir: string, treePath: string, manifestPath: string): Promise<string> => {
  const tree = await snapshotPath(treePath); const manifest = await snapshotPath(manifestPath);
  const id = randomBytes(12).toString("hex"); const root = path.join(stateDir, "ui-tx"); await fs.mkdir(root, { recursive: true }); const file = path.join(root, `${id}.json`);
  await atomicWriteFile(file, JSON.stringify({ treePath, tree, manifestPath, manifest } satisfies UiTransaction), 0o600); return file;
};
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
const peerFailure = (error: unknown): Response => {
  const tagged = error as { code?: unknown; _tag?: unknown; message?: unknown };
  const message = typeof tagged?.message === "string" ? tagged.message.toLowerCase() : "";
  if (tagged?.code === "peer_upgrade_required") return json({ code: "peer_upgrade_required", message: "Update Trousse on this peer to use this operation from the Hub." }, 409);
  if (tagged?.code === "rpc_timeout" || message.includes("timeout")) return json({ code: "rpc_timeout", message: "Peer request timed out" }, 504);
  if (tagged?.code === "peer_offline" || message.includes("offline") || message.includes("disconnected") || message.includes("unavailable")) return json({ code: "peer_offline", message: "Peer is unavailable" }, 409);
  if (tagged?.code === "invalid_input") return json({ code: "invalid_input", message: "Peer request is invalid" }, 400);
  if (tagged?.code === "stale_plan" || tagged?._tag === "ConflictError" || message.includes("plan changed")) return json({ code: "stale_plan", message: "Plan changed; review it before applying" }, 409);
  return json({ code: "peer_error", message: "Peer request failed" }, 502);
};
const peerResult = (rpc: unknown): { ok: true; result: Record<string, unknown> } | { ok: false; error: string } => {
  if (!rpc || typeof rpc !== "object") return { ok: false, error: "invalid peer response" };
  const envelope = rpc as { ok?: unknown; result?: unknown; error?: unknown };
  if (envelope.ok !== true || !envelope.result || typeof envelope.result !== "object" || Array.isArray(envelope.result)) return { ok: false, error: typeof envelope.error === "string" ? envelope.error : "invalid peer response" };
  return { ok: true, result: envelope.result as Record<string, unknown> };
};
const peerRejected = (error: string): Response => {
  if (error === "stale_plan: interrupted_application") {
    return json({ code: "interrupted_application", message: "An operation on the peer was interrupted. Recover it in Application history before applying." }, 409);
  }
  return error.startsWith("stale_plan:") || /plan changed|conflict/i.test(error) ? json({ code: "stale_plan", message: "Plan changed; review it before applying" }, 409) : error.startsWith("invalid_input:") ? json({ code: "invalid_input", message: "Peer request is invalid" }, 400) : json({ code: "peer_error", message: "Peer request failed" }, 502);
};

export const createUiHandler = (options: UiServerOptions): ((request: Request) => Promise<Response | undefined>) => {
  const machineId = options.machineId ?? "default";
  if (!ID_PATTERN.test(machineId)) throw new Error("invalid machine id");
  const findPeer = (id: string) => options.hub?.listPeers?.().find(peer => peer.machine_id === id);
  const isPeerMachine = (id: string): boolean => options.mode === "hub" && findPeer(id)?.revoked_at === null;
  const machineSelectionError = (id: unknown): Response | undefined => {
    if (id === undefined) return undefined;
    if (typeof id !== "string" || !ID_PATTERN.test(id)) return json({ code: "invalid_machine_id", message: "Invalid machine ID" }, 400);
    if (options.mode === "hub") {
      const peer = findPeer(id);
      if (peer ? peer.revoked_at !== null : id !== machineId) {
        return json({ code: "machine_not_registered", message: "This machine ID is not registered with the Hub" }, 404);
      }
    } else if (id !== machineId) {
      return json({ code: "machine_scope_only", message: "This machine scope stores settings only. Select the local machine to review or apply changes." }, 409);
    }
    return undefined;
  };
  const validMachine = (id: unknown): boolean => id === undefined || (typeof id === "string" && ID_PATTERN.test(id) && (options.mode === "hub" ? isPeerMachine(id) : id === machineId));
  const invalidMachine = () => json({ code: "invalid_machine", message: "This machine is unavailable in this workspace." }, 400);
  const localTargetsOnly = () => json({ code: "local_targets_only", message: "Open the local workbench on the machine that owns these paths." }, 403);
  const sessions = new Map<string, LocalSession>();
  let syncSettingsChanged = false;
  const syncRestartRequired = () => json({ code: "sync_restart_required", message: "Restart the local Trousse UI before editing this workspace. The sync settings now point to a different store or machine." }, 409);
  const localSyncOverview = async () => {
    const overview = await getSyncOverview(options.stateDir, { machineId, storePath: options.storeRoot });
    const configuredPath = overview.mode === "hub" ? overview.cachePath : overview.storePath;
    const uiRestartRequired = overview.machineId !== machineId || (configuredPath !== undefined && path.resolve(configuredPath) !== path.resolve(options.storeRoot));
    return { role: "local", configurable: true, ...overview, uiRestartRequired };
  };
  const oauthFlows = new Map<string, { flow: Promise<unknown>; controller: AbortController }>();
  const eventListeners = new Set<(event: unknown) => void>();
  const broadcast = async () => {
    const event = { type: "store_updated", revision: await computeStoreRevision(options.storeRoot) };
    if (options.hub) await options.hub.broadcastStoreUpdated();
    else for (const listener of eventListeners) listener(event);
  };
  const queueStoreOperation = <T>(fn: () => Promise<T>): Promise<T> =>
    options.hub?.runWriteLock ? options.hub.runWriteLock(fn) : withLocalOperationQueue(options.stateDir, fn);
  const changeSyncSettings = <T>(change: () => Promise<T>) => queueStoreOperation(async () => {
    const result = await change();
    const overview = await localSyncOverview();
    syncSettingsChanged = overview.uiRestartRequired;
    return { result, overview };
  });
  const assertWorkspaceCurrent = () => {
    if (syncSettingsChanged) throw new SyncRestartRequiredError();
  };
  const withRecoveredUi = <T>(fn: () => Promise<T>, requireStateLock: boolean): Promise<T> => {
    const run = () => withUiTransactionLock(options.stateDir, async () => {
      await recoverPendingUiTransactionsUnlocked(options.stateDir, options.storeRoot);
      return fn();
    });
    return requireStateLock ? withStateLock(options.stateDir, run) : run();
  };
  const withWriteLock = <T>(fn: () => Promise<T>, requireStateLock = !options.hub?.runWriteLock): Promise<T> =>
    queueStoreOperation(() => {
      assertWorkspaceCurrent();
      return withRecoveredUi(fn, requireStateLock);
    });
  // Engine entry points acquire their own state lock. Keep the UI queue across
  // recovery and the operation while letting the engine take that lock itself.
  const withEngineOperation = <T>(fn: () => Promise<T>): Promise<T> => queueStoreOperation(async () => {
    assertWorkspaceCurrent();
    await withRecoveredUi(async () => {}, !options.hub?.runWriteLock);
    return fn();
  });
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
  const getContext = async (discoverWhenUnsaved = false): Promise<EngineContext> => {
    const machineConfigPath = path.join(options.stateDir, "machine.json");
    await (await containRoot(options.stateDir)).assertContained(machineConfigPath);
    const rawConfig = await readJson(machineConfigPath, null);
    const config = rawConfig === null ? undefined : decodeMachineLocalConfig(rawConfig);
    const targets = config ? Object.entries(config.targets).map(([id, t]) => ({ id, ...t })) : discoverWhenUnsaved ? await discoverTargets({ homeDir: options.homeDir, env: options.env }) : undefined;
    return { storeRoot: options.storeRoot, stateDir: options.stateDir, machineId, homeDir: options.homeDir, env: options.env, targets, machineConfigPath };
  };
  const apiGate = async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url); let pathname: string;
    try { pathname = url.pathname.split("/").map((part) => decodeURIComponent(part)).join("/"); } catch { return json({ code: "invalid_path", message: "Invalid request path" }, 400); }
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
    if (pathname === "/api/sync/settings") {
      if (request.method === "GET") {
        // Hub-hosted UI is reachable remotely. Report only its role and mode;
        // never expose host-local paths or peer credentials to remote owners.
        if (options.mode === "hub") return json({ role: "hub", mode: "hub", configurable: false });
        return json(await localSyncOverview());
      }
      if (request.method !== "POST") return json({ code: "method_not_allowed", message: "Use GET or POST for sync settings" }, 405);
      if (options.mode === "hub") return json({ code: "sync_settings_local_only", message: "Sync settings can only be changed in the local Trousse UI." }, 403);
      let body: Record<string, unknown>;
      try { const parsed = await request.json() as unknown; if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ code: "invalid_sync_settings", message: "Sync settings must be a JSON object." }, 400); body = parsed as Record<string, unknown>; }
      catch { return json({ code: "invalid_sync_settings", message: "Sync settings must be valid JSON." }, 400); }
      if (body.action === "folder") {
        if (Object.keys(body).some(key => !["action", "storePath"].includes(key)) || (body.storePath !== undefined && typeof body.storePath !== "string")) return json({ code: "invalid_sync_settings", message: "Folder settings accept only an optional store path." }, 400);
        try {
          const { result, overview } = await changeSyncSettings(() => configureFolderSync({
            stateDir: options.stateDir, machineId, ...(typeof body.storePath === "string" ? { storePath: body.storePath } : {}), defaultStorePath: defaultFolderStorePath(),
          }));
          return json({ ...overview, settingsSaved: true, staleCredentials: result.staleCredentials });
        } catch (error) { return json({ code: "invalid_sync_settings", message: error instanceof Error ? error.message : "Folder settings could not be saved." }, 400); }
      }
      if (body.action === "joinHub") {
        if (Object.keys(body).some(key => !["action", "hubUrl", "inviteToken", "allowInsecureRemote", "machineId", "label"].includes(key)) || typeof body.hubUrl !== "string" || typeof body.inviteToken !== "string" || (body.allowInsecureRemote !== undefined && typeof body.allowInsecureRemote !== "boolean") || (body.machineId !== undefined && typeof body.machineId !== "string") || (body.label !== undefined && typeof body.label !== "string")) return json({ code: "invalid_sync_settings", message: "Hub setup requires a URL and invite token." }, 400);
        try { validateHubUrl(body.hubUrl, body.allowInsecureRemote === true); }
        catch (error) { return json({ code: "invalid_hub_url", message: error instanceof Error ? error.message : "Enter a valid Hub URL." }, 400); }
        const requestedMachineId = typeof body.machineId === "string" ? body.machineId : machineId;
        if (!ID_PATTERN.test(requestedMachineId)) return json({ code: "invalid_machine_id", message: "Machine ID must start with a lowercase letter or number and use only lowercase letters, numbers, hyphens, or underscores (64 characters maximum)." }, 400);
        if (typeof body.label === "string" && (body.label.trim().length > 128 || /[\u0000-\u001f\u007f]/.test(body.label))) return json({ code: "invalid_machine_name", message: "Display name must be 128 characters or fewer and contain no control characters." }, 400);
        const { hubUrl, inviteToken } = body;
        if (inviteToken.trim() === "" || body.inviteToken.length > 1024 || /[\u0000-\u0020\u007f]/.test(body.inviteToken)) return json({ code: "invalid_invite_token", message: "Enter the full invite token without spaces (1024 characters maximum)." }, 400);
        try {
          const { overview } = await changeSyncSettings(() => configureHubSync({
            stateDir: options.stateDir, machineId: requestedMachineId, machineIdExplicit: typeof body.machineId === "string",
            label: typeof body.label === "string" ? body.label : undefined, hubUrl, inviteToken,
            allowInsecureRemote: body.allowInsecureRemote === true, defaultStorePath: options.storeRoot,
          }));
          return json({ ...overview, settingsSaved: true });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Hub setup could not be completed.";
          const isJoinFailure = message.startsWith("hub join failed") || message.includes("fetch failed") || message.includes("network");
          return json({ code: isJoinFailure ? "sync_join_failed" : "invalid_sync_settings", message: isJoinFailure ? `Could not join the Hub: ${message}. Check the URL and invite; expired or already-used invites need to be replaced.` : message }, isJoinFailure ? 502 : 400);
        }
      }
      return json({ code: "invalid_sync_action", message: "Choose Folder settings or join a Hub." }, 400);
    }
    if (syncSettingsChanged && mutating) return syncRestartRequired();
    const revision = () => computeStoreRevision(options.storeRoot);
    const conditionalWrite = async <T>(expected: string | undefined, operation: () => Promise<T>): Promise<{ conflict?: string; value?: T }> => withWriteLock(async () => {
      const current = await revision(); if (expected !== current) return { conflict: current };
      return { value: await operation() };
    });
    if (pathname === "/api/machines" && request.method === "POST") {
      if (options.mode === "hub") return json({ code: "machine_scope_not_supported", message: "Pair a physical machine to create its Hub scope" }, 409);
      const body = ((await request.json().catch(() => null)) ?? {}) as { id?: unknown; displayName?: unknown; expectedRevision?: unknown };
      const id = typeof body.id === "string" ? body.id.trim() : "";
      const displayName = normalizeMachineDisplayName(body.displayName);
      if (!ID_PATTERN.test(id) || !isPortableRelativePath(id) || !displayName || typeof body.expectedRevision !== "string") return json({ code: "invalid_machine_scope", message: "Enter a valid machine ID and display name" }, 400);
      if (id === machineId) return json({ code: "machine_already_registered", message: "This ID is already the local machine registration" }, 409);
      const scopeDir = scopePath(options.storeRoot, `machine:${id}`);
      const file = machineNamePath(scopeDir);
      const write = await conditionalWrite(body.expectedRevision, async () => {
        const guard = await containRoot(options.storeRoot);
        await guard.assertContained(file);
        try { await fs.lstat(scopeDir); return undefined; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        await atomicWriteFile(file, canonicalJsonString({ displayName }));
        return revision();
      });
      if (write.conflict) return json({ code: "revision_conflict", revision: write.conflict, message: "The store changed. Reload and try again." }, 409);
      if (!write.value) return json({ code: "machine_scope_exists", message: "A machine scope already exists for this ID" }, 409);
      await broadcast(); return json({ revision: write.value });
    }
    const machineNameMatch = /^\/api\/machines\/([^/]+)\/name$/.exec(pathname);
    if (machineNameMatch && request.method === "PUT") {
      if (options.mode === "hub") return json({ code: "machine_scope_not_supported", message: "Hub machine names are managed with their peer registration" }, 409);
      const id = machineNameMatch[1]!;
      const body = ((await request.json().catch(() => null)) ?? {}) as { displayName?: unknown; expectedRevision?: unknown };
      const displayName = normalizeMachineDisplayName(body.displayName);
      if (!ID_PATTERN.test(id) || !displayName || typeof body.expectedRevision !== "string") return json({ code: "invalid_machine_name", message: "Enter a valid display name" }, 400);
      const scopeDir = scopePath(options.storeRoot, `machine:${id}`);
      const file = machineNamePath(scopeDir);
      const write = await conditionalWrite(body.expectedRevision, async () => {
        const guard = await containRoot(options.storeRoot); await guard.assertContained(file);
        if (id !== machineId) {
          try { if (!(await fs.lstat(scopeDir)).isDirectory()) return undefined; }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw error;
          }
        }
        await atomicWriteFile(file, canonicalJsonString({ displayName }));
        return revision();
      });
      if (write.conflict) return json({ code: "revision_conflict", revision: write.conflict, message: "The store changed. Reload and try again." }, 409);
      if (!write.value) return json({ code: "machine_scope_not_found", message: "No machine scope exists for this ID" }, 404);
      await broadcast(); return json({ revision: write.value });
    }
    if (pathname === "/api/inventory" && request.method === "GET") {
      const context = await getContext();
      const { findings: diagnostics } = await runDoctor(context).catch(() => ({ findings: [] }));
      const targets = context.targets ?? await listAdoptionTargets(context);
      return withWriteLock(async () => {
      const [scope, rev, vault] = await Promise.all([resolveScope(options.storeRoot, machineId), revision(), getVault()]);
      const sharedManifest = await readJson(path.join(options.storeRoot, "shared", "config.json")) as ScopeManifest;
      const peers = options.mode === "hub" ? options.hub?.listPeers?.() ?? [] : [];
      const peerIds = peers.map(peer => peer.machine_id);
      const folderScopes = options.mode === "hub" ? [] : await folderMachineScopes(options.storeRoot, machineId);
      const machineManifests: Record<string, ScopeManifest> = Object.fromEntries(folderScopes.map(({ id, manifest }) => [id, manifest]));
      const effective: Record<string, { skills: Record<string, { enabled: boolean; targets: readonly never[] }>; mcps: Record<string, { enabled: boolean; targets: readonly never[] }> }> = {};
      for (const peerId of peerIds) {
        if (!ID_PATTERN.test(peerId)) continue;
        const peerScope = await resolveScope(options.storeRoot, peerId);
        machineManifests[peerId] = decodeUiManifest(await readJson(path.join(options.storeRoot, "machines", peerId, "config.json")));
        effective[peerId] = { skills: Object.fromEntries(Object.entries(peerScope.skills).map(([id, value]) => [id, { enabled: value.enabled, targets: value.config.targets ?? [] }])) as Record<string, { enabled: boolean; targets: readonly never[] }>, mcps: Object.fromEntries(Object.entries(peerScope.mcps).map(([id, value]) => [id, { enabled: value.enabled, targets: value.config.targets ?? [] }])) as Record<string, { enabled: boolean; targets: readonly never[] }> };
      }
      if (options.mode !== "hub" || peerIds.length === 0) effective[machineId] = { skills: Object.fromEntries(Object.entries(scope.skills).map(([id, value]) => [id, { enabled: value.enabled, targets: value.config.targets ?? [] }])) as Record<string, { enabled: boolean; targets: readonly never[] }>, mcps: Object.fromEntries(Object.entries(scope.mcps).map(([id, value]) => [id, { enabled: value.enabled, targets: value.config.targets ?? [] }])) as Record<string, { enabled: boolean; targets: readonly never[] }> };
      const machines = options.mode === "hub" ? peers.filter(peer => peer.revoked_at === null).map(peer => ({ id: peer.machine_id, name: normalizeMachineDisplayName(peer.label) ?? peer.machine_id, kind: "peer" as const, online: peer.online === 1, drifted: Boolean(peer.drift_summary_json), ...(peer.last_seen_at ? { lastSeen: peer.last_seen_at } : {}) })) : folderScopes.map(({ id, name }) => ({ id, name, kind: id === machineId ? "local" as const : "scope" as const, online: id === machineId, drifted: false }));
      const localMachine = options.mode === "hub" ? peerIds[0] ?? machineId : machineId;
      const adoptionManifest = Object.hasOwn(machineManifests, machineId)
        ? machineManifests[machineId]!
        : await readJson(path.join(options.storeRoot, "machines", machineId, "config.json")) as ScopeManifest;
      const onboardingNeeded = [sharedManifest, adoptionManifest, ...Object.values(machineManifests)].every(manifest =>
        Object.keys(manifest.skills ?? {}).length === 0 && Object.keys(manifest.mcps ?? {}).length === 0);
      return json({ mode: options.mode === "hub" ? "hub" : "folder", localMachine, targetMachineId: machineId, revision: rev, vaultRevision: vault?.revision ?? "empty", vaultUnlocked: Boolean(vault), machines, scopes: { shared: sanitizeManifestForClient(sharedManifest), machines: sanitizeManifestForClient(machineManifests) }, effective, targets: Object.fromEntries(targets.map(t => [t.id, t])), doctorSummary: { errors: diagnostics.filter(x => x.level === "error").length, warnings: diagnostics.filter(x => x.level === "warning").length }, onboardingNeeded, onboardingWorkspace: hash(JSON.stringify([path.resolve(options.storeRoot), options.mode, machineId])), adoptionMachine: machineId });
      });
    }
    if (pathname === "/api/effective" && request.method === "GET") {
      const requestedMachine = url.searchParams.get("machineId") ?? undefined;
      if (!validMachine(requestedMachine)) return invalidMachine();
      const effectiveMachine = requestedMachine ?? machineId;
      return withWriteLock(async () => {
        const scope = await resolveScope(options.storeRoot, effectiveMachine);
        return json(sanitizeManifestForClient({ machineId: effectiveMachine, skills: scope.skills, mcps: scope.mcps }));
      });
    }
    if (pathname === "/api/targets/refresh" && request.method === "POST") {
      if (options.mode === "hub") return localTargetsOnly();
      const machinePath = path.join(options.stateDir, "machine.json");
      const added = await withWriteLock(async () => {
        await assertNoInterruptedJournals(await getContext());
        const stateGuard = await containRoot(options.stateDir);
        await stateGuard.assertContained(machinePath);
        const raw = await readJson(machinePath, null);
        if (raw === null) throw new Error("machine config is missing");
        const current = decodeMachineLocalConfig(raw);
        const nextTargets = { ...current.targets };
        const discovered = await discoverTargets({ homeDir: options.homeDir, env: options.env });
        const configIdentity = async (target: { adapter: AdapterId; config: string }) => {
          if (target.adapter === "grok") return `grok:${await grokPathIdentity(target.config, options.homeDir)}`;
          const config = await canonicalizePath(target.config).catch(() => path.resolve(target.config));
          return `${target.adapter}:${process.platform === "win32" ? config.toLowerCase() : config}`;
        };
        const configs = new Set(await Promise.all(Object.values(nextTargets).map(configIdentity)));
        const newTargets: { id: string; adapter: AdapterId; config: string; skills: string; label?: string }[] = [];
        for (const target of discovered) {
          if (Object.hasOwn(nextTargets, target.id) || !target.adapter) continue;
          const mapping = { adapter: target.adapter, config: target.config, skills: target.skills };
          const identity = await configIdentity(mapping);
          if (configs.has(identity)) continue;
          configs.add(identity);
          nextTargets[target.id] = mapping;
          newTargets.push({ id: target.id, ...mapping });
        }
        if (newTargets.length) {
          const updated = decodeMachineLocalConfig({ ...current, targets: nextTargets });
          await atomicWriteFile(machinePath, canonicalJsonString(updated), 0o600);
        }
        return newTargets;
      }).catch((error: unknown) => {
        if (error instanceof ConflictError && error.code === "interrupted_application") return null;
        throw error;
      });
      if (!added) return json({ code: "interrupted_application", message: "An operation was interrupted. Recover it in Application history before refreshing targets." }, 409);
      if (added.length) await broadcast();
      return json({ added });
    }
    const remap = /^\/api\/targets\/([^/]+)$/.exec(pathname);
    if (remap && request.method === "PUT") {
      if (options.mode === "hub") return localTargetsOnly();
      const targetId = remap[1]!;
      if (!TARGET_ID_PATTERN.test(targetId)) return json({ code: "invalid_target", message: "Invalid target id" }, 400);
      const body = await request.json() as { config?: unknown; skills?: unknown; expectedMapping?: Record<string, unknown> };
      const expected = body.expectedMapping;
      if (!expected || typeof expected.config !== "string" || typeof expected.skills !== "string" || !ADAPTER_IDS.includes(expected.adapter as AdapterId)) {
        return json({ code: "target_mapping_required", message: "Review the current target mapping before remapping." }, 400);
      }
      if ((body.config !== undefined && (typeof body.config !== "string" || !path.isAbsolute(body.config))) || (body.skills !== undefined && (typeof body.skills !== "string" || !path.isAbsolute(body.skills))) || (body.config === undefined && body.skills === undefined)) return json({ code: "invalid_target_paths", message: "Provide at least one absolute config or skills path" }, 400);
      const paths = { ...(typeof body.config === "string" ? { config: body.config } : {}), ...(typeof body.skills === "string" ? { skills: body.skills } : {}) };
      try {
        const expectedMapping = { config: expected.config, skills: expected.skills, adapter: expected.adapter as AdapterId };
        await withEngineOperation(async () => remapTarget(await getContext(), targetId, paths, expectedMapping));
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Target remap failed";
        return json({ code: cause instanceof ConflictError && cause.code ? cause.code : "target_remap_failed", message }, 409);
      }
      await broadcast();
      return json({ targetId, remapped: true });
    }
    if (pathname === "/api/events" && request.method === "GET") {
      const token = options.mode === "hub" ? options.hub?.sessionToken?.(request) : csrfByCookie(request)?.token;
      const valid = () => token !== undefined && (options.mode === "hub" ? options.hub?.sessionValid?.(token) === true : (sessions.get(token)?.expires ?? 0) > Date.now());
      if (!valid()) return json({ code: "unauthorized", message: "A live session is required for events" }, 401);
      return thisEvents(request, (listener) => { eventListeners.add(listener); const unsubscribeHub = options.hub?.subscribeEvents(listener); return () => { eventListeners.delete(listener); unsubscribeHub?.(); }; }, valid);
    }
    if (pathname === "/api/scopes/shared" || /^\/api\/scopes\/machine:[a-z0-9][a-z0-9_-]{0,63}$/.test(pathname)) {
      const scope = decodeURIComponent(pathname.slice("/api/scopes/".length)); if (!validScope(scope)) return json({ code: "invalid_scope", message: "Invalid scope" }, 400);
      if (request.method === "PUT") {
        const body = await request.json() as { manifest?: unknown; expectedRevision?: string };
        if (!body.manifest || typeof body.manifest !== "object") return json({ code: "invalid_manifest", message: "Invalid manifest" }, 400);
        const target = path.join(scopePath(options.storeRoot, scope), "config.json"); const write = await conditionalWrite(body.expectedRevision, async () => { await (await containRoot(options.storeRoot)).assertContained(target); const prior = decodeUiManifest(await readJson(target)); const restored = preserveRedacted(body.manifest, prior); const manifest = decodeUiManifest(restored); await atomicWriteFile(target, canonicalJsonString(manifest)); return revision(); });
        if (write.conflict) return json({ code: "revision_conflict", revision: write.conflict }, 409);
        await broadcast(); return json({ revision: write.value });
      }
    }
    const skillGet = /^\/api\/skills\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (skillGet && request.method === "GET") {
      const scope = decodeURIComponent(skillGet[1]!); const id = decodeURIComponent(skillGet[2]!); if (!validScope(scope) || !ID_PATTERN.test(id)) return json({ message: "Invalid scope or item id" }, 400);
      return withWriteLock(async () => {
        const guard = await containRoot(options.storeRoot); const manifestFile = path.join(scopePath(options.storeRoot, scope), "config.json"); await guard.assertContained(manifestFile); const manifest = decodeUiManifest(await readJson(manifestFile)); const configured = manifest.skills?.[id]?.path;
        const base = configured && isPortableRelativePath(configured) ? path.resolve(options.storeRoot, ...configured.split("/")) : path.join(scopePath(options.storeRoot, scope), "skills", id); await guard.assertContained(base);
        let skillMd = ""; try { const skillPath = path.join(base, "SKILL.md"); await guard.assertContained(skillPath); skillMd = await fs.readFile(skillPath, "utf8"); } catch {}
        const files: string[] = []; const walk = async (dir: string, prefix = ""): Promise<void> => { for (const entry of await fs.readdir(dir, { withFileTypes: true })) { const relative = prefix ? `${prefix}/${entry.name}` : entry.name; if (!isPortableRelativePath(relative)) continue; const target = path.join(dir, entry.name); try { await guard.assertContained(target); const stat = await fs.lstat(target); if (stat.isSymbolicLink()) continue; if (stat.isDirectory()) await walk(target, relative); else if (stat.isFile() && relative !== "SKILL.md") files.push(relative); } catch {} } }; try { await walk(base); } catch {}
        return json({ skillMd, files });
      });
    }
    const saveSkill = /^\/api\/scopes\/([^/]+)\/skills\/([^/]+)$/.exec(pathname);
    if (saveSkill && request.method === "PUT") {
      const scope = decodeURIComponent(saveSkill[1]!); const id = decodeURIComponent(saveSkill[2]!); if (!validScope(scope) || !ID_PATTERN.test(id)) return json({ message: "Invalid scope or item id" }, 400);
      const body = await request.json() as { spec?: unknown; markdown?: unknown; expectedRevision?: string };
      if (!body.spec || typeof body.spec !== "object" || typeof body.markdown !== "string") return json({ message: "Invalid skill" }, 400);
      const markdown = body.markdown; const spec = body.spec;
      const writeSkillFile = options.writeSkillFile ?? atomicWriteFile;
      let suppliedSkill: ScopeManifest["skills"] extends Record<string, infer V> | undefined ? V : never;
      try { suppliedSkill = decodeUiManifest({ skills: { [id]: spec } }).skills?.[id] as typeof suppliedSkill; } catch { return json({ message: "Invalid skill specification" }, 400); }
      try { validateSkillFrontmatter(markdown, "SKILL.md"); } catch { return json({ message: "Invalid skill frontmatter" }, 400); }
      const manifestFile = path.join(scopePath(options.storeRoot, scope), "config.json"); const guard = await containRoot(options.storeRoot);
      const write = await conditionalWrite(body.expectedRevision, async () => {
        const requestedDir = suppliedSkill.path ? path.resolve(options.storeRoot, ...suppliedSkill.path.split("/")) : path.join(scopePath(options.storeRoot, scope), "skills", id);
        await guard.assertContained(manifestFile); await guard.assertContained(requestedDir); await guard.assertContained(path.join(requestedDir, "SKILL.md"));
        const manifest = decodeUiManifest(await readJson(manifestFile));
        const priorSpec = manifest.skills?.[id];
        const skillSpec = { ...suppliedSkill, ...((suppliedSkill.path === undefined && priorSpec?.path !== undefined) ? { path: priorSpec.path } : {}) };
        const next = decodeUiManifest({ ...manifest, skills: { ...(manifest.skills ?? {}), [id]: skillSpec } });
        const configured = next.skills?.[id]?.path;
        const dir = configured ? path.resolve(options.storeRoot, ...configured.split("/")) : path.join(scopePath(options.storeRoot, scope), "skills", id);
        const md = path.join(dir, "SKILL.md");
        await guard.assertContained(dir); await guard.assertContained(md);
        const txFile = await beginUiTransaction(options.stateDir, dir, manifestFile);
        await fs.mkdir(dir, { recursive: true });
        try { await writeSkillFile(md, markdown); await writeSkillFile(manifestFile, canonicalJsonString(next)); await fs.rm(txFile, { force: true }); }
        catch (error) {
          const rollbackErrors: unknown[] = [];
          try { const tx = JSON.parse(await fs.readFile(txFile, "utf8")) as UiTransaction; await rollbackUiTransaction(txFile, tx); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
          if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], "Skill save failed and rollback was incomplete");
          throw error;
        }
        return revision();
      });
      if (write.conflict) return json({ code: "revision_conflict", revision: write.conflict }, 409); await broadcast(); return json({ revision: write.value });
    }
    const reset = /^\/api\/scopes\/([^/]+)\/(skills|mcps)\/([^/]+)\/reset$/.exec(pathname);
    if (reset && request.method === "PUT") {
      const scope = decodeURIComponent(reset[1]!); const kind = reset[2]!; const id = decodeURIComponent(reset[3]!); if (!validScope(scope) || !ID_PATTERN.test(id)) return json({ message: "Invalid scope or item id" }, 400);
      const body = await request.json() as { expectedRevision?: string }; const file = path.join(scopePath(options.storeRoot, scope), "config.json");
      const write = await conditionalWrite(body.expectedRevision, async () => { const manifest = decodeUiManifest(await readJson(file)); const items = { ...(manifest[kind as "skills" | "mcps"] ?? {}) }; delete items[id]; const next = { ...manifest, [kind]: items }; await (await containRoot(options.storeRoot)).assertContained(file); await atomicWriteFile(file, canonicalJsonString(decodeUiManifest(next))); return revision(); });
      if (write.conflict) return json({ code: "revision_conflict", revision: write.conflict }, 409); await broadcast(); return json({ revision: write.value });
    }
    if (pathname === "/api/skills/import-folder" && request.method === "POST") {
      const body = await request.json() as { scope?: string; path?: string; id?: string };
      if (!body.scope || !validScope(body.scope) || !body.path || !path.isAbsolute(body.path) || (body.id !== undefined && !ID_PATTERN.test(body.id))) return json({ message: "Invalid import path or scope" }, 400);
      const source = await containRoot(body.path); await source.assertContained(source.root);
      const staged: { relative: string; bytes: Buffer }[] = []; const folded = new Set<string>();
      const preflight = async (dir: string, prefix = ""): Promise<void> => {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
          const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (!isPortableRelativePath(relative)) throw new Error("Nonportable skill file path");
          const normalized = relative.normalize("NFC").toLocaleLowerCase("en-US"); if (folded.has(normalized)) throw new Error("Case-colliding skill files"); folded.add(normalized);
          const file = path.join(dir, entry.name); await source.assertContained(file); const stat = await fs.lstat(file);
          if (stat.isSymbolicLink()) throw new Error("Symlink in skill folder");
          if (stat.isDirectory()) await preflight(file, relative);
          else if (stat.isFile()) staged.push({ relative, bytes: await fs.readFile(file) });
          else throw new Error("Unsupported skill file entry");
        }
      };
      await preflight(source.root);
      const markdownFile = staged.find(file => file.relative === "SKILL.md"); if (!markdownFile) return json({ message: "Folder must contain SKILL.md" }, 400);
      let fields; try { fields = validateSkillFrontmatter(markdownFile.bytes.toString("utf8"), "SKILL.md"); } catch { return json({ message: "Invalid SKILL.md frontmatter" }, 400); }
      const id = body.id ?? (typeof fields.name === "string" ? fields.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) : ""); if (!ID_PATTERN.test(id)) return json({ message: "Skill frontmatter name does not produce a valid id" }, 400);
      const guard = await containRoot(options.storeRoot); const destination = path.join(scopePath(options.storeRoot, body.scope), "skills", id); const manifestFile = path.join(scopePath(options.storeRoot, body.scope), "config.json");
      const writeSkillFile = options.writeSkillFile ?? atomicWriteFile;
      await guard.assertContained(destination); await guard.assertContained(manifestFile);
      const configuredPath = `${body.scope === "shared" ? "shared" : `machines/${body.scope.slice(8)}`}/skills/${id}`;
      const write = await withWriteLock(async () => {
        const manifest = decodeUiManifest(await readJson(manifestFile)); const next = decodeUiManifest({ ...manifest, skills: { ...(manifest.skills ?? {}), [id]: { enabled: true, path: configuredPath } } });
        for (const file of staged) await guard.assertContained(path.join(destination, ...file.relative.split("/")));
        const txFile = await beginUiTransaction(options.stateDir, destination, manifestFile);
        try {
          await fs.mkdir(destination, { recursive: true });
          for (const file of staged) await writeSkillFile(path.join(destination, ...file.relative.split("/")), file.bytes);
          await writeSkillFile(manifestFile, canonicalJsonString(next));
          await fs.rm(txFile, { force: true });
        } catch (error) {
          const rollbackErrors: unknown[] = [];
          try { const tx = JSON.parse(await fs.readFile(txFile, "utf8")) as UiTransaction; await rollbackUiTransaction(txFile, tx); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
          if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], "Skill import failed and rollback was incomplete");
          throw error;
        }
        return revision();
      });
      await broadcast(); return json({ id, revision: write });
    }
    if (pathname === "/api/bundle/export" && request.method === "GET") {
      await withWriteLock(async () => {});
      const temp = path.join(options.stateDir, `export-${randomBytes(8).toString("hex")}.json`); await (await containRoot(options.stateDir)).assertContained(temp);
      try {
        await exportBundle(options.storeRoot, temp, { includeMachines: url.searchParams.get("includeMachines") !== "false" }); const document = JSON.parse(await fs.readFile(temp, "utf8")) as { version: 1; files: { path: string; data: string; sha256: string }[]; integrity: string };
        for (const file of document.files ?? []) if (/^(?:shared|machines\/[^/]+)\/config\.json$/.test(file.path)) {
          const manifest = JSON.parse(Buffer.from(file.data, "base64").toString("utf8"));
          file.data = Buffer.from(canonicalJsonString(sanitizeManifestForClient(manifest))).toString("base64");
          file.sha256 = sha256Hex(Buffer.from(file.data, "base64"));
        }
        document.integrity = sha256Hex(canonicalJsonString({ version: 1, files: document.files }));
        await atomicWriteFile(temp, JSON.stringify(document));
        const bytes = await fs.readFile(temp); return new Response(bytes, { headers: { "content-type": "application/json", "content-disposition": "attachment; filename=trousse-bundle.json" } });
      } finally { await fs.rm(temp, { force: true }); }
    }
    if (pathname === "/api/bundle/import" && request.method === "POST") {
      const body = await request.json() as { bundle?: unknown; overwrite?: boolean }; const file = path.join(options.stateDir, `import-${randomBytes(8).toString("hex")}.json`); await (await containRoot(options.stateDir)).assertContained(file); await fs.mkdir(options.stateDir, { recursive: true }); await atomicWriteFile(file, JSON.stringify(body.bundle ?? body), 0o600);
      try {
        const bundle = body.bundle ?? body;
        const files = bundle && typeof bundle === "object" && Array.isArray((bundle as { files?: unknown }).files) ? (bundle as { files: { path?: string; data?: string }[] }).files : [];
        for (const entry of files) if (typeof entry.path === "string" && /^(?:shared|machines\/[^/]+)\/config\.json$/.test(entry.path) && typeof entry.data === "string") {
          let manifest: unknown; try { manifest = JSON.parse(Buffer.from(entry.data, "base64").toString("utf8")); } catch { continue; }
          if (manifestHasInlineCredentials(manifest)) return json({ code: "inline_credentials", message: "Bundle contains inline credentials; replace them with credential references" }, 400);
        }
        const result = await withWriteLock(() => importBundle(options.storeRoot, file, { overwrite: body.overwrite === true })); await broadcast(); return json(result);
      } finally { await fs.rm(file, { force: true }); }
    }
    if (pathname === "/api/plan" && request.method === "POST") {
      const body = await request.json().catch(() => ({})) as { machineId?: string };
      const selectionError = machineSelectionError(body.machineId); if (selectionError) return selectionError;
      if (body.machineId && isPeerMachine(body.machineId)) {
        let rpc: unknown;
        try { rpc = await options.hub!.invokePeerRpc(body.machineId, "plan", {}); }
        catch (error) { return peerFailure(error); }
        const envelope = peerResult(rpc);
        if (!envelope.ok) return peerRejected(envelope.error);
        if (!isValidPeerRpcResult("plan", envelope.result)) return json({ code: "invalid_peer_response", message: "Peer returned an invalid plan" }, 502);
        return json(uiPlan(envelope.result, body.machineId, await revision()));
      }
      return json(uiPlan(await withEngineOperation(async () => planMachine(await getContext(true))), machineId, await revision()));
    }
    if (pathname === "/api/apply" && request.method === "POST") {
      const body = await request.json() as { machineId?: string; expectedPlanDigest?: string; force?: unknown };
      const selectionError = machineSelectionError(body.machineId); if (selectionError) return selectionError;
      if (body.force !== undefined && typeof body.force !== "boolean") return json({ code: "invalid_force", message: "force must be a boolean" }, 400);
      const force = body.force === true;
      const expectedPlanDigest = typeof body.expectedPlanDigest === "string" ? body.expectedPlanDigest.trim() : "";
      if (!/^[a-f0-9]{64}$/.test(expectedPlanDigest)) return json({ code: "plan_digest_required", message: "Review the plan before applying." }, 400);
      if (body.machineId && isPeerMachine(body.machineId)) {
        const method = force ? "apply-reviewed" : "apply";
        let rpc: unknown;
        try { rpc = await options.hub!.invokePeerRpc(body.machineId, method, { expectedPlanDigest }); }
        catch (error) { return peerFailure(error); }
        const envelope = peerResult(rpc);
        if (!envelope.ok) return peerRejected(envelope.error);
        if (!isValidPeerRpcResult(method, envelope.result)) return json({ code: "invalid_peer_response", message: "Peer returned an invalid apply result" }, 502);
        const plan = envelope.result.plan as { planDigest: string; actions: readonly unknown[] };
        return json({ id: envelope.result.applicationId, appliedAt: new Date().toISOString(), planDigest: plan.planDigest, summary: `${plan.actions.length} changes` });
      }
      let result: Awaited<ReturnType<typeof applyPlan>>;
      try { result = await withEngineOperation(async () => applyPlan(await getContext(true), { expectedPlanDigest, force })); }
      catch (error) {
        if (!(error instanceof ConflictError)) throw error;
        const message = error.code === "interrupted_application"
          ? "An operation was interrupted. Recover it in Application history before applying."
          : error.code === "plan_conflict"
            ? "This plan has conflicts. Review them before confirming force apply."
            : "Plan or destination changed. Refresh and review the plan again.";
        return json({ code: error.code ?? "apply_conflict", message }, 409);
      }
      await broadcast();
      return json({ id: result.applicationId, appliedAt: new Date().toISOString(), planDigest: result.plan.planDigest, summary: `${result.plan.actions.length} changes` });
    }
    if (pathname === "/api/history" && request.method === "GET") {
      const requestedMachine = url.searchParams.get("machineId") ?? undefined;
      const selectionError = machineSelectionError(requestedMachine); if (selectionError) return selectionError;
      if (requestedMachine && isPeerMachine(requestedMachine)) {
        let rpc: unknown;
        try { rpc = await options.hub!.invokePeerRpc(requestedMachine, "history"); }
        catch (error) { return peerFailure(error); }
        const envelope = peerResult(rpc);
        if (!envelope.ok) return peerRejected(envelope.error);
        if (!isValidPeerRpcResult("history", envelope.result)) return json({ code: "invalid_peer_response", message: "Peer returned an invalid history result" }, 502);
        const rows = envelope.result.applications as Awaited<ReturnType<typeof listApplications>>;
        return json({ applications: rows.map(({ id, appliedAt, status }) => ({ id, appliedAt, status, machineId: requestedMachine, canRollback: status !== "rolled-back" })) });
      }
      return json({ applications: (await listApplications(await getContext())).map(row => ({ ...row, machineId })) });
    }
    if (pathname === "/api/rollback" && request.method === "POST") {
      const body = await request.json() as { applicationId?: string; machineId?: string };
      const selectionError = machineSelectionError(body.machineId); if (selectionError) return selectionError;
      if (typeof body.applicationId !== "string" || !/^[a-f0-9-]{8,64}$/.test(body.applicationId)) return json({ message: "A valid application ID is required" }, 400);
      if (body.machineId && isPeerMachine(body.machineId)) {
        let rpc: unknown;
        try { rpc = await options.hub!.invokePeerRpc(body.machineId, "rollback", { applicationId: body.applicationId }); }
        catch (error) { return peerFailure(error); }
        const envelope = peerResult(rpc);
        if (!envelope.ok) {
          if (envelope.error.startsWith("stale_plan:")) return json({ code: "rollback_conflict", message: "The peer refused rollback because its files changed." }, 409);
          return peerRejected(envelope.error);
        }
        if (!isValidPeerRpcResult("rollback", envelope.result)) return json({ code: "invalid_peer_response", message: "Peer returned an invalid rollback result" }, 502);
      } else {
        const applicationId = body.applicationId;
        try { await withEngineOperation(async () => rollbackApplication(await getContext(), applicationId)); }
        catch (error) {
          if ((error as { _tag?: string })._tag === "ConflictError") return json({ code: "rollback_conflict", message: "Rollback stopped because the target files changed." }, 409);
          throw error;
        }
        await broadcast();
      }
      return json({ applicationId: body.applicationId, rolledBack: true });
    }
    if (pathname === "/api/discover" && request.method === "POST") {
      const [context, scope] = await withWriteLock(() => Promise.all([
        getContext(), resolveScope(options.storeRoot, machineId),
      ]));
      const targets = await listAdoptionTargets(context);
      const pathIsFile = async (filePath: string): Promise<boolean> => { try { return (await fs.stat(filePath)).isFile(); } catch { return false; } };
      const pathIsDirectory = async (dirPath: string): Promise<boolean> => { try { return (await fs.stat(dirPath)).isDirectory(); } catch { return false; } };
      const targetStates = await Promise.all(targets.map(async target => {
        const [hasConfig, hasSkills] = await Promise.all([pathIsFile(target.config), pathIsDirectory(target.skills)]);
        return { target, hasConfig, hasSkills };
      }));
      const harnesses = targetStates.map(({ target, hasConfig, hasSkills }) => {
        const foundPath = hasConfig ? target.config : hasSkills ? target.skills : undefined;
        const source = target.adapter === "grok" ? { name: ADAPTER_REGISTRY.grok.displayName, targetId: target.id } : { name: target.id };
        return { id: target.adapter ?? target.id, ...source, ...(foundPath ? { path: foundPath } : {}), available: hasConfig || hasSkills };
      });
      const skills: { id: string; name: string; harness: import("@trousse/core").AdapterId; targetId: string; path: string; adopted: boolean }[] = [];
      const mcps: { id: string; name: string; harness: import("@trousse/core").AdapterId; targetId: string; path: string; adopted: boolean }[] = [];
      for (const { target, hasConfig, hasSkills } of targetStates) {
        const adapterId = target.adapter ?? target.id as keyof typeof ADAPTER_REGISTRY; const adapter = ADAPTER_REGISTRY[adapterId]; if (!adapter) continue;
        if (hasConfig) {
          let document; try { document = await adapter.readDocument(target.config); } catch { document = undefined; }
          for (const entry of document?.readEntries() ?? []) {
            if (isProviderDefaultMcp(adapter.id, entry, target.id)) continue;
            const adopted = Boolean(scope.mcps[entry.id]);
            if (!adopted && (!ID_PATTERN.test(entry.id) || isTrousseManagedNative(entry.value, context.trousseExecutable) || adapter.decodeMcp(entry.id, entry.value) === null)) continue;
            mcps.push({ id: entry.id, name: entry.id, harness: adapter.id, targetId: target.id, path: target.config, adopted });
          }
        }
        if (hasSkills) {
          let dirs: string[] = []; try { dirs = await fs.readdir(target.skills); } catch {}
          for (const id of dirs) { if (!ID_PATTERN.test(id)) continue; const skillFile = path.join(target.skills, id, "SKILL.md"); try { const md = await fs.readFile(skillFile, "utf8"); const frontmatter = validateSkillFrontmatter(md, skillFile); skills.push({ id, name: String(frontmatter.name), harness: adapter.id, targetId: target.id, path: skillFile, adopted: Boolean(scope.skills[id]) }); } catch {} }
        }
      }
      return json({ harnesses, skills, mcps });
    }
    if (pathname === "/api/adopt" && request.method === "POST") {
      const body = await request.json() as { items?: readonly { id: string; kind: "skill" | "mcp"; harness: string; targetId?: string; scope: string }[] };
      const items = body.items ?? [];
      if (!Array.isArray(items)) return json({ message: "Invalid adoption item" }, 400);
      const groups = new Map<string, { scope: "shared" | "machine"; targetId: string; kind: "skill" | "mcp"; ids: string[] }>();
      for (const item of items) {
        if (typeof item?.id !== "string" || !ID_PATTERN.test(item.id) ||
            (item.scope !== "shared" && item.scope !== `machine:${machineId}`) ||
            (item.kind !== "skill" && item.kind !== "mcp")) return json({ message: "Invalid adoption item" }, 400);
        const targetId = item.targetId === undefined ? item.harness : item.targetId;
        if (typeof targetId !== "string" || !TARGET_ID_PATTERN.test(targetId)) return json({ message: "Invalid adoption item" }, 400);
        const scope = item.scope === "shared" ? "shared" : "machine";
        const key = `${scope}\0${targetId}\0${item.kind}`;
        const group = groups.get(key);
        if (group) group.ids.push(item.id);
        else groups.set(key, { scope, targetId, kind: item.kind, ids: [item.id] });
      }
      if (groups.size === 0) return json({ adopted: [], skipped: [] });
      try {
        const result = await withWriteLock(async () => adoptItemsWithStateLockHeld(await getContext(), {
          discoverSources: true,
          groups: [...groups.values()].map(group => ({ ids: group.ids, scope: group.scope, targets: [group.targetId], kind: group.kind })),
          validateManifest: manifest => { if (manifestHasInlineCredentials(manifest)) throw new AdoptionInlineCredentialsError("inline credentials"); },
        }), true);
        await broadcast(); return json(result);
      } catch (error) {
        if (error instanceof AdoptionInlineCredentialsError) return json({ code: "inline_credentials", message: "Adoption contains inline credentials; use credential references" }, 400);
        throw error;
      }
    }
    if (pathname === "/api/doctor" && request.method === "GET") {
      const requestedMachine = url.searchParams.get("machineId") ?? undefined;
      const selectionError = machineSelectionError(requestedMachine); if (selectionError) return selectionError;
      if (requestedMachine && isPeerMachine(requestedMachine)) { let rpc: unknown; try { rpc = await options.hub!.invokePeerRpc(requestedMachine, "doctor"); } catch (error) { return peerFailure(error); } const envelope = peerResult(rpc); if (!envelope.ok) return peerRejected(envelope.error); if (!isValidPeerRpcResult("doctor", envelope.result)) return json({ code: "invalid_peer_response", message: "Peer returned an invalid doctor result" }, 502); const result = envelope.result as { findings: readonly { level: string; message: string }[] }; return json({ diagnostics: result.findings.map(item => ({ severity: item.level, message: item.message })) }); }
      const [result, proxy] = await Promise.all([getContext().then(context => runDoctor(context)), localDaemonStatus(options.stateDir)]);
      return json({ diagnostics: result.findings.map(x => ({ severity: x.level, message: x.message })), proxy: { running: proxy.running, port: proxy.port } });
    }
    if (pathname === "/api/verify" && request.method === "POST") {
      const body = await request.json().catch(() => ({})) as { machineId?: string };
      const selectionError = machineSelectionError(body.machineId); if (selectionError) return selectionError;
      if (options.mode === "hub") return json({ code: "local_verify_only", message: "Run native verification from the local workbench on the target machine." }, 403);
      const results = await runVerify(await getContext()); const checked = results.filter(x => x.status !== "skipped").length; const diagnostics = results.map(x => ({ severity: x.status === "failed" ? "error" : "notice", message: `${x.targetId}: ${x.message}` })); return json({ ok: results.every(x => x.status !== "failed"), checked, diagnostics, results });
    }
    if (pathname === "/api/vault/status" && request.method === "GET") {
      const [vault, scope] = await Promise.all([getVault(), resolveScope(options.storeRoot, options.localMachine ?? machineId)]);
      const sharedScope = options.mode === "hub" ? await resolveScope(options.storeRoot, "shared") : scope;
      const allScopes = options.mode === "hub" ? [scope, sharedScope, ...await Promise.all((options.hub?.listPeers?.() ?? []).map(peer => resolveScope(options.storeRoot, peer.machine_id)))] : [scope];
      const configured = [...new Map(allScopes.flatMap(machineScope => Object.entries(machineScope.mcps).flatMap(([mcpId, item]) => {
        const rows: { mcpId: string; mode: "oauth"; config: McpConfig }[] = [];
        if (item.config.url && item.config.oauth && item.config.transport !== "stdio") rows.push({ mcpId, mode: "oauth", config: item.config });
        for (const adapterId of ADAPTER_IDS) {
          const spec = item.specs[adapterId];
          if (!spec?.url || !spec.oauth || spec.transport === "stdio") continue;
          const key = oauthTokenId(mcpId, adapterId, spec, item.config);
          if (key !== mcpId) rows.push({ mcpId: key, mode: "oauth", config: spec });
        }
        return rows;
      }).map(row => [row.mcpId, row] as const))).values()];
      if (!vault) return json({ unlocked: false, revision: "empty", secrets: [], oauth: configured.map(({ mcpId, mode }) => ({ mcpId, connected: false, mode })) });
      const secrets = vault.revision === "empty" ? [] : await Effect.runPromise(vault.api.listSecretNames());
      const oauth = await Promise.all(configured.map(async ({ mcpId, mode }) => {
        const token = vault.revision === "empty" ? undefined : await Effect.runPromise(vault.api.getOAuthToken(mcpId));
        return { mcpId, mode, connected: Boolean(token), ...(token?.expiresAt ? { expiresAt: token.expiresAt } : {}) };
      }));
      return json({ unlocked: true, revision: vault.revision, secrets: secrets.map(name => ({ name })), oauth });
    }
    if (pathname === "/api/vault/secrets" && request.method === "POST") {
      const body = await request.json() as { name?: string; value?: string }; if (!body.name || !/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(body.name) || typeof body.value !== "string") return json({ message: "Invalid secret" }, 400);
      await (await containRoot(options.storeRoot)).assertContained(vaultPath); const key = await ensureVaultKey(keychain); const vault = options.vault ?? makeVaultService(vaultPath, key); await withWriteLock(() => Effect.runPromise(vault.setSecret(body.name!, body.value!))); await broadcast(); return json({ name: body.name });
    }
    const deleteSecret = /^\/api\/vault\/secrets\/([^/]+)$/.exec(pathname);
    if (deleteSecret && request.method === "DELETE") {
      const name = decodeURIComponent(deleteSecret[1]!); if (!/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(name)) return json({ message: "Invalid secret name" }, 400); const vault = await getVault(); if (!vault) return json({ code: "vault_locked", message: "Vault is locked" }, 409); await withWriteLock(() => Effect.runPromise(vault.api.deleteSecret(name))); await broadcast(); return json({ ok: true });
    }
    const authMcp = /^\/api\/auth\/mcp\/([^/]+)$/.exec(pathname);
    if (authMcp && request.method === "POST") {
      const rawId = decodeURIComponent(authMcp[1]!);
      const splitAt = rawId.indexOf(":");
      const id = splitAt < 0 ? rawId : rawId.slice(0, splitAt);
      const adapterFromPath = splitAt < 0 ? undefined : rawId.slice(splitAt + 1);
      if (!ID_PATTERN.test(id) || (adapterFromPath !== undefined && !(ADAPTER_IDS as readonly string[]).includes(adapterFromPath))) return json({ message: "Invalid MCP id" }, 400);
      const authBody = await request.json().catch(() => ({})) as { machineId?: unknown; adapter?: unknown };
      const bodyAdapter = typeof authBody.adapter === "string" ? authBody.adapter : undefined;
      if (bodyAdapter && !(ADAPTER_IDS as readonly string[]).includes(bodyAdapter)) return json({ message: "Invalid adapter id" }, 400);
      const adapterId = adapterFromPath ?? bodyAdapter;
      const localMachine = options.localMachine ?? machineId;
      const peers = options.hub?.listPeers?.() ?? [];
      const selected = typeof authBody.machineId === "string" ? authBody.machineId : undefined;
      if (selected && (!ID_PATTERN.test(selected) || (selected !== localMachine && !peers.some(peer => peer.machine_id === selected)))) return json({ message: "Invalid machine id" }, 400);
      const preferredMachine = selected ?? localMachine;
      const pickOauth = (scope: Awaited<ReturnType<typeof resolveScope>>) => {
        const item = scope.mcps[id];
        if (!item) return undefined;
        const spec = adapterId ? item.specs[adapterId as AdapterId] ?? item.config : item.config;
        if (!spec?.url || !spec.oauth || spec.transport === "stdio") return undefined;
        return { spec, base: item.config };
      };
      const preferredScope = await resolveScope(options.storeRoot, preferredMachine);
      let chosen = pickOauth(preferredScope);
      if (!chosen) {
        for (const peer of peers) { if (peer.machine_id === preferredMachine) continue; chosen = pickOauth(await resolveScope(options.storeRoot, peer.machine_id)); if (chosen) break; }
      }
      if (!chosen) return json({ mode: "native-fallback", instructions: "Configure native MCP authentication." });
      const mcp = chosen.spec;
      if (options.mode === "hub" && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(options.publicOrigin ?? request.url).hostname)) return json({ mode: "native-fallback", instructions: `Run \`trousse auth ${id} --machine ${typeof authBody.machineId === "string" ? authBody.machineId : machineId}\` on a local machine (or connect via localhost) so the OAuth redirect can reach the local loopback callback.` });
      await (await containRoot(options.storeRoot)).assertContained(vaultPath); const key = await ensureVaultKey(keychain); const vault = options.vault ?? makeVaultService(vaultPath, key);
      const resourceUrl = mcp.oauth!.resource ?? mcp.url!;
      const tokenId = oauthTokenId(id, adapterId, mcp, chosen.base);
      oauthFlows.get(tokenId)?.controller.abort();
      if (oauthFlows.size >= 8) { const oldest = oauthFlows.keys().next().value; if (oldest) oauthFlows.get(oldest)?.controller.abort(); }
      let resolveUrl!: (value: string) => void; const urlReady = new Promise<string>((resolve) => { resolveUrl = resolve; });
      const controller = new AbortController();
      const lockedVault: VaultApi = { ...vault, setOAuthToken: (mcpId, token) => Effect.tryPromise({ try: () => withWriteLock(async () => { await Effect.runPromise(vault.setOAuthToken(mcpId, token)); if (options.hub) { await options.hub.broadcastStoreUpdated(); await options.hub.broadcastVaultUpdated?.(); } else await broadcast(); }), catch: () => new VaultLockedError({ message: "Vault operation failed" }) }) };
      const flow = authorizeOAuth(tokenId, resourceUrl, lockedVault, { signal: controller.signal, openAuthorizationUrl: async url => { resolveUrl(url); } });
      const record = { flow, controller }; oauthFlows.set(tokenId, record);
      void flow.then(() => { if (oauthFlows.get(tokenId) === record) oauthFlows.delete(tokenId); }, () => { if (oauthFlows.get(tokenId) === record) oauthFlows.delete(tokenId); });
      const outcome = await Promise.race([urlReady.then(url => ({ kind: "url" as const, url })), flow.then(result => ({ kind: "done" as const, result }))]);
      if (outcome.kind === "url") return json({ mode: "oauth", url: outcome.url });
      return json("status" in outcome.result ? { mode: "native-fallback", instructions: outcome.result.hints.join(" ") } : { mode: "native-fallback", instructions: "OAuth flow did not start" });
    }
    return json({ code: "not_found", message: "Not found" }, 404);
  };
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try { return await apiGate(request); }
      catch (error) {
        if (error instanceof SyncRestartRequiredError) return syncRestartRequired();
        if (error instanceof AggregateError && error.message.includes("rollback was incomplete")) return json({ code: "rollback_failed", message: "The write failed and rollback was incomplete" }, 500);
        return json({ code: "request_failed", message: "Request failed" }, 400);
      }
    }
    if (request.method === "GET") {
      const asset = await serveEmbeddedAsset(url.pathname, options); if (asset) return asset;
      if (!url.pathname.includes(".")) return await serveEmbeddedAsset("/index.html", options) ?? new Response("Not found", { status: 404 });
    }
    return new Response("Not found", { status: 404 });
  };
};

const thisEvents = (request: Request, subscribe: (listener: (event: unknown) => void) => () => void, valid: () => boolean): Response => {
  const encoder = new TextEncoder(); let unsubscribe = () => {}; let heartbeat: ReturnType<typeof setInterval> | undefined; let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined; let closed = false;
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    controllerRef = controller;
    const close = () => { if (closed) return; closed = true; if (heartbeat) clearInterval(heartbeat); unsubscribe(); try { controller.close(); } catch {} };
    const push = (event: unknown) => { if (!valid()) { close(); return; } try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); } catch { close(); } };
    controller.enqueue(encoder.encode(": connected\n\n"));
    unsubscribe = subscribe(push);
    heartbeat = setInterval(() => { if (!valid()) { close(); return; } try { controller.enqueue(encoder.encode(": heartbeat\n\n")); } catch { close(); } }, 10_000);
    request.signal.addEventListener("abort", close, { once: true });
  }, cancel() { closed = true; if (heartbeat) clearInterval(heartbeat); unsubscribe(); void controllerRef; } });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
};

export const startLocalUiServer = async (options: UiServerOptions): Promise<ReturnType<typeof Bun.serve>> => {
  await recoverPendingUiTransactions(options.stateDir, options.storeRoot);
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
