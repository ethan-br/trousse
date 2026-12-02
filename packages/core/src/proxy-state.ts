import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { StorageError } from "./errors";
import { atomicWriteFile, containRoot } from "./storage";

/** Local MCP proxy listens here unless `stateDir/proxy.json` records another port. */
export const DEFAULT_PROXY_PORT = 3142;
export const PROXY_STATE_FILENAME = "proxy.json";
export const PROXY_TOKEN_HEADER = "x-trousse-proxy-token";

export interface ProxyEndpoint {
  readonly port: number;
  readonly proxyToken: string;
}

const proxyStatePath = (stateDir: string): string => path.join(stateDir, PROXY_STATE_FILENAME);

const validPort = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;

const validToken = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 512 && value.trim() === value && !/[\u0000-\u001f\u007f\s]/.test(value);

const parseProxyEndpoint = (text: string): ProxyEndpoint | undefined => {
  try {
    const value = JSON.parse(text) as { port?: unknown; proxyToken?: unknown };
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    if (!validPort(value.port) || !validToken(value.proxyToken)) return undefined;
    return { port: value.port, proxyToken: value.proxyToken };
  } catch {
    return undefined;
  }
};

/**
 * Restricts a newly created state directory to the current user on Windows.
 * POSIX modes are applied by the caller; `chmod` does not express ACLs there.
 */
export const protectStateDirectory = async (dirPath: string): Promise<void> => {
  if (process.platform !== "win32") return;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$p = [Console]::In.ReadLine()",
    "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$acl = [IO.Directory]::GetAccessControl($p, [Security.AccessControl.AccessControlSections]::Access)",
    "$acl.SetAccessRuleProtection($true, $false)",
    "foreach ($existing in @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))) { [void]$acl.RemoveAccessRuleSpecific($existing) }",
    "$inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit",
    "$prop = [Security.AccessControl.PropagationFlags]::None",
    "$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::FullControl, $inherit, $prop, [Security.AccessControl.AccessControlType]::Allow)",
    "$acl.SetAccessRule($rule)",
    "[IO.Directory]::SetAccessControl($p, $acl)",
  ].join("; ");
  await new Promise<void>((resolve, reject) => {
    const proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    proc.stderr?.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    proc.once("error", (error) => finish(error));
    proc.stdin?.end(`${dirPath}\n`);
    proc.once("close", (code) => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (code !== 0) finish(new StorageError({ message: `Could not protect daemon state ACL${text.trim() ? `: ${text.trim()}` : ""}`, path: dirPath }));
      else finish();
    });
  });
};

const prepareStateDir = async (stateDir: string): Promise<void> => {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") await protectStateDirectory(stateDir);
  else await fs.chmod(stateDir, 0o700).catch(() => undefined);
  const filePath = proxyStatePath(stateDir);
  await (await containRoot(stateDir)).assertContained(filePath);
};

/** Reads a valid endpoint. Missing or unusable files return undefined and do not create state. */
export const readProxyEndpoint = async (stateDir: string): Promise<ProxyEndpoint | undefined> => {
  const filePath = proxyStatePath(stateDir);
  try {
    await (await containRoot(stateDir)).assertContained(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return parseProxyEndpoint(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

/** Atomically replaces `proxy.json`. Callers pass a positive port and the token the daemon will accept. */
export const writeProxyEndpoint = async (stateDir: string, endpoint: ProxyEndpoint): Promise<void> => {
  if (!validPort(endpoint.port) || !validToken(endpoint.proxyToken)) {
    throw new StorageError({ message: "proxy endpoint is invalid", path: proxyStatePath(stateDir) });
  }
  await prepareStateDir(stateDir);
  const filePath = proxyStatePath(stateDir);
  await atomicWriteFile(filePath, `${JSON.stringify({ port: endpoint.port, proxyToken: endpoint.proxyToken })}\n`, 0o600);
};

/**
 * Creates `proxy.json` only when it is absent. A lost race returns false so the
 * caller can keep the endpoint that won, which keeps plan and apply on one token.
 */
export const tryCreateProxyEndpoint = async (stateDir: string, endpoint: ProxyEndpoint): Promise<boolean> => {
  if (!validPort(endpoint.port) || !validToken(endpoint.proxyToken)) return false;
  await prepareStateDir(stateDir);
  const filePath = proxyStatePath(stateDir);
  const temporaryPath = path.join(stateDir, `.proxy.json.${randomUUID()}.tmp`);
  try {
    const handle = await fs.open(temporaryPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    try {
      await handle.writeFile(`${JSON.stringify({ port: endpoint.port, proxyToken: endpoint.proxyToken })}\n`);
      await handle.sync();
      if (process.platform !== "win32") await handle.chmod(0o600);
    } finally {
      await handle.close();
    }
    try {
      await fs.link(temporaryPath, filePath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
  }
};

/**
 * Returns the stable proxy endpoint, creating port 3142 and a 32-byte token when
 * the file is missing. An existing valid file is returned unchanged so a later
 * apply recomputes the same plan digest.
 */
export const ensureProxyEndpoint = async (
  stateDir: string,
  overrides: { readonly port?: number; readonly proxyToken?: string } = {},
): Promise<ProxyEndpoint> => {
  await prepareStateDir(stateDir);
  const existing = await readProxyEndpoint(stateDir);
  const port = validPort(overrides.port) ? overrides.port : existing?.port ?? DEFAULT_PROXY_PORT;
  const proxyToken = validToken(overrides.proxyToken) ? overrides.proxyToken : existing?.proxyToken ?? randomBytes(32).toString("base64url");
  const next: ProxyEndpoint = { port, proxyToken };
  if (existing && existing.port === next.port && existing.proxyToken === next.proxyToken) return existing;
  const createOnly = existing === undefined && overrides.port === undefined && overrides.proxyToken === undefined;
  if (createOnly) {
    if (await tryCreateProxyEndpoint(stateDir, next)) return next;
    const winner = await readProxyEndpoint(stateDir);
    if (winner) return winner;
  }
  await writeProxyEndpoint(stateDir, next);
  return next;
};

export const proxyMcpUrl = (port: number, id: string): string =>
  `http://127.0.0.1:${port}/mcp/${encodeURIComponent(id)}`;

/** True when `daemon.json` names a live process that still answers the loopback identity check. */
export const isLocalDaemonRunning = async (stateDir: string): Promise<boolean> => {
  const filePath = path.join(stateDir, "daemon.json");
  try {
    await (await containRoot(stateDir)).assertContained(filePath);
  } catch {
    return false;
  }
  let text: string;
  try { text = await fs.readFile(filePath, "utf8"); }
  catch { return false; }
  let state: { pid?: unknown; port?: unknown; proxyToken?: unknown };
  try { state = JSON.parse(text) as { pid?: unknown; port?: unknown; proxyToken?: unknown }; }
  catch { return false; }
  if (typeof state.pid !== "number" || !Number.isInteger(state.pid) || state.pid <= 0) return false;
  if (typeof state.port !== "number" || !Number.isInteger(state.port) || state.port <= 0 || state.port > 65535) return false;
  if (!validToken(state.proxyToken)) return false;
  try { process.kill(state.pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  try {
    const response = await fetch(`http://127.0.0.1:${state.port}/__trousse/identity`, {
      headers: { authorization: `Bearer ${state.proxyToken}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return false;
    const body = await response.json() as { pid?: unknown };
    return body.pid === state.pid;
  } catch {
    return false;
  }
};
