#!/usr/bin/env bun
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { Effect } from "effect";
import cliPackage from "../package.json" with { type: "json" };
import {
  adoptItems, applyPlan, atomicWriteFile, canonicalJsonString, discoverTargets, exportBundle,
  importBundle, planMachine, remapTarget, rollbackApplication, runDoctor, runVerify,
  resolveScope, decodeMachineLocalConfig, decodeScopeManifest, decodeStoreMeta, ID_PATTERN, ADAPTER_IDS, containRoot, withStateLock, DEFAULT_PROXY_PORT, readProxyEndpoint, type AdapterId, type EngineContext, type MachineLocalConfig,
} from "@trousse/core";
import { TrousseDaemon, createUiHandler, generateServiceManifest, protectWindowsState, recoverPendingUiTransactions, startLocalUiServer } from "@trousse/daemon";
import { authorizeOAuth, ensureVaultKey, execStdioMcp, makeLiveKeychain, makeVaultService, oauthTokenId } from "@trousse/proxy";
import { HubDatabase, configureFolderSync, configureHubSync, dedicatedHubCachePath, defaultFolderStorePath, getSyncOverview, readMachineSyncConfig, startHubServer, validateFolderStorePath, type HubFallbackContext } from "@trousse/sync";

interface Args { readonly command: string; readonly positional: readonly string[]; readonly options: Readonly<Record<string, string | boolean>>; }

class CliArgumentError extends Error { readonly exitCode = 2; }

const parseArgs = (argv: readonly string[]): Args => {
  const options: Record<string, string | boolean> = Object.create(null) as Record<string, string | boolean>;
  const positional: string[] = [];
  const booleanFlags = new Set(["json", "force", "help", "version", "overwrite", "include-machines", "shared", "adopt", "open", "trust-localhost", "trust-proxy", "allow-insecure-remote", "token-stdin", "dry-run", "trousse-managed"]);
  const known = new Set(["json", "force", "help", "version", "overwrite", "include-machines", "shared", "adopt", "open", "trust-localhost", "trust-proxy", "allow-insecure-remote", "token-stdin", "dry-run", "trousse-managed", "store", "config-dir", "state-dir", "machine", "config", "skills", "digest", "port", "host", "db", "passphrase-env", "public-origin", "public-url", "token", "token-env", "label", "hub-url", "adapter"]);
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i]!;
    if (value === "-h") { options.help = true; continue; }
    if (value === "-v" || value === "-V") { options.version = true; continue; }
    if (!value.startsWith("--")) { positional.push(value); continue; }
    const eq = value.indexOf("=");
    const rawKey = value.slice(2, eq < 0 ? undefined : eq);
    const inline = eq < 0 ? undefined : value.slice(eq + 1);
    const key = rawKey!;
    if (!known.has(key)) throw new CliArgumentError(`unknown option: --${key}`);
    if (booleanFlags.has(key)) {
      if (inline !== undefined && inline !== "true" && inline !== "false") throw new CliArgumentError(`--${key} expects true or false`);
      options[key] = inline === undefined ? true : inline === "true";
    } else {
      const next = inline ?? argv[++i];
      if (next === undefined || next.startsWith("--")) throw new CliArgumentError(`missing value for --${key}`);
      options[key] = next;
    }
  }
  return { command: positional.shift() ?? "help", positional, options };
};

const value = (args: Args, key: string, fallback: string): string => {
  const candidate = args.options[key];
  return typeof candidate === "string" ? candidate : fallback;
};
const jsonMode = (args: Args): boolean => args.options["json"] === true;
const print = (args: Args, result: unknown): void => {
  if (jsonMode(args)) process.stdout.write(canonicalJsonString(result));
  else if (typeof result === "string") process.stdout.write(`${result}\n`);
  else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
};

