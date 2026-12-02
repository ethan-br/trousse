import { promises as fs } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { Context, Effect, Layer } from "effect";
import { generateVaultKey, parseVaultKey } from "./vault";
import { withFileLock } from "./file-lock";
import { StorageError } from "@trousse/core";

export interface CommandResult { readonly code: number; readonly stdout: string; readonly stderr: string }
export type CommandRunner = (command: string, args: readonly string[], input?: string) => Promise<CommandResult>;
const run: CommandRunner = (command, args, input) => new Promise((resolve, reject) => {
  const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }); let stdout = ""; let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (v: string) => { stdout += v; }); child.stderr.setEncoding("utf8").on("data", (v: string) => { stderr += v; });
  child.on("error", reject); child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr })); if (input !== undefined) child.stdin.end(input); else child.stdin.end();
});
export interface KeychainApi { readonly configDir?: string; readonly getVaultKey: () => Promise<string | undefined>; readonly setVaultKey: (key: string) => Promise<void>; readonly deleteVaultKey: () => Promise<void>; readonly backendName: () => string }
export class Keychain extends Context.Tag("@trousse/proxy/Keychain")<Keychain, KeychainApi>() {}
export const MemoryKeychainLayer = (seed?: string) => {
  let value = seed;
  const api: KeychainApi = { getVaultKey: async () => value, setVaultKey: async (v) => { value = v; }, deleteVaultKey: async () => { value = undefined; }, backendName: () => "memory" };
  return Layer.succeed(Keychain, api);
};
export interface KeychainOptions { readonly configDir: string; readonly platform?: NodeJS.Platform; readonly env?: NodeJS.ProcessEnv; readonly commandRunner?: CommandRunner }
const keychainLocks = new Map<string, Promise<void>>();
const keychainMutex = async <T>(key: string, fn: () => Promise<T>): Promise<T> => { const prev = keychainLocks.get(key) ?? Promise.resolve(); let done!: () => void; const next = new Promise<void>((r) => { done = r; }); keychainLocks.set(key, prev.then(() => next)); await prev; try { return await fn(); } finally { done(); } };
const unavailable = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === "ENOENT";
const SECRET_SERVICE_UNAVAILABLE = "Secret Service is unavailable";
const secretServiceDeniedText = (text: string): boolean => /accessdenied|authfailed|invalidargs|notauthorized|unauthorized|permissiondenied|permission denied/i.test(text);
const secretServiceUnavailableText = (text: string): boolean => !secretServiceDeniedText(text) && /could not connect|cannot autolaunch|no such interface|serviceunknown|nosession|spawn\.childexited|the session does not exist|not provided by any \.service files|no such secret collection|collection does not exist|locked collection|cannot unlock|failed to activate|no server|secret service is unavailable|secret service is not available/i.test(text);
const isSecretServiceUnavailable = (error: unknown): boolean => error instanceof StorageError && error.message === SECRET_SERVICE_UNAVAILABLE;
export const makeLiveKeychain = (options: KeychainOptions): KeychainApi => {
  const os = options.platform ?? process.platform; const env = options.env ?? process.env; const command = options.commandRunner ?? run; const file = path.join(options.configDir, "vault.key"); const dpapi = path.join(options.configDir, "vault.dpapi"); const backend = path.join(options.configDir, "vault.key.backend"); const account = `trousse-vault-${createHash("sha256").update(path.resolve(options.configDir)).digest("hex").slice(0, 16)}`;
  const selected = async () => { try { return (await fs.readFile(backend, "utf8")).trim(); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } };
  const choose = async (name: string) => { await fs.mkdir(options.configDir, { recursive: true, mode: 0o700 }); try { await fs.writeFile(backend, `${name}\n`, { flag: "wx", mode: 0o600 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; if (await selected() !== name) throw new StorageError({ message: "Vault key backend already selected", path: backend }); } };
  const envKey = () => { const v = env.TROUSSE_VAULT_KEY; return v ? (parseVaultKey(v), v) : undefined; };
  const fileRead = async (): Promise<string | undefined> => {
    let handle; try { handle = await fs.open(file, "r"); const st = await handle.stat(); if (process.platform !== "win32" && os !== "win32" && (st.mode & 0o077) !== 0) throw new StorageError({ message: "Vault key file permissions are unsafe", path: file }); const v = (await handle.readFile("utf8")).trim(); parseVaultKey(v); return v; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } finally { await handle?.close(); }
  };
  const fileWrite = async (key: string) => { await fs.mkdir(options.configDir, { recursive: true, mode: 0o700 }); let h; try { h = await fs.open(file, "wx", 0o600); await h.writeFile(`${key}\n`); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; const existing = await fileRead(); if (existing !== key) throw new StorageError({ message: "Vault key already provisioned", path: file }); } finally { await h?.close(); } };
  const fallbackRead = async () => await fileRead();
  const macRead = async () => { const r = await command("security", ["-i"], `find-generic-password -s trousse-vault -a ${account} -w\n`); if (r.code === 0 && r.stdout.trim()) { const v = r.stdout.trim(); parseVaultKey(v); return v; } if (/could not be found|item not found/i.test(r.stderr)) return undefined; if (r.code !== 0) throw new StorageError({ message: "macOS Keychain lookup failed", path: file }); return undefined; };
  const linuxRead = async () => {
    let r: CommandResult;
    try { r = await command("secret-tool", ["lookup", "service", "trousse", "account", account]); }
    catch (e) { if (!unavailable(e)) throw e; throw new StorageError({ message: SECRET_SERVICE_UNAVAILABLE, path: file, cause: e }); }
    if (r.code === 0 && r.stdout.trim()) { const v = r.stdout.trim(); parseVaultKey(v); return v; }
    const text = `${r.stderr}\n${r.stdout}`;
    if (r.code !== 0 && secretServiceDeniedText(text)) throw new StorageError({ message: "Secret Service lookup failed", path: file });
    if (r.code === 1 && r.stdout.trim() === "" && (!r.stderr.trim() || /not found/i.test(r.stderr))) return undefined;
    if (r.code !== 0 && secretServiceUnavailableText(text)) throw new StorageError({ message: SECRET_SERVICE_UNAVAILABLE, path: file });
    if (r.code !== 0) throw new StorageError({ message: "Secret Service lookup failed", path: file });
    return undefined;
  };
  return {
    configDir: options.configDir,
    backendName: () => env.TROUSSE_VAULT_KEY ? "environment" : os === "linux" ? "Linux Secret Service or 0600 keyfile" : os === "win32" ? "Windows DPAPI" : "macOS Keychain",
    getVaultKey: async () => { const fromEnv = envKey(); if (fromEnv) return fromEnv; const choice = await selected(); if (choice === "file") return fallbackRead(); if (choice && choice !== "native") throw new StorageError({ message: "Unknown vault key backend", path: backend }); if (!choice) { const existing = await fileRead(); if (existing) { await choose("file"); return existing; } } let value: string | undefined; try { if (os === "darwin") value = await macRead(); else if (os === "linux") value = await linuxRead(); else if (os === "win32") { try { await fs.access(dpapi); const r = await command("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "Add-Type -AssemblyName System.Security; $p=[Console]::In.ReadLine();$b=[IO.File]::ReadAllText($p);[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($b),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))"], `${dpapi}\n`); if (r.code === 0 && r.stdout.trim()) { parseVaultKey(r.stdout.trim()); value = r.stdout.trim(); } else if (r.code !== 0) throw new StorageError({ message: "DPAPI key lookup failed", path: dpapi }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; } } else value = await fallbackRead(); } catch (error) { if (os === "linux" && isSecretServiceUnavailable(error)) { if (choice === "native") throw error; const existing = await fallbackRead(); if (existing) await choose("file"); return existing; } if (choice || !unavailable(error)) throw error; value = await fallbackRead(); } if (choice === "native" && !value) throw new StorageError({ message: "Selected native vault key is missing", path: backend }); if (!choice && value) await choose("native"); return value; },
    setVaultKey: async (key) => keychainMutex(file, async () => {
      parseVaultKey(key); await fs.mkdir(options.configDir, { recursive: true, mode: 0o700 });
      const choice = await selected(); if (choice === "file") { await fileWrite(key); return; } if (!choice) { try { await fs.access(file); await choose("file"); await fileWrite(key); return; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; } }
      if (os === "darwin") { try { const r = await command("security", ["-i"], `add-generic-password -U -s trousse-vault -a ${account} -w ${key}\n`); if (r.code === 0) { await choose("native"); return; } throw new StorageError({ message: "Could not store vault key in macOS Keychain", path: file }); } catch (e) { if (unavailable(e) && choice !== "native") { await choose("file"); await fileWrite(key); return; } throw e; } }
      if (os === "linux") { try { const r = await command("secret-tool", ["store", "--label=Trousse vault", "service", "trousse", "account", account], key); if (r.code === 0) { await choose("native"); return; } if (choice !== "native" && secretServiceUnavailableText(`${r.stderr}\n${r.stdout}`)) { await choose("file"); await fileWrite(key); return; } throw new StorageError({ message: "Secret Service store failed", path: file }); } catch (e) { if (choice === "native") throw unavailable(e) ? new StorageError({ message: SECRET_SERVICE_UNAVAILABLE, path: file, cause: e }) : e; if (!(unavailable(e) || isSecretServiceUnavailable(e))) throw e; } await choose("file"); await fileWrite(key); return; }
      if (os === "win32") { await fs.mkdir(options.configDir, { recursive: true, mode: 0o700 }); const script = "Add-Type -AssemblyName System.Security; $p=[Console]::In.ReadLine();$k=[Console]::In.ReadToEnd().Trim();$b=[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String($k),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser));[IO.File]::WriteAllText($p,$b)"; const r = await command("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], `${dpapi}\n${Buffer.from(key).toString("base64")}\n`); if (r.code !== 0) throw new StorageError({ message: "Could not protect vault key", path: dpapi }); await choose("native"); return; }
      await choose("file"); await fileWrite(key);
    }),
    deleteVaultKey: async () => { if (os === "darwin") await command("security", ["-i"], `delete-generic-password -s trousse-vault -a ${account}\n`); else if (os === "linux") { try { await command("secret-tool", ["clear", "service", "trousse", "account", account]); } catch { /* absent */ } } await fs.rm(file, { force: true }); await fs.rm(dpapi, { force: true }); await fs.rm(backend,{force:true}); },
  };
};
export const LiveKeychain = (options: KeychainOptions) => Layer.succeed(Keychain, makeLiveKeychain(options));
const provisionLocks = new WeakMap<KeychainApi, Promise<void>>();
export const ensureVaultKey = async (keychain: KeychainApi): Promise<string> => {
  const previous = provisionLocks.get(keychain) ?? Promise.resolve(); let release!: () => void; const gate = new Promise<void>((r) => { release = r; }); const queued = previous.then(() => gate); provisionLocks.set(keychain, queued); await previous;
  try { const provision = async () => { let key = await keychain.getVaultKey(); if (!key) { key = generateVaultKey(); await keychain.setVaultKey(key); key = await keychain.getVaultKey() ?? key; } return key; }; return keychain.configDir ? await withKeyLock(keychain.configDir, provision) : await provision(); }
  finally { release(); if (provisionLocks.get(keychain) === queued) provisionLocks.delete(keychain); }
};
const ensureLocks = new Map<string, Promise<void>>();
const withKeyLock = async <T>(configDir: string, fn: () => Promise<T>): Promise<T> => {
  const key = path.resolve(configDir); const previous = ensureLocks.get(key) ?? Promise.resolve(); let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; }); const queued = previous.then(() => gate); ensureLocks.set(key, queued); await previous;
  try {
    return await withFileLock(path.join(key, "vault.key.lock"), fn, { maxAttempts: 240, retryDelayMs: 25 });
  } finally { release(); if (ensureLocks.get(key) === queued) ensureLocks.delete(key); }
};
export const getVaultKeyEffect = Effect.gen(function* () { const keychain = yield* Keychain; return yield* Effect.promise(() => ensureVaultKey(keychain)); });
