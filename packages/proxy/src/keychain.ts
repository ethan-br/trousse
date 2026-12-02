import { promises as fs } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Context, Effect, Layer } from "effect";
import { generateVaultKey, parseVaultKey } from "./vault";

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
export const makeLiveKeychain = (options: KeychainOptions): KeychainApi => {
  const os = options.platform ?? process.platform; const env = options.env ?? process.env; const command = options.commandRunner ?? run; const file = path.join(options.configDir, "vault.key"); const dpapi = path.join(options.configDir, "vault.dpapi");
  const osName = os === "darwin" ? "macOS Keychain" : os === "win32" ? "Windows DPAPI" : "Linux Secret Service";
  const envKey = () => { const v = env.TROUSSE_VAULT_KEY; return v ? (parseVaultKey(v), v) : undefined; };
  const fileRead = async (): Promise<string | undefined> => {
    try { const st = await fs.stat(file); if (os !== "win32" && (st.mode & 0o777) !== 0o600) throw new Error("Vault key file permissions are unsafe"); const v = (await fs.readFile(file, "utf8")).trim(); parseVaultKey(v); return v; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
  };
  return {
    backendName: () => env.TROUSSE_VAULT_KEY ? "environment" : os === "linux" ? "Linux Secret Service or 0600 keyfile" : osName,
    getVaultKey: async () => {
      const fromEnv = envKey(); if (fromEnv) return fromEnv;
      if (os === "darwin") { const r = await command("security", ["find-generic-password", "-s", "trousse-vault", "-a", "default", "-w"]); if (r.code === 0 && r.stdout.trim()) { parseVaultKey(r.stdout.trim()); return r.stdout.trim(); } return undefined; }
      if (os === "linux") { try { const r = await command("secret-tool", ["lookup", "service", "trousse", "account", "vault"]); if (r.code === 0 && r.stdout.trim()) { parseVaultKey(r.stdout.trim()); return r.stdout.trim(); } } catch { /* headless fallback */ } return fileRead(); }
      if (os === "win32") { try { const data = await fs.readFile(dpapi, "utf8"); const r = await command("powershell", ["-NoProfile", "-NonInteractive", "-Command", `[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String('${data}'),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))`]); if (r.code === 0) { const k = r.stdout.trim(); parseVaultKey(k); return k; } } catch { return undefined; } }
      return fileRead();
    },
    setVaultKey: async (key) => {
      parseVaultKey(key); await fs.mkdir(options.configDir, { recursive: true, mode: 0o700 });
      if (os === "darwin") { const r = await command("security", ["add-generic-password", "-U", "-s", "trousse-vault", "-a", "default", "-w", key]); if (r.code !== 0) throw new Error("Could not store vault key in macOS Keychain"); return; }
      if (os === "linux") { try { const r = await command("secret-tool", ["store", "--label=Trousse vault", "service", "trousse", "account", "vault"], key); if (r.code === 0) return; } catch { /* headless fallback */ } const { atomicWriteFile } = await import("@trousse/core"); await atomicWriteFile(file, `${key}\n`, 0o600); return; }
      if (os === "win32") { const r = await command("powershell", ["-NoProfile", "-NonInteractive", "-Command", `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String('${Buffer.from(key).toString("base64")}'),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))`]); if (r.code !== 0) throw new Error("Could not protect vault key"); await fs.writeFile(dpapi, r.stdout.trim(), { mode: 0o600 }); return; }
      const { atomicWriteFile } = await import("@trousse/core"); await atomicWriteFile(file, `${key}\n`, 0o600);
    },
    deleteVaultKey: async () => {
      if (os === "darwin") await command("security", ["delete-generic-password", "-s", "trousse-vault", "-a", "default"]);
      else if (os === "linux") { try { await command("secret-tool", ["clear", "service", "trousse", "account", "vault"]); } catch { /* absent */ } }
      await fs.rm(file, { force: true }); await fs.rm(dpapi, { force: true });
    },
  };
};
export const LiveKeychain = (options: KeychainOptions) => Layer.succeed(Keychain, makeLiveKeychain(options));
export const ensureVaultKey = async (keychain: KeychainApi): Promise<string> => { let key = await keychain.getVaultKey(); if (!key) { key = generateVaultKey(); await keychain.setVaultKey(key); } return key; };
export const getVaultKeyEffect = Effect.gen(function* () { const keychain = yield* Keychain; return yield* Effect.promise(() => ensureVaultKey(keychain)); });