const context = async (args: Args): Promise<EngineContext> => {
  const home = process.env["HOME"] ?? process.env["USERPROFILE"] ?? process.cwd();
  const stateDir = path.resolve(value(args, "state-dir", path.join(home, ".trousse", "state")));
  const machineFile = path.join(stateDir, "machine.json");
  await (await containRoot(stateDir)).assertContained(machineFile);
  const savedRaw = await readJsonIfPresent(machineFile);
  const saved = savedRaw === undefined ? undefined : decodeMachineLocalConfig(savedRaw);
  const storeRoot = path.resolve(value(args, "store", saved ? saved.sync.mode === "hub" ? saved.sync.cachePath : saved.sync.storePath : path.join(home, ".trousse", "store")));
  if (saved?.sync.mode !== "hub") await validateFolderStorePath(storeRoot, stateDir);
  const machineId = value(args, "machine", saved?.machine ?? "default");
  if (!ID_PATTERN.test(machineId)) throw new CliArgumentError("invalid machine id");
  const configDir = path.resolve(value(args, "config-dir", home));
  const discovered = async () => (await discoverTargets({ homeDir: configDir })).map((target) => ({ ...target, config: target.config }));
  if (args.command === "discover") return { storeRoot, stateDir, machineId, targets: await discovered(), machineConfigPath: machineFile };
  await (await containRoot(stateDir)).assertContained(machineFile);
  let machineExists = false;
  try {
    const stat = await fs.lstat(machineFile);
    machineExists = stat.isFile() && !stat.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const targets = args.command === "init" || !machineExists ? await discovered() : undefined;
  return { storeRoot, stateDir, machineId, targets, machineConfigPath: machineFile };
};

const init = async (ctx: EngineContext, configDir: string): Promise<unknown> => {
  const saved = await readMachineSyncConfig(ctx.stateDir);
  if (saved?.sync.mode !== "hub" || path.resolve(saved.sync.cachePath) !== ctx.storeRoot) {
    await validateFolderStorePath(ctx.storeRoot, ctx.stateDir);
  }
  const storeGuard = await containRoot(ctx.storeRoot);
  const stateGuard = await containRoot(ctx.stateDir);
  for (const target of [path.join(ctx.storeRoot, "shared", "skills"), path.join(ctx.storeRoot, "machines", ctx.machineId, "skills"), path.join(ctx.storeRoot, "shared", "config.json"), path.join(ctx.storeRoot, "machines", ctx.machineId, "config.json"), path.join(ctx.storeRoot, "trousse.json")]) await storeGuard.assertContained(target);
  for (const target of [ctx.stateDir, path.join(ctx.stateDir, "machine.json")]) await stateGuard.assertContained(target);
  const manifestPaths = [path.join(ctx.storeRoot, "shared", "config.json"), path.join(ctx.storeRoot, "machines", ctx.machineId, "config.json")];
  for (const manifestPath of manifestPaths) {
    try { decodeScopeManifest(JSON.parse(await fs.readFile(manifestPath, "utf8")) as unknown); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const targets = ctx.targets ?? [];
  const machine = {
    machine: ctx.machineId,
    sync: { mode: "folder", storePath: ctx.storeRoot },
    targets: Object.fromEntries(targets.map((target) => [target.id, { adapter: target.adapter ?? target.id, config: target.config, skills: target.skills }])),
  };
  const metadataPath = path.join(ctx.storeRoot, "trousse.json");
  try { decodeStoreMeta(JSON.parse(await fs.readFile(metadataPath, "utf8")) as unknown); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const machinePath = path.join(ctx.stateDir, "machine.json");
  const checkTree = async (root: string, relatives: readonly string[]): Promise<void> => {
    try {
      const rootStat = await fs.lstat(root);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new CliArgumentError(`init destination is not a directory: ${root}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const rel of relatives) {
      let current = root;
      for (const part of rel.split("/").filter(Boolean)) {
        current = path.join(current, part);
        try {
          const stat = await fs.lstat(current);
          if (!stat.isDirectory() || stat.isSymbolicLink()) throw new CliArgumentError(`init destination is not a directory: ${current}`);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
          throw error;
        }
      }
    }
  };
  await checkTree(storeGuard.root, ["shared/skills", `machines/${ctx.machineId}/skills`]);
  await checkTree(stateGuard.root, []);
  decodeMachineLocalConfig(machine);
  for (const manifestPath of manifestPaths) await storeGuard.assertContained(manifestPath);
  await storeGuard.assertContained(metadataPath);
  await stateGuard.assertContained(machinePath);
  return withStateLock(ctx.stateDir, async () => {
    let machineMissing = false;
    let existingMachine: ReturnType<typeof decodeMachineLocalConfig> | undefined;
    await stateGuard.assertContained(machinePath);
    try { existingMachine = decodeMachineLocalConfig(JSON.parse(await fs.readFile(machinePath, "utf8")) as unknown); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; machineMissing = true; }
    let metadataStillMissing = false;
    try { decodeStoreMeta(JSON.parse(await fs.readFile(metadataPath, "utf8")) as unknown); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; metadataStillMissing = true; }
    await fs.mkdir(path.join(ctx.storeRoot, "shared", "skills"), { recursive: true });
    await fs.mkdir(path.join(ctx.storeRoot, "machines", ctx.machineId, "skills"), { recursive: true });
    await fs.mkdir(ctx.stateDir, { recursive: true });
    for (const manifestPath of manifestPaths) {
      try { await fs.access(manifestPath); } catch { await atomicWriteFile(manifestPath, "{}\n", 0o600); }
    }
    if (metadataStillMissing) await atomicWriteFile(metadataPath, canonicalJsonString({ version: 1, storeId: randomUUID(), createdAt: new Date().toISOString() }), 0o600);
    let reportedTargets = targets.length;
    if (machineMissing) await atomicWriteFile(machinePath, canonicalJsonString(machine), 0o600);
    else if (existingMachine) {
      const discovered = await discoverTargets({ homeDir: configDir });
      const nextTargets = { ...existingMachine.targets };
      let added = false;
      for (const target of discovered) {
        if (!target.adapter || Object.hasOwn(nextTargets, target.id)) continue;
        nextTargets[target.id] = { adapter: target.adapter, config: target.config, skills: target.skills };
        added = true;
      }
      if (added) {
        const merged = { ...existingMachine, targets: nextTargets };
        decodeMachineLocalConfig(merged);
        await atomicWriteFile(machinePath, canonicalJsonString(merged), 0o600);
      }
      reportedTargets = Object.keys(nextTargets).length;
    }
    return { storeRoot: ctx.storeRoot, stateDir: ctx.stateDir, machineId: ctx.machineId, targets: reportedTargets };
  });
};

const homeDir = (): string => process.env.HOME ?? process.env.USERPROFILE ?? process.cwd();
const hubCredentialsFileExists = async (dir: string): Promise<boolean> => {
  const credentialsPath = path.join(dir, "hub-credentials.json");
  try {
    await (await containRoot(dir)).assertContained(credentialsPath);
    await fs.lstat(credentialsPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};
const defaults = (args: Args) => ({
  storeRoot: path.resolve(value(args, "store", path.join(homeDir(), ".trousse", "store"))),
  stateDir: path.resolve(value(args, "state-dir", path.join(homeDir(), ".trousse", "state"))),
  machineId: value(args, "machine", "default"),
});
const browserOpen = async (url: string): Promise<void> => {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  await new Promise<void>((resolve, reject) => { const child = spawn(command, args, { stdio: "ignore", detached: true }); child.once("error", reject); child.once("spawn", () => { child.unref(); resolve(); }); });
};
const vaultAccess = async (storeRoot: string, stateDir: string) => {
  const keychain = makeLiveKeychain({ configDir: path.join(stateDir, "keychain") }); const key = await ensureVaultKey(keychain);
  const file = path.join(storeRoot, "vault", "vault.enc.json"); return { keychain, key, api: makeVaultService(file, key) };
};
const runServiceCommand = async (command: readonly string[]): Promise<void> => {
  await new Promise<void>((resolve, reject) => { const child = spawn(command[0]!, command.slice(1), { stdio: "inherit" }); child.once("error", reject); child.once("close", code => code === 0 ? resolve() : reject(new Error(`service command exited ${code ?? 1}`))); });
};
const helpText = `Trousse — manage skills and MCPs across harnesses

Commands:
  init | discover | adopt | remap | effective | plan | apply | status | rollback | doctor | verify | version
  export FILE | import FILE
  ui [--port N] [--host 127.0.0.1] [--open]  Start the local Web UI
  daemon start|stop|status|install|uninstall [--port N]
  auth MCP [--adapter ID]               Authenticate an OAuth MCP
  exec MCP [--adapter ID]               Run a configured stdio MCP
  vault status|key|set NAME|delete NAME|list
  sync status|folder [--store PATH]       Inspect sync or switch back to Folder mode
  serve [--port N] [--host H] [--db PATH] [--passphrase-env ENV] [--trust-localhost]
        [--public-origin URL] [--public-url URL] [--trust-proxy]
  join HUB_URL --token-env ENV|--token-stdin [--machine ID] [--label NAME]
  hub invite|peers|revoke [MACHINE] [--hub-url URL] [--db PATH]

Global options: --store PATH --config-dir PATH --state-dir PATH --machine ID --json -h, --help --version, -v, -V
`;

const runIntegrated = async (args: Args): Promise<boolean> => {
  const initial = defaults(args); let storeRoot = initial.storeRoot; const { stateDir } = initial; let { machineId } = initial; let savedMachine: ReturnType<typeof decodeMachineLocalConfig> | undefined;
  const daemonAction = args.positional[0] ?? "status";
  if (["vault", "auth", "exec"].includes(args.command) ||
      (args.command === "daemon" && ["start", "install"].includes(daemonAction))) {
    savedMachine = await readMachineSyncConfig(stateDir);
    if (typeof args.options.machine !== "string" && savedMachine) machineId = savedMachine.machine;
    if (typeof args.options.store !== "string" && savedMachine) storeRoot = path.resolve(savedMachine.sync.mode === "hub" ? savedMachine.sync.cachePath : savedMachine.sync.storePath);
  }
  const port = Number(value(args, "port", args.command === "ui" ? "3141" : "0"));
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CliArgumentError("--port must be an integer from 0 to 65535");
  if (args.command === "ui") {
    const machinePath = path.join(stateDir, "machine.json");
    await (await containRoot(stateDir)).assertContained(machinePath);
    const savedRaw = await readJsonIfPresent(machinePath);
    const savedMachineConfig = savedRaw === undefined ? undefined : decodeMachineLocalConfig(savedRaw);
    if (typeof args.options.machine !== "string") {
      if (savedMachineConfig) machineId = savedMachineConfig.machine;
      else {
        const credentialsPath = path.join(stateDir, "hub-credentials.json");
        await (await containRoot(stateDir)).assertContained(credentialsPath);
        const legacyCredentials = await readJsonIfPresent(credentialsPath) as { machineId?: string } | undefined;
        if (legacyCredentials?.machineId && ID_PATTERN.test(legacyCredentials.machineId)) machineId = legacyCredentials.machineId;
      }
    }
    if (typeof args.options.store !== "string" && savedMachineConfig) {
      storeRoot = path.resolve(savedMachineConfig.sync.mode === "hub" ? savedMachineConfig.sync.cachePath : savedMachineConfig.sync.storePath);
    }
    if (savedMachineConfig?.sync.mode !== "hub") await validateFolderStorePath(storeRoot, stateDir);
    const metadataPath = path.join(storeRoot, "trousse.json");
    await (await containRoot(storeRoot)).assertContained(metadataPath);
    let metadataExists = false;
    try { decodeStoreMeta(JSON.parse(await fs.readFile(metadataPath, "utf8")) as unknown); metadataExists = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (!metadataExists || savedRaw === undefined) {
      const configDir = path.resolve(value(args, "config-dir", homeDir()));
      const uiArgs: Args = { ...args, options: { ...args.options, store: storeRoot, machine: machineId, "state-dir": stateDir } };
      await init(await context(uiArgs), configDir);
    }
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId, port });
    const url = `http://127.0.0.1:${server.port}`; process.stdout.write(`${url}\n`); if (args.options.open) await browserOpen(url);
    await new Promise<void>(resolve => { process.once("SIGINT", resolve); process.once("SIGTERM", resolve); }); await server.stop(true); return true;
  }
  if (args.command === "daemon") {
    const action = args.positional[0] ?? "status"; const statePath = path.join(stateDir, "daemon.json");
    if (action === "status" || action === "stop") { try { const state = JSON.parse(await fs.readFile(statePath, "utf8")) as { pid: number; port: number; proxyToken: string; startedAt: string }; let alive = false; try { process.kill(state.pid, 0); alive = true; } catch {} let identity = false; if (alive && typeof state.proxyToken === "string") { const response = await fetch(`http://127.0.0.1:${state.port}/__trousse/identity`, { headers: { authorization: `Bearer ${state.proxyToken}` }, signal: AbortSignal.timeout(1500) }).catch(() => undefined); identity = Boolean(response?.ok && (await response.json().catch(() => ({})) as { pid?: number }).pid === state.pid); } if (action === "stop") { if (identity) process.kill(state.pid, "SIGTERM"); print(args, { stopped: identity }); } else print(args, { running: identity, pid: identity ? state.pid : null, port: identity ? state.port : null, startedAt: identity ? state.startedAt : null, statePath }); } catch { print(args, action === "stop" ? { stopped: false } : { running: false, pid: null, port: null, startedAt: null, statePath }); } return true; }
    const sync = savedMachine?.sync;
    if ((action === "start" || action === "install") && sync?.mode === "hub" &&
        (storeRoot !== path.resolve(sync.cachePath) || machineId !== savedMachine?.machine)) {
      throw new CliArgumentError("This machine is joined to a Hub. Start or reinstall the daemon without --store or --machine so it uses the saved Hub cache and machine ID.");
    }
    let hubCachePath: string | undefined;
    if (action === "start" || action === "install") {
      if (sync?.mode === "hub") {
        hubCachePath = await dedicatedHubCachePath(sync);
        if (!hubCachePath) throw new CliArgumentError("Local Hub settings are incomplete. The Hub cache must be separate from the Folder store. Join the Hub again before starting or installing the daemon.");
      } else if (await hubCredentialsFileExists(stateDir)) {
        // Credentials alone have no cache path. Do not treat the Folder store as a Hub cache.
        throw new CliArgumentError("Local Hub settings are incomplete. Join the Hub again before starting or installing the daemon.");
      }
    }
    if ((action === "start" || action === "install") && sync?.mode !== "hub") await validateFolderStorePath(storeRoot, stateDir);
    const explicitPort = typeof args.options.port === "string";
    const daemonPort = explicitPort ? port : (await readProxyEndpoint(stateDir))?.port ?? DEFAULT_PROXY_PORT;
    const launchArgs = ["daemon", "start", "--state-dir", stateDir,
      ...(typeof args.options.store === "string" ? ["--store", storeRoot] : []),
      ...(typeof args.options.machine === "string" ? ["--machine", machineId] : []),
      ...(explicitPort ? ["--port", String(port)] : [])];
    const compiled = (process.argv[1] ?? "").startsWith("/$bunfs/") || !["bun", "bun.exe"].includes(path.basename(process.execPath).toLowerCase());
    const command = compiled ? [process.execPath, ...launchArgs] : [process.execPath, process.argv[1] ?? "trousse", ...launchArgs];
    const manifest = generateServiceManifest({ command });
    if (action === "install") { if (args.options["dry-run"] === true) { print(args, { command, manifest: manifest.contents }); return true; } await fs.mkdir(path.dirname(manifest.path), { recursive: true }); await atomicWriteFile(manifest.path, manifest.contents, 0o600); for (const cmd of manifest.installCommands) await runServiceCommand(cmd); print(args, { installed: manifest.path }); return true; }
    if (action === "uninstall") { for (const cmd of manifest.uninstallCommands) await runServiceCommand(cmd).catch(() => undefined); await fs.rm(manifest.path, { force: true }); print(args, { uninstalled: true }); return true; }
    if (action !== "start") throw new CliArgumentError("daemon expects start, stop, status, install, or uninstall");
    if (sync?.mode === "hub" && !hubCachePath) throw new CliArgumentError("Local Hub settings are incomplete. The Hub cache must be separate from the Folder store. Join the Hub again before starting or installing the daemon.");
    let credentials: { hubUrl: string; machineId: string; token: string } | undefined;
    if (sync?.mode === "hub" && hubCachePath) {
      const credentialsPath = path.join(stateDir, "hub-credentials.json");
      await (await containRoot(stateDir)).assertContained(credentialsPath);
      const storedCredentials = await readJsonIfPresent(credentialsPath) as { hubUrl?: string; machineId?: string; token?: string } | undefined;
      credentials = storedCredentials?.hubUrl === sync.hubUrl && storedCredentials.machineId === machineId && typeof storedCredentials.token === "string"
        ? { hubUrl: storedCredentials.hubUrl, machineId, token: storedCredentials.token }
        : sync.machineToken ? { hubUrl: sync.hubUrl, machineId, token: sync.machineToken } : undefined;
      if (!credentials) throw new CliArgumentError("Hub mode has no valid saved peer credentials. Join the same Hub again with a fresh invite.");
    }
    const daemonRoot = sync?.mode === "hub" && hubCachePath ? hubCachePath : storeRoot;
    const vault = await vaultAccess(daemonRoot, stateDir);
    const loadScope = () => resolveScope(daemonRoot, machineId);
    const daemonSyncConfig = sync?.mode === "hub" && hubCachePath && credentials
      ? { ...sync, hubUrl: credentials.hubUrl, cachePath: hubCachePath }
      : { mode: "folder" as const, storePath: storeRoot };
    // Older Hub joins required an explicit opt-in for remote HTTP but did not save it. A credential file alone does not.
    const allowInsecureRemote = sync?.mode === "hub" ? sync.allowInsecureRemote ?? sync.folderPath === undefined : false;
    const daemon = new TrousseDaemon({ stateDir, machineId, mcps: async () => { const scope = await loadScope(); return Object.fromEntries(Object.entries(scope.mcps).filter(([, item]) => item.enabled).map(([id, item]) => [id, item.config])); }, resolveMcp: async (id, adapterId) => { const item = (await loadScope()).mcps[id]; if (!item?.enabled) return undefined; if (adapterId && (ADAPTER_IDS as readonly string[]).includes(adapterId)) { const spec = item.specs[adapterId as AdapterId]; if (spec) return spec; } return item.config; }, vault: vault.api, proxyPort: daemonPort, syncConfig: daemonSyncConfig, hub: credentials && hubCachePath ? { ...credentials, cachePath: hubCachePath, allowInsecureRemote } : undefined });
    const handle = await daemon.start(); print(args, { running: true, port: handle.port, statePath: handle.statePath }); await new Promise<void>(resolve => { process.once("SIGINT", resolve); process.once("SIGTERM", resolve); }); await daemon.stop(); return true;
  }
  if (args.command === "vault") {
    const [action = "status", name] = args.positional; const vaultFile = path.join(storeRoot, "vault", "vault.enc.json");
    if (action === "status") { try { const key = await makeLiveKeychain({ configDir: path.join(stateDir, "keychain") }).getVaultKey(); if (!key) { print(args, { unlocked: false, secrets: [], oauth: [] }); return true; } const api = makeVaultService(vaultFile, key); print(args, { unlocked: true, secrets: await Effect.runPromise(api.listSecretNames()), oauth: await Effect.runPromise(api.listOAuthMcps()) }); } catch { print(args, { unlocked: false, secrets: [], oauth: [] }); } return true; }
    if (action === "key") { const { key } = await vaultAccess(storeRoot, stateDir); print(args, key); return true; }
    if (action === "list") { const { api } = await vaultAccess(storeRoot, stateDir); print(args, await Effect.runPromise(api.listSecretNames())); return true; }
    if (action === "set") { if (!name || !/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(name)) throw new CliArgumentError("vault set requires a valid secret name"); const secret = await Bun.stdin.text(); const { api } = await vaultAccess(storeRoot, stateDir); await Effect.runPromise(api.setSecret(name, secret.replace(/\r?\n$/, ""))); print(args, { name, stored: true }); return true; }
    if (action === "delete") { if (!name || !/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(name)) throw new CliArgumentError("vault delete requires a valid secret name"); const { api } = await vaultAccess(storeRoot, stateDir); await Effect.runPromise(api.deleteSecret(name)); print(args, { name, deleted: true }); return true; }
    throw new CliArgumentError("vault expects status, key, set NAME, delete NAME, or list");
  }
  if (args.command === "exec" || args.command === "auth") {
    const id = args.positional[0]; if (!id || !ID_PATTERN.test(id)) throw new CliArgumentError(`${args.command} requires a valid MCP id`);
    const scope = await resolveScope(storeRoot, machineId); const item = scope.mcps[id]; if (!item) throw new Error(`MCP not found: ${id}`);
    const adapterId = typeof args.options.adapter === "string" ? args.options.adapter : undefined;
    if (adapterId && !(ADAPTER_IDS as readonly string[]).includes(adapterId)) throw new CliArgumentError("--adapter must be a known adapter id");
    const spec = adapterId ? item.specs[adapterId as AdapterId] ?? item.config : item.config;
    if (args.command === "exec") {
      const names = spec.env_refs ?? [];
      const secrets: Record<string, string> = {};
      if (names.length) {
        try {
          const { api } = await vaultAccess(storeRoot, stateDir);
          for (const name of names) {
            const value = await Effect.runPromise(api.getSecret(name));
            if (value !== undefined) secrets[name] = value;
          }
        } catch { /* A missing or locked vault leaves the shell environment as the fallback. */ }
      }
      const code = await execStdioMcp(spec, { secrets });
      if (typeof code === "number") process.exitCode = code;
      return true;
    }
    if (!spec.url || !spec.oauth) throw new Error("MCP does not use Trousse-managed OAuth");
    const { api } = await vaultAccess(storeRoot, stateDir);
    const result = await authorizeOAuth(oauthTokenId(id, adapterId, spec, item.config), spec.oauth.resource ?? spec.url, api, { openAuthorizationUrl: browserOpen });
    print(args, "status" in result ? result : { connected: true });
    return true;
  }
  if (args.command === "join") {
    const hubUrl = args.positional[0]; let inviteToken = "";
    if (args.options["token-stdin"] === true) inviteToken = (await Bun.stdin.text()).trim();
    else if (typeof args.options["token-env"] === "string") inviteToken = process.env[args.options["token-env"]] ?? "";
    if (!hubUrl || !inviteToken) throw new CliArgumentError("join requires HUB_URL and --token-env ENV or --token-stdin");
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 }); if (process.platform === "win32") await protectWindowsState(stateDir);
    const discovered = await discoverTargets(); const initialTargets: MachineLocalConfig["targets"] = Object.fromEntries(discovered.map(target => [target.id, { adapter: (target.adapter ?? target.id) as AdapterId, config: target.config, skills: target.skills }]));
    const result = await configureHubSync({ stateDir, machineId, machineIdExplicit: typeof args.options.machine === "string", hubUrl, inviteToken, allowInsecureRemote: args.options["allow-insecure-remote"] === true, label: typeof args.options.label === "string" ? args.options.label : undefined, defaultStorePath: defaultFolderStorePath(), ...(typeof args.options.store === "string" ? { cachePath: storeRoot } : {}), initialTargets });
    print(args, { joined: true, hubUrl: result.hubUrl, machineId: result.machineId, cachePath: result.cachePath, folderPath: result.folderPath, restartRequired: true }); return true;
  }
  if (args.command === "sync") {
    const [action] = args.positional; const { stateDir, machineId } = defaults(args);
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
    if (action === "status") {
      const fallbackStorePath = typeof args.options.store === "string" ? path.resolve(args.options.store) : defaultFolderStorePath();
      print(args, await getSyncOverview(stateDir, { machineId, storePath: fallbackStorePath })); return true;
    }
    if (action === "folder") {
      const result = await configureFolderSync({ stateDir, machineId, ...(typeof args.options.store === "string" ? { storePath: path.resolve(args.options.store) } : {}), defaultStorePath: defaultFolderStorePath() });
      print(args, { ...result, restartRequired: true }); return true;
    }
    throw new CliArgumentError("sync expects status or folder; use `trousse join HUB_URL --token-env ENV` to join a Hub");
  }
  if (args.command === "hub") {
    const hubUrl = typeof args.options["hub-url"] === "string" ? args.options["hub-url"] : undefined;
    if (hubUrl) {
      const base = new URL(hubUrl); const isLoopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(base.hostname); if (base.protocol !== "https:" && !isLoopback && args.options["allow-insecure-remote"] !== true) throw new CliArgumentError("remote Hub URLs must use HTTPS (or pass --allow-insecure-remote explicitly)"); const passphraseName = "TROUSSE_HUB_PASSPHRASE"; const passphrase = process.env[passphraseName]; if (!passphrase) throw new CliArgumentError(`remote hub administration requires ${passphraseName}`);
      const login = await fetch(new URL("/api/auth/login", base), { method: "POST", headers: { "content-type": "application/json", origin: base.origin }, body: JSON.stringify({ passphrase }), redirect: "error" });
      if (!login.ok) throw new Error(`Hub login failed (${login.status})`);
      const csrf = login.headers.get("x-trousse-csrf") ?? (await login.clone().json() as { csrfToken?: string }).csrfToken ?? ""; const cookie = login.headers.get("set-cookie")?.split(";")[0];
      if (!cookie || !csrf) throw new Error("Hub login did not create an owner session");
      const request = async (pathname: string, method = "GET", body?: unknown) => { const response = await fetch(new URL(pathname, base), { method, headers: { cookie, origin: base.origin, "x-csrf-token": csrf, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "error" }); if (!response.ok) throw new Error(`Hub request failed (${response.status})`); return response.status === 204 ? undefined : response.json(); };
      const [action, machine] = args.positional;
      if (action === "invite") { if (machine && !ID_PATTERN.test(machine)) throw new CliArgumentError("hub invite MACHINE must be a valid machine id"); print(args, await request("/api/hub/invites", "POST", { ...(machine ? { machineId: machine } : {}) })); return true; }
      if (action === "peers") { print(args, await request("/api/hub/peers")); return true; }
      if (action === "revoke") { if (!machine || !ID_PATTERN.test(machine)) throw new CliArgumentError("hub revoke requires MACHINE"); print(args, await request(`/api/hub/peers/${encodeURIComponent(machine)}/revoke`, "POST")); return true; }
      throw new CliArgumentError("hub expects invite, peers, or revoke MACHINE");
    }
    const dbFile = path.resolve(value(args, "db", path.join(homeDir(), ".trousse", "hub.sqlite"))); await fs.mkdir(path.dirname(dbFile), { recursive: true, mode: 0o700 }); const db = new HubDatabase(dbFile);
    try { const action = args.positional[0]; if (action === "invite") { const id = args.positional[1]; if (id !== undefined && !ID_PATTERN.test(id)) throw new CliArgumentError("hub invite MACHINE must be a valid machine id"); const invite = db.createInvite(id ?? null); print(args, invite); return true; } if (action === "peers") { print(args, db.listPeers()); return true; } if (action === "revoke") { const id = args.positional[1]; if (!id || !ID_PATTERN.test(id)) throw new CliArgumentError("hub revoke requires MACHINE"); db.revokePeer(id); print(args, { machineId: id, revoked: true }); return true; } throw new CliArgumentError("hub expects invite, peers, or revoke MACHINE"); } finally { db.close(); }
  }
  if (args.command === "serve") {
    const dbPath = path.resolve(value(args, "db", path.join(homeDir(), ".trousse", "hub.sqlite"))); const host = value(args, "host", "0.0.0.0"); const envName = value(args, "passphrase-env", ""); const passphrase = envName ? process.env[envName] : undefined;
    if (!passphrase && !args.options["trust-localhost"]) throw new CliArgumentError("serve requires --passphrase-env ENV or --trust-localhost");
    const publicOrigin = value(args, "public-origin", "") || undefined;
    let hubContext: HubFallbackContext | undefined;
    const hubProxy: HubFallbackContext = {
      ownerAuthorized: (request, modifying) => hubContext?.ownerAuthorized(request, modifying) ?? false,
      invokePeerRpc: (id, method, input) => hubContext ? hubContext.invokePeerRpc(id, method, input) : Promise.reject(new Error("Hub is not ready")),
      broadcastStoreUpdated: () => hubContext?.broadcastStoreUpdated() ?? Promise.resolve(),
      broadcastVaultUpdated: () => hubContext?.broadcastVaultUpdated() ?? Promise.resolve(),
      subscribeEvents: listener => hubContext?.subscribeEvents(listener) ?? (() => {}),
      listPeers: () => hubContext?.listPeers() ?? [],
      runWriteLock: fn => hubContext ? hubContext.runWriteLock(fn) : fn(),
      sessionToken: request => hubContext?.sessionToken(request),
      sessionValid: token => hubContext?.sessionValid(token) ?? false,
    };
    const uiHandler = createUiHandler({ storeRoot, stateDir, machineId, mode: "hub", hostname: host, publicOrigin, hub: hubProxy });
    await recoverPendingUiTransactions(stateDir, storeRoot);
    const hub = await startHubServer({ storeRoot, dbPath, hostname: host, port: port || 0, ownerPassphrase: passphrase, trustLocalhost: args.options["trust-localhost"] === true, publicOrigin, publicUrl: value(args, "public-url", "") || undefined, trustProxy: args.options["trust-proxy"] === true, fallbackHandler: (request, ctx) => { hubContext = ctx; return uiHandler(request); } });
    print(args, { url: `http://${host}:${hub.server.port}`, dbPath }); await new Promise<void>(resolve => { process.once("SIGINT", resolve); process.once("SIGTERM", resolve); }); hub.close(); return true;
  }
  return false;
};

const readJsonIfPresent = async (file: string): Promise<unknown | undefined> => { try { return JSON.parse(await fs.readFile(file, "utf8")) as unknown; } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } };

const cliVersion = cliPackage.version;
const printVersion = (args: Args): void => {
  if (jsonMode(args)) process.stdout.write(canonicalJsonString({ version: cliVersion }));
  else process.stdout.write(`${cliVersion}\n`);
};

const run = async (args: Args): Promise<void> => {
  if (args.command === "help" || args.options["help"] === true) { print(args, helpText.trimEnd()); return; }
  if (args.command === "version" || args.options["version"] === true) { printVersion(args); return; }
  if (args.command === "discover") { print(args, await discoverTargets({ homeDir: path.resolve(value(args, "config-dir", homeDir())) })); return; }
  if (await runIntegrated(args)) return;
  const ctx = await context(args);
  switch (args.command) {
    case "init": print(args, await init(ctx, path.resolve(value(args, "config-dir", homeDir())))); return;
    case "discover": print(args, ctx.targets ?? []); return;
    case "adopt": print(args, await adoptItems(ctx, { ids: args.positional, scope: args.options["shared"] ? "shared" : "machine" })); return;
    case "remap": {
      const targetId = args.positional[0];
      if (!targetId) throw new Error("usage: remap TARGET [--config PATH] [--skills PATH]");
      const nextPaths: { config?: string; skills?: string } = {};
      if (typeof args.options["config"] === "string") nextPaths.config = args.options["config"];
      if (typeof args.options["skills"] === "string") nextPaths.skills = args.options["skills"];
      await remapTarget(ctx, targetId, nextPaths);
      print(args, { targetId, remapped: true }); return;
    }
    case "effective": print(args, await resolveScope(ctx.storeRoot, ctx.machineId)); return;
    case "plan": print(args, await planMachine(ctx)); return;
    case "apply": print(args, await applyPlan(ctx, { expectedPlanDigest: typeof args.options["digest"] === "string" ? args.options["digest"] : undefined, force: args.options["force"] === true })); return;
    case "status": print(args, await planMachine(ctx)); return;
    case "rollback": {
      const applicationId = args.positional[0];
      if (!applicationId) throw new Error("usage: rollback APPLICATION_ID");
      await rollbackApplication(ctx, applicationId); print(args, { applicationId, rolledBack: true }); return;
    }
    case "doctor": print(args, await runDoctor(ctx)); return;
    case "verify": {
      const results = await runVerify(ctx); print(args, results);
      if (results.some((result) => result.status === "failed")) process.exitCode = 1;
      return;
    }
    case "export": {
      const output = args.positional[0]; if (!output) throw new Error("usage: export OUTPUT.trousse");
      print(args, await exportBundle(ctx.storeRoot, output, { includeMachines: args.options["include-machines"] !== false })); return;
    }
    case "import": {
      const input = args.positional[0]; if (!input) throw new Error("usage: import INPUT.trousse");
      print(args, await importBundle(ctx.storeRoot, input, { overwrite: args.options["overwrite"] === true })); return;
    }
    default: throw new Error(`unknown command: ${args.command}`);
  }
};

try {
  const args = parseArgs(process.argv.slice(2));
  const count = args.positional.length;
  const minMax: Record<string, [number, number]> = { help: [0, 0], version: [0, 0], init: [0, 0], discover: [0, 0], adopt: [0, Number.MAX_SAFE_INTEGER], remap: [1, 1], effective: [0, 0], plan: [0, 0], apply: [0, 0], status: [0, 0], rollback: [1, 1], doctor: [0, 0], verify: [0, 0], export: [1, 1], import: [1, 1], ui: [0, 0], daemon: [0, 1], auth: [1, 1], exec: [1, 1], vault: [0, 2], serve: [0, 0], join: [1, 1], sync: [1, 1], hub: [1, 2] };
  const range = minMax[args.command];
  if (!range) throw new CliArgumentError(`unknown command: ${args.command}`);
  const allowedOptions: Record<string, readonly string[]> = {
    help: ["json", "help", "version"], version: ["json", "help", "version"], init: ["store", "config-dir", "state-dir", "machine", "json", "help"], discover: ["config-dir", "json", "help"],
    adopt: ["store", "config-dir", "state-dir", "machine", "shared", "json", "help"], remap: ["state-dir", "machine", "config", "skills", "json", "help"],
    effective: ["store", "machine", "json", "help"], plan: ["store", "state-dir", "machine", "json", "help"], apply: ["store", "state-dir", "machine", "digest", "force", "json", "help"],
    status: ["store", "state-dir", "machine", "json", "help"], rollback: ["state-dir", "machine", "json", "help"], doctor: ["store", "state-dir", "machine", "json", "help"], verify: ["state-dir", "machine", "json", "help"],
    export: ["store", "include-machines", "json", "help"], import: ["store", "overwrite", "json", "help"],
    ui: ["store", "state-dir", "machine", "port", "host", "open", "json", "help"],
    daemon: ["store", "state-dir", "machine", "port", "dry-run", "json", "help"],
    auth: ["store", "state-dir", "machine", "config-dir", "adapter", "json", "help"],
    exec: ["store", "state-dir", "machine", "config-dir", "adapter", "trousse-managed", "json", "help"],
    vault: ["store", "state-dir", "config-dir", "json", "help"],
    serve: ["store", "state-dir", "machine", "port", "host", "db", "passphrase-env", "trust-localhost", "public-origin", "public-url", "trust-proxy", "json", "help"],
    join: ["store", "state-dir", "machine", "token-env", "token-stdin", "allow-insecure-remote", "label", "json", "help"],
    sync: ["store", "state-dir", "machine", "json", "help"],
    hub: ["db", "hub-url", "allow-insecure-remote", "json", "help"],
  };
  const allowed = new Set(["store", "config-dir", "state-dir", "machine", ...(allowedOptions[args.command] ?? [])]);
  for (const key of Object.keys(args.options)) if (!allowed.has(key)) throw new CliArgumentError(`option --${key} is not valid for ${args.command}`);
  const helpRequested = args.options["help"] === true;
  if (!helpRequested && (count < range[0] || count > range[1])) throw new CliArgumentError(`unexpected positional argument for ${args.command}`);
  if (args.command === "ui" && typeof args.options.host === "string" && args.options.host !== "127.0.0.1") throw new CliArgumentError("ui only supports --host 127.0.0.1");
  if (helpRequested || (args.command === "help" && args.options["version"] !== true)) print(args, helpText.trimEnd());
  else if (args.options["version"] === true || args.command === "version") printVersion(args);
  else await run(args);
} catch (error) {
  const tagged = error as { _tag?: string; message?: string; conflicts?: readonly string[] };
  const code = (error as { exitCode?: number }).exitCode ?? (tagged._tag === "ValidationError" || tagged._tag === "ConflictError" || tagged._tag === "SyncConflictError" || tagged._tag === "AuthRequiredError" || tagged._tag === "AdapterParseError" || tagged._tag === "LockError" ? 2 : 1);
  const payload = { error: tagged._tag ?? "Error", message: tagged.message ?? String(error), conflicts: tagged.conflicts };
  const jsonRequested = process.argv.slice(2).some((arg) => arg === "--json" || arg === "--json=true");
  if (jsonRequested) process.stderr.write(`${canonicalJsonString(payload)}`);
  else process.stderr.write(`trousse: ${payload.message}\n`);
  process.exitCode = code;
}
