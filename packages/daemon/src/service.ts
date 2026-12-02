import { promises as fs } from "node:fs";
import path from "node:path";
import { atomicWriteFile } from "@trousse/core";
import { ValidationError } from "@trousse/core";

export type ServicePlatform = "darwin" | "linux" | "win32";
export interface ServiceManifest { readonly platform: ServicePlatform; readonly path: string; readonly contents: string; readonly installCommands: readonly (readonly string[])[]; readonly uninstallCommands: readonly (readonly string[])[] }
export interface ServiceOptions { readonly platform?: ServicePlatform; readonly homeDir?: string; readonly command?: readonly string[] }
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
const systemdArg = (s: string, escapeDollar = true): string => {
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new ValidationError({ message: "Systemd service arguments cannot contain control characters" });
  if (s.length === 0) return '""';
  if (!/[\s'"\\;%$]/.test(s) && !s.startsWith("'")) return s;
  return `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", () => escapeDollar ? "$$" : "$")}"`;
};
const windowsArg = (s: string): string => { if (s && !/[\s"]/.test(s)) return s; let out = '"', slashes = 0; for (const c of s) { if (c === "\\") slashes++; else if (c === '"') { out += "\\".repeat(slashes * 2 + 1) + '"'; slashes = 0; } else { out += "\\".repeat(slashes) + c; slashes = 0; } } return out + "\\".repeat(slashes * 2) + '"'; };
const windowsArgs = (args: readonly string[]) => args.map(windowsArg).join(" ");
export const generateServiceManifest = (options: ServiceOptions = {}): ServiceManifest => {
  const platform = options.platform ?? (process.platform as ServicePlatform); const home = options.homeDir ?? process.env.HOME ?? process.env.USERPROFILE ?? "."; if (!options.command?.length || !options.command[0]) throw new Error("An explicit service command is required"); const [exe, ...args] = options.command;
  if (platform === "darwin") {
    const target = path.join(home, "Library/LaunchAgents/dev.trousse.daemon.plist"); const arr = [exe, ...args].map((x) => `<string>${xml(x)}</string>`).join("");
    return { platform, path: target, contents: `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>dev.trousse.daemon</string><key>ProgramArguments</key><array>${arr}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>\n`, installCommands: [["launchctl", "load", target]], uninstallCommands: [["launchctl", "unload", target]] };
  }
  if (platform === "linux") {
    const target = path.join(home, ".config/systemd/user/trousse-daemon.service"); const command = [systemdArg(exe!, false), ...args.map((arg) => systemdArg(arg))].join(" ");
    return { platform, path: target, contents: `[Unit]\nDescription=Trousse user daemon\nAfter=default.target\n\n[Service]\nExecStart=${command}\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`, installCommands: [["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "--now", "trousse-daemon.service"]], uninstallCommands: [["systemctl", "--user", "disable", "--now", "trousse-daemon.service"], ["systemctl", "--user", "daemon-reload"]] };
  }
  const target = path.join(home, "AppData/Roaming/Trousse/TrousseDaemon.xml"); const argsXml = xml(windowsArgs(args));
  return { platform: "win32", path: target, contents: `<?xml version="1.0" encoding="UTF-8"?><Task xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task" version="1.2"><RegistrationInfo><URI>\\TrousseDaemon</URI></RegistrationInfo><Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers><Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Actions Context="Author"><Exec><Command>${xml(exe)}</Command><Arguments>${argsXml}</Arguments></Exec></Actions></Task>`, installCommands: [["schtasks", "/Create", "/TN", "TrousseDaemon", "/XML", target, "/F"]], uninstallCommands: [["schtasks", "/Delete", "/TN", "TrousseDaemon", "/F"]] };
};
export type ServiceCommandRunner = (command: string, args: readonly string[]) => Promise<{ readonly code: number }>;
export interface ServiceManagerOptions extends ServiceOptions { readonly fsRoot?: string; readonly commandRunner?: ServiceCommandRunner }
const defaultRunner: ServiceCommandRunner = async (command, args) => { const proc = Bun.spawn([command, ...args], { stdout: "ignore", stderr: "ignore" }); return { code: await proc.exited }; };
export const installUserService = async (options: ServiceManagerOptions = {}): Promise<ServiceManifest> => {
  const manifest = generateServiceManifest(options); const target = options.fsRoot ? path.join(options.fsRoot, path.relative(options.homeDir ?? process.env.HOME ?? ".", manifest.path)) : manifest.path;
  await atomicWriteFile(target, manifest.contents, 0o600);
  const runner = options.commandRunner ?? defaultRunner;
  const installCommands = manifest.installCommands.map((entry) => entry.map((part) => part === manifest.path ? target : part));
  for (const [command, ...args] of installCommands) { const r = await runner(command!, args); if (r.code !== 0) throw new Error(`Service installation command failed: ${command}`); }
  return { ...manifest, path: target, installCommands };
};
export const uninstallUserService = async (options: ServiceManagerOptions = {}): Promise<void> => {
  const manifest = generateServiceManifest(options); const runner = options.commandRunner ?? defaultRunner;
  const target = options.fsRoot ? path.join(options.fsRoot, path.relative(options.homeDir ?? process.env.HOME ?? ".", manifest.path)) : manifest.path;
  const uninstallCommands = manifest.uninstallCommands.map((entry) => entry.map((part) => part === manifest.path ? target : part));
  for (const [command, ...args] of uninstallCommands) { const r = await runner(command!, args); if (r.code !== 0) throw new Error(`Service removal command failed: ${command}`); }
  await fs.rm(target, { force: true });
};
