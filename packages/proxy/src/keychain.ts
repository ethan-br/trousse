import { promises as fs } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Context, Effect, Layer } from "effect";
import { generateVaultKey, parseVaultKey } from "./vault";
import { StorageError } from "@trousse/core";

export interface CommandResult { readonly code: number; readonly stdout: string; readonly stderr: string }
export type CommandRunner = (command: string, args: readonly string[], input?: string) => Promise<CommandResult>;
const run: CommandRunner = (command, args, input) => new Promise((resolve, reject) => {
  const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }); let stdout = ""; let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (v: string) => { stdout += v; }); child.stderr.setEncoding("utf8").on("data", (v: string) => { stderr += v; });
  child.on("error", reject); child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr })); if (input !== undefined) child.stdin.end(input); else child.stdin.end();
});
export interface KeychainApi { readonly getVaultKey: () => Promise<string | undefined>; readonly setVaultKey: (key: string) => Promise<void>; readonly deleteVaultKey: () => Promise<void>; readonly backendName: () => string }
export class Keychain extends Context.Tag("@trousse/proxy/Keychain")<Keychain, KeychainApi>() {}
export const MemoryKeychainLayer = (seed?: string) => {
  let value = seed;
  const api: KeychainApi = { getVaultKey: async () => value, setVaultKey: async (v) => { value = v; }, deleteVaultKey: async () => { value = undefined; }, backendName: () => "memory" };
  return Layer.succeed(Keychain, api);
};
export interface KeychainOptions { readonly configDir: string; readonly platform?: NodeJS.Platform; readonly env?: NodeJS.ProcessEnv; readonly commandRunner?: CommandRunner }
const keychainLocks = new Map<string, Promise<void>>();
const keychainMutex = async <T>(key: string, fn: () => Promise<T>): Promise<T> => { const prev = keychainLocks.get(key) ?? Promise.resolve(); let done!: () => void; const next = new Promise<void>((r) => { done = r; }); keychainLocks.set(key, prev.then(() => next)); await prev; try { return await fn(); } finally { done(); } };
const unavailable = (e: unknown): boolean => { const v = e as NodeJS.ErrnoException; return v.code === "ENOENT" || /dbus|secret service|keychain.*unavailable|no keyring/i.test(`${v.message ?? ""} ${String((e as { stderr?: string }).stderr ?? "")}`); };
export const makeLiveKeychain = (options: KeychainOptions): KeychainApi => {
  const os = options.platform ?? process.platform; const env = options.env ?? process.env; const command = options.commandRunner ?? run; const file = path.join(options.configDir, "vault.key"); const dpapi = path.join(options.configDir, "vault.dpapi");
  const envKey = () => { const v = env.TROUSSE_VAULT_KEY; return v ? (parseVaultKey(v), v) : undefined; };
  const fileRead = async (): Promise<string | undefined> => {
    let handle; try { handle = await fs.open(file, "r"); const st = await handle.stat(); if (os !== "win32" && (st.mode & 0o077) !== 0) throw new StorageError({ message: "Vault key file permissions are unsafe", path: file }); const v = (await handle.readFile("utf8")).trim(); parseVaultKey(v); return v; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } finally { await handle?.close(); }
  };
  const fileWrite = async (key: string) => { await fs.mkdir(options.configDir, { recursive: true, mode: 0o700 }); let h; try { h = await fs.open(file, "wx", 0o600); await h.writeFile(`${key}\n`); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; const existing = await fileRead(); if (existing !== key) throw new StorageError({ message: "Vault key already provisioned", path: file }); } finally { await h?.close(); } };
  const fallbackRead = async () => await fileRead();
  const macRead = async () => { try { const r = await command("security", ["-i"], "find-generic-password -s trousse-vault -a default -w\n"); if (r.code === 0 && r.stdout.trim()) { const v = r.stdout.trim(); parseVaultKey(v); return v; } if (/could not be found|item not found/i.test(r.stderr)) return undefined; if (/keychain.*unavailable|securityd|not available/i.test(r.stderr)) return fallbackRead(); throw new StorageError({ message: "macOS Keychain lookup failed", path: file }); } catch (e) { if (unavailable(e)) return fallbackRead(); throw e; } };
  const linuxRead = async () => { try { const r = await command("secret-tool", ["lookup", "service", "trousse", "account", "vault"]); if (r.code === 0 && r.stdout.trim()) { const v = r.stdout.trim(); parseVaultKey(v); return v; } if (r.code !== 0 && /dbus|secret service|unavailable/i.test(r.stderr)) return fallbackRead(); if (r.code !== 0 && r.stderr.trim() && !/not found/i.test(r.stderr)) throw new StorageError({ message: "Secret Service lookup failed", path: file }); return undefined; } catch (e) { if (unavailable(e)) return fallbackRead(); throw e; } };
  return {
    backendName: () => env.TROUSSE_VAULT_KEY ? "environment" : os === "linux" ? "Linux Secret Service or 0600 keyfile" : os === "win32" ? "Windows DPAPI" : "macOS Keychain",
    getVaultKey: async () => { const fromEnv = envKey(); if (fromEnv) return fromEnv; if (os === "darwin") return macRead(); if (os === "linux") return linuxRead(); if (os === "win32") { try { try { await fs.access(dpapi); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; } const r = await command("powershell", ["-NoProfile", "-NonInteractive", "-Command", "$p=[Console]::In.ReadLine();$b=[IO.File]::ReadAllText($p);[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($b),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))"], `${dpapi}\n`); if (r.code === 0 && r.stdout.trim()) { parseVaultKey(r.stdout.trim()); return r.stdout.trim(); } if (r.code !== 0) throw new StorageError({ message: "DPAPI key lookup failed", path: dpapi }); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallbackRead(); throw e; } } return fallbackRead(); },
    setVaultKey: async (key) => keychainMutex(file, async () => {
      parseVaultKey(key); await fs.mkdir(options.configDir, { recursive: true, mode: 0o700 });
      if (os === "darwin") { try { const r = await command("security", ["-i"], `add-generic-password -U -s trousse-vault -a default -w ${key}\n`); if (r.code === 0) return; if (/keychain.*unavailable|securityd|not available/i.test(r.stderr)) { await fileWrite(key); return; } throw new StorageError({ message: "Could not store vault key in macOS Keychain", path: file }); } catch (e) { if (unavailable(e)) { await fileWrite(key); return; } throw e; } }
      if (os === "linux") { try { const r = await command("secret-tool", ["store", "--label=Trousse vault", "service", "trousse", "account", "vault"], key); if (r.code === 0) return; if (!/dbus|secret service|unavailable/i.test(r.stderr)) throw new StorageError({ message: "Secret Service store failed", path: file }); } catch (e) { if (!unavailable(e)) throw e; } await fileWrite(key); return; }
      if (os === "win32") { const script = "$p=[Console]::In.ReadLine();$k=[Console]::In.ReadToEnd().Trim();$b=[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String($k),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser));[IO.File]::WriteAllText($p,$b)"; const r = await command("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], `${dpapi}\n${Buffer.from(key).toString("base64")}\n`); if (r.code !== 0) throw new StorageError({ message: "Could not protect vault key", path: dpapi }); return; }
      await fileWrite(key);
    }),
    deleteVaultKey: async () => { if (os === "darwin") await command("security", ["-i"], "delete-generic-password -s trousse-vault -a default\n"); else if (os === "linux") { try { await command("secret-tool", ["clear", "service", "trousse", "account", "vault"]); } catch { /* absent */ } } await fs.rm(file, { force: true }); await fs.rm(dpapi, { force: true }); },
  };
};
export const LiveKeychain = (options: KeychainOptions) => Layer.succeed(Keychain, makeLiveKeychain(options));
const provisionLocks = new WeakMap<KeychainApi, Promise<void>>();
export const ensureVaultKey = async (keychain: KeychainApi): Promise<string> => {
  const previous = provisionLocks.get(keychain) ?? Promise.resolve(); let release!: () => void; const gate = new Promise<void>((r) => { release = r; }); const queued = previous.then(() => gate); provisionLocks.set(keychain, queued); await previous;
  try { let key = await keychain.getVaultKey(); if (!key) { key = generateVaultKey(); await keychain.setVaultKey(key); key = await keychain.getVaultKey() ?? key; } return key; }
  finally { release(); if (provisionLocks.get(keychain) === queued) provisionLocks.delete(keychain); }
};
export const getVaultKeyEffect = Effect.gen(function* () { const keychain = yield* Keychain; return yield* Effect.promise(() => ensureVaultKey(keychain)); });
