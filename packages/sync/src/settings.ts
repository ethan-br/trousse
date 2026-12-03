import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  atomicWriteFile, canonicalJsonString, canonicalizePath, containRoot, decodeMachineLocalConfig, decodeScopeManifest, decodeStoreMeta,
  ID_PATTERN, localDaemonStatus, newTargetMappings, protectStateDirectory, readDaemonRecord, withStateLock,
  type AdapterTarget, type MachineLocalConfig, type SyncModeConfig,
} from "@trousse/core";
import { joinHub } from "./hub/peer-client";
import { validateHubUrl } from "./hub/url";

const machineFileName = "machine.json";
const credentialFileName = "hub-credentials.json";
const connectionFileName = "sync-connection.json";

const prepareStateDirectory = async (stateDir: string): Promise<void> => {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") await protectStateDirectory(stateDir);
  else await fs.chmod(stateDir, 0o700);
};

export const syncConfigSignature = (machineId: string, sync: SyncModeConfig): string => {
  const identity = sync.mode === "folder"
    ? { machineId, mode: sync.mode, storePath: path.resolve(sync.storePath) }
    : { machineId, mode: sync.mode, hubUrl: sync.hubUrl, pairingId: sync.pairingId, allowInsecureRemote: sync.allowInsecureRemote === true, cachePath: path.resolve(sync.cachePath) };
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
};

export const defaultFolderStorePath = (): string => path.join(process.env.HOME ?? process.env.USERPROFILE ?? process.cwd(), ".trousse", "store");

const readJsonIfPresent = async (file: string): Promise<unknown | undefined> => {
  try { return JSON.parse(await fs.readFile(file, "utf8")) as unknown; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
};

const readBytesIfPresent = async (file: string): Promise<Buffer | undefined> => {
  try { return await fs.readFile(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
};

export const readMachineSyncConfig = async (stateDir: string): Promise<MachineLocalConfig | undefined> => {
  const machineFile = path.join(stateDir, machineFileName);
  await (await containRoot(stateDir)).assertContained(machineFile);
  const raw = await readJsonIfPresent(machineFile);
  return raw === undefined ? undefined : decodeMachineLocalConfig(raw);
};

const isSameOrDescendant = (parent: string, candidate: string): boolean => {
  const relative = path.relative(parent, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

const validateStorePath = async (input: string, stateDir?: string): Promise<string> => {
  if (typeof input !== "string" || input.trim() === "" || input.includes("\0")) throw new Error("Choose a Folder store path");
  const resolved = path.resolve(input);
  if (resolved === path.parse(resolved).root) throw new Error("Folder store path cannot be a filesystem root");
  const parent = path.dirname(resolved);
  await (await containRoot(parent)).assertContained(resolved);
  try {
    const info = await fs.lstat(resolved);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Folder store path must be a directory, not a file or symlink");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (stateDir !== undefined) {
    const [canonicalStore, canonicalState] = await Promise.all([canonicalizePath(resolved), canonicalizePath(stateDir)]);
    if (isSameOrDescendant(canonicalStore, canonicalState) || isSameOrDescendant(canonicalState, canonicalStore)) {
      throw new Error("Folder store must be separate from the local state directory; choose a path that neither contains nor sits inside local state");
    }
  }
  return resolved;
};

export const validateFolderStorePath = (input: string, stateDir: string): Promise<string> => validateStorePath(input, stateDir);

const cachePathIsEmpty = async (cachePath: string): Promise<boolean> => {
  try {
    const info = await fs.lstat(cachePath);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Hub cache path must be an ordinary directory");
    return (await fs.readdir(cachePath)).length === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
};

const assertPathsDisjoint = async (firstPath: string, secondPath: string, message: string): Promise<void> => {
  const [first, second] = await Promise.all([canonicalizePath(firstPath), canonicalizePath(secondPath)]);
  if (isSameOrDescendant(first, second) || isSameOrDescendant(second, first)) throw new Error(message);
};

/** Saved Hub cache path, or undefined when Hub mode is missing or the cache is the Folder store. */
export const dedicatedHubCachePath = async (sync: SyncModeConfig | undefined, stateDir: string): Promise<string | undefined> => {
  if (sync?.mode !== "hub" || sync.cachePath.trim() === "") return undefined;
  let cache: string;
  try { cache = await validateStorePath(sync.cachePath); }
  catch { return undefined; }
  const folder = sync.folderPath !== undefined && sync.folderPath.trim() !== "" ? sync.folderPath : defaultFolderStorePath();
  try {
    await assertPathsDisjoint(cache, path.resolve(folder), "Hub cache must be separate from the Folder store");
    const [canonicalCache, canonicalState] = await Promise.all([canonicalizePath(cache), canonicalizePath(stateDir)]);
    if (isSameOrDescendant(canonicalCache, canonicalState)) return undefined;
  }
  catch { return undefined; }
  return cache;
};

const chooseCachePath = async (stateDir: string, folderPath: string, requested?: string): Promise<string> => {
  if (requested !== undefined) {
    const resolved = await validateStorePath(requested);
    await assertPathsDisjoint(resolved, folderPath, "Hub cache must be separate from the Folder store; choose a different cache path");
    if (!(await cachePathIsEmpty(resolved))) throw new Error("Hub cache path must be empty. Existing Folder data is left untouched; omit --store to use a separate cache.");
    return resolved;
  }
  const base = path.join(stateDir, "hub-cache");
  if (await cachePathIsEmpty(base)) return base;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = path.join(stateDir, `hub-cache-${randomUUID().slice(0, 8)}`);
    if (await cachePathIsEmpty(candidate)) return candidate;
  }
  throw new Error("Could not find an empty Hub cache path; choose an empty path explicitly");
};

const machineForChange = (current: MachineLocalConfig | undefined, machineId: string, initialTargets?: MachineLocalConfig["targets"], storePath = defaultFolderStorePath(), explicitMachineId?: string): MachineLocalConfig => {
  const id = explicitMachineId ?? current?.machine ?? machineId;
  if (!ID_PATTERN.test(id)) throw new Error("Invalid machine ID in local configuration");
  return current ? { ...current, machine: id as MachineLocalConfig["machine"] } : { machine: id as MachineLocalConfig["machine"], sync: { mode: "folder", storePath }, targets: initialTargets ?? {} };
};

const writeMachineConfig = async (stateDir: string, config: MachineLocalConfig): Promise<void> => {
  const file = path.join(stateDir, machineFileName);
  await (await containRoot(stateDir)).assertContained(file);
  await atomicWriteFile(file, canonicalJsonString(config), 0o600);
};

export interface ConfigureHubSyncOptions {
  readonly stateDir: string;
  readonly machineId: string;
  readonly hubUrl: string;
  readonly inviteToken: string;
  readonly machineIdExplicit?: boolean;
  readonly allowInsecureRemote?: boolean;
  readonly label?: string;
  readonly cachePath?: string;
  readonly defaultStorePath?: string;
  readonly discoveredTargets?: readonly AdapterTarget[];
  readonly configDir?: string;
}

/** Joins first, then saves Hub mode and its cache path before peer credentials. */
export const configureHubSync = async (options: ConfigureHubSyncOptions): Promise<{ mode: "hub"; hubUrl: string; machineId: string; cachePath: string; folderPath: string }> => {
  const hubUrl = validateHubUrl(options.hubUrl, options.allowInsecureRemote);
  if (typeof options.inviteToken !== "string" || options.inviteToken.trim() === "" || options.inviteToken.length > 1024 || /[\u0000-\u0020\u007f]/.test(options.inviteToken)) throw new Error("Invite token is required, must be 1024 characters or fewer, and must not contain whitespace");
  if (!ID_PATTERN.test(options.machineId)) throw new Error("Invalid machine ID");
  const label = options.label?.trim();
  if (label !== undefined && (label.length > 128 || /[\u0000-\u001f\u007f]/.test(label))) throw new Error("Display name must be 128 characters or fewer and contain no control characters");
  return withStateLock(options.stateDir, async () => {
    await prepareStateDirectory(options.stateDir);
    const current = await readMachineSyncConfig(options.stateDir);
    const machineBase = machineForChange(current, options.machineId, undefined, options.defaultStorePath, options.machineIdExplicit ? options.machineId : undefined);
    const additions = await newTargetMappings(machineBase.targets, options.discoveredTargets ?? [], options.configDir);
    const machine: MachineLocalConfig = { ...machineBase, targets: { ...machineBase.targets, ...additions } };
    const previousHub = current?.sync.mode === "hub" ? current.sync : undefined;
    if (previousHub && (previousHub.hubUrl !== hubUrl || current?.machine !== machine.machine ||
        (options.cachePath !== undefined && path.resolve(options.cachePath) !== path.resolve(previousHub.cachePath)))) {
      throw new Error("Switch to Folder before joining a different Hub, changing the Hub machine ID, or choosing another cache path.");
    }
    const previousFolderPath = machine.sync.mode === "folder" ? machine.sync.storePath : machine.sync.folderPath;
    const folderPath = await validateStorePath(previousFolderPath ?? defaultFolderStorePath(), options.stateDir);
    const cachePath = previousHub ? await validateStorePath(previousHub.cachePath) : await chooseCachePath(options.stateDir, folderPath, options.cachePath);
    await assertPathsDisjoint(cachePath, folderPath, "Hub cache must be separate from the Folder store; choose a different cache path");
    const credentialsFile = path.join(options.stateDir, credentialFileName);
    const machinePath = path.join(options.stateDir, machineFileName);
    await (await containRoot(options.stateDir)).assertContained(credentialsFile);
    await (await containRoot(options.stateDir)).assertContained(machinePath);
    const previousCredentialBytes = await readBytesIfPresent(credentialsFile);
    if (previousCredentialBytes !== undefined) JSON.parse(previousCredentialBytes.toString("utf8"));
    const previousMachineBytes = await readBytesIfPresent(machinePath);
    const credentials = await joinHub({ hubUrl: options.hubUrl, inviteToken: options.inviteToken, machineId: machine.machine, label: label || undefined, allowInsecureRemote: options.allowInsecureRemote });
    const config: MachineLocalConfig = { ...machine, sync: {
      mode: "hub", hubUrl: credentials.hubUrl, allowInsecureRemote: options.allowInsecureRemote === true, pairingId: randomUUID(),
      cachePath, folderPath, folderMachineId: previousHub?.folderMachineId ?? current?.machine ?? machine.machine,
    } };
    try {
      if (!previousHub && !(await cachePathIsEmpty(cachePath))) throw new Error("Hub cache path became non-empty while joining; its existing files were left untouched");
      await fs.mkdir(cachePath, { recursive: true, mode: 0o700 });
      // machine.json names the cache before credentials exist. A crash in between
      // leaves Hub mode with no credentials, which daemon start refuses, instead
      // of a credential file that would treat the Folder store as the cache.
      await writeMachineConfig(options.stateDir, config);
      await atomicWriteFile(credentialsFile, canonicalJsonString(credentials), 0o600);
    } catch (error) {
      try {
        if (previousMachineBytes !== undefined) await atomicWriteFile(machinePath, previousMachineBytes, 0o600);
        else await fs.rm(machinePath, { force: true });
      } catch { /* Preserve the original write error. Daemon start still refuses a Folder store cache. */ }
      try {
        if (previousCredentialBytes !== undefined) await atomicWriteFile(credentialsFile, previousCredentialBytes, 0o600);
        else await fs.rm(credentialsFile, { force: true });
      } catch { /* Preserve the original write error; the credentials file remains private. */ }
      throw new Error(`Hub accepted the join, but local settings could not be saved: ${error instanceof Error ? error.message : String(error)}. Create a new invite and retry after fixing the local state directory.`);
    }
    return { mode: "hub", hubUrl: credentials.hubUrl, machineId: credentials.machineId, cachePath, folderPath };
  });
};

export interface ConfigureFolderSyncOptions {
  readonly stateDir: string;
  readonly machineId: string;
  readonly storePath?: string;
  readonly defaultStorePath?: string;
  readonly initialTargets?: MachineLocalConfig["targets"];
}

const validateFolderLayout = async (storePath: string, machineId: string): Promise<void> => {
  const guard = await containRoot(storePath);
  const validateFile = async (relative: string, decode: (value: unknown) => unknown): Promise<void> => {
    const file = path.join(guard.root, relative);
    await guard.assertContained(file);
    try {
      const contents = await readJsonIfPresent(file);
      if (contents !== undefined) decode(contents);
    } catch {
      throw new Error(`Could not read a valid ${relative} in the Folder store. Repair it or select another directory.`);
    }
  };
  const scopes = ["shared", path.join("machines", machineId)];
  for (const scope of scopes) {
    await validateStorePath(path.join(guard.root, scope, "skills"));
    await validateFile(path.join(scope, "config.json"), decodeScopeManifest);
  }
  await validateFile("trousse.json", decodeStoreMeta);
};

/** Switches back without deleting the Hub cache or moving either store. */
export const configureFolderSync = async (options: ConfigureFolderSyncOptions): Promise<{ mode: "folder"; storePath: string; staleCredentials: boolean }> => {
  return withStateLock(options.stateDir, async () => {
    await prepareStateDirectory(options.stateDir);
    const current = await readMachineSyncConfig(options.stateDir);
    const machine = machineForChange(current, options.machineId, options.initialTargets, options.defaultStorePath);
    const fallbackPath = current?.sync.mode === "hub" ? current.sync.folderPath : current?.sync.storePath;
    const storePath = await validateStorePath(options.storePath ?? fallbackPath ?? options.defaultStorePath ?? defaultFolderStorePath(), options.stateDir);
    if (current?.sync.mode === "hub") {
      await assertPathsDisjoint(storePath, current.sync.cachePath, "Folder store must be separate from the Hub cache; choose a different Folder path");
    }
    const machineId = current?.sync.mode === "hub" ? current.sync.folderMachineId ?? machine.machine : machine.machine;
    const config: MachineLocalConfig = { ...machine, machine: machineId, sync: { mode: "folder", storePath } };
    await validateFolderLayout(storePath, machineId);
    await fs.mkdir(storePath, { recursive: true, mode: 0o700 });
    await writeMachineConfig(options.stateDir, config);
    const credentialsFile = path.join(options.stateDir, credentialFileName);
    let staleCredentials = false;
    try {
      await (await containRoot(options.stateDir)).assertContained(credentialsFile);
      await fs.rm(credentialsFile, { force: true });
    }
    catch { staleCredentials = true; }
    return { mode: "folder", storePath, staleCredentials };
  });
};

const readSyncConnectionState = async (stateDir: string): Promise<{ pid: number; signature: string; state: string } | undefined> => {
  const file = path.join(stateDir, connectionFileName);
  try {
    await (await containRoot(stateDir)).assertContained(file);
    const value = await readJsonIfPresent(file) as { pid?: unknown; signature?: unknown; state?: unknown } | undefined;
    if (value && typeof value.pid === "number" && typeof value.signature === "string" && typeof value.state === "string") return { pid: value.pid, signature: value.signature, state: value.state };
  } catch { /* A missing or unreadable status file leaves status unknown. */ }
  return undefined;
};

export interface SyncRuntimeStatus {
  readonly daemonRunning: boolean;
  readonly restartRequired: boolean;
  readonly connectionState: "connected" | "connecting" | "disconnected" | "active" | "stopped" | "unknown";
  readonly runtimeMode?: "folder" | "hub";
}

export const getSyncRuntimeStatus = async (stateDir: string, machineId: string, sync: SyncModeConfig): Promise<SyncRuntimeStatus> => {
  const record = await readDaemonRecord(stateDir);
  const daemonRunning = (await localDaemonStatus(stateDir)).running;
  if (!daemonRunning || !record) return { daemonRunning: false, restartRequired: false, connectionState: "stopped" };
  const file = path.join(stateDir, "daemon.json");
  let recordSync: { mode?: unknown; signature?: unknown } = {};
  try { await (await containRoot(stateDir)).assertContained(file); recordSync = JSON.parse(await fs.readFile(file, "utf8")) as typeof recordSync; } catch {}
  const signature = syncConfigSignature(machineId, sync);
  const restartRequired = typeof recordSync.signature !== "string" || recordSync.signature !== signature;
  const runtimeMode = recordSync.mode === "folder" || recordSync.mode === "hub" ? recordSync.mode : undefined;
  if (sync.mode === "folder") return { daemonRunning: true, restartRequired, connectionState: restartRequired ? "unknown" : "active", ...(runtimeMode ? { runtimeMode } : {}) };
  const connection = await readSyncConnectionState(stateDir);
  const connectionState = connection?.pid === record.pid && connection.signature === recordSync.signature && ["connected", "connecting", "disconnected"].includes(connection.state)
    ? connection.state as SyncRuntimeStatus["connectionState"]
    : restartRequired ? "unknown" : "connecting";
  return { daemonRunning: true, restartRequired, connectionState, ...(runtimeMode ? { runtimeMode } : {}) };
};

export interface SyncOverview extends SyncRuntimeStatus {
  readonly mode: "folder" | "hub";
  readonly machineId: string;
  readonly storePath?: string;
  readonly cachePath?: string;
  readonly hubUrl?: string;
  readonly folderPath?: string;
  readonly credentialsStored: boolean;
  readonly credentialsFilePresent: boolean;
  readonly allowInsecureRemote?: boolean;
}

export const getSyncOverview = async (stateDir: string, fallback: { readonly machineId: string; readonly storePath: string }): Promise<SyncOverview> => {
  const machine = await readMachineSyncConfig(stateDir);
  const machineId = machine?.machine ?? fallback.machineId;
  const sync = machine?.sync ?? { mode: "folder" as const, storePath: path.resolve(fallback.storePath) };
  let credentialsStored = false; let credentialsFilePresent = false;
  const file = path.join(stateDir, credentialFileName);
  try {
    await (await containRoot(stateDir)).assertContained(file);
    const stat = await fs.lstat(file);
    credentialsFilePresent = stat.isFile() && !stat.isSymbolicLink();
  } catch { /* Missing or unsafe credentials are surfaced as not present. */ }
  if (sync.mode === "hub") {
    credentialsStored = Boolean(sync.machineToken);
    try {
      await (await containRoot(stateDir)).assertContained(file);
      const stat = await fs.lstat(file);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        const credentials = await readJsonIfPresent(file) as { hubUrl?: unknown; machineId?: unknown; token?: unknown } | undefined;
        credentialsStored = credentialsStored || (credentials?.hubUrl === sync.hubUrl && credentials.machineId === machineId && typeof credentials.token === "string" && credentials.token.length >= 16);
      }
    } catch { /* Missing or unsafe credentials are surfaced as not configured. */ }
  }
  const runtime = await getSyncRuntimeStatus(stateDir, machineId, sync);
  if (sync.mode === "folder") return { mode: "folder", machineId, storePath: sync.storePath, credentialsStored: false, credentialsFilePresent, ...runtime };
  return { mode: "hub", machineId, cachePath: sync.cachePath, hubUrl: sync.hubUrl, folderPath: sync.folderPath ?? defaultFolderStorePath(), credentialsStored, credentialsFilePresent, ...runtime, allowInsecureRemote: sync.allowInsecureRemote === true };
};
