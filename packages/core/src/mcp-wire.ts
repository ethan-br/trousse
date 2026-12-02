import path from "node:path";
import type { HarnessAdapter } from "./adapters/types";
import { ValidationError } from "./errors";
import { PROXY_TOKEN_HEADER, proxyMcpUrl, type ProxyEndpoint } from "./proxy-state";
import { ADAPTER_IDS, ID_PATTERN, type McpConfig } from "./schema";

export const DAEMON_PROXY_WARNING = "Start the local Trousse daemon (`trousse daemon start` or `trousse daemon install`) for proxied MCPs.";
export const DAEMON_ENDPOINT_MISMATCH = "The local Trousse daemon is running with a different proxy port or token than proxy.json. Restart the daemon so proxied MCPs use the installed endpoint.";
export const sseProxyMessage = (id: string): string => `Trousse cannot proxy legacy SSE for ${id}; use streamable HTTP or native auth.`;

export interface McpWireContext {
  readonly storeRoot: string;
  readonly stateDir: string;
  readonly machineId: string;
  readonly trousseExecutable?: string;
}

type AdapterCapabilities = Pick<HarnessAdapter, "id" | "capabilities">;

/** CLI defaults. Flags that match these are omitted so harness configs stay portable. */
export const defaultTroussePaths = (env: NodeJS.ProcessEnv = process.env): { readonly storeRoot: string; readonly stateDir: string } => {
  const home = env["HOME"] ?? env["USERPROFILE"] ?? process.cwd();
  return {
    storeRoot: path.resolve(home, ".trousse", "store"),
    stateDir: path.resolve(home, ".trousse", "state"),
  };
};

const hasHeaderRefs = (config: McpConfig): boolean =>
  config.header_refs !== undefined && Object.keys(config.header_refs).length > 0;

/**
 * Stdio MCPs with vault `env_refs` run through `trousse exec`, which injects
 * those references from the vault. Adapters that can interpolate a shell
 * environment still do not see vault values, so every non-empty `env_refs`
 * list is wrapped.
 */
export const shouldExecMcp = (config: McpConfig): boolean =>
  config.url === undefined
  && typeof config.command === "string"
  && config.command.trim() !== ""
  && (config.env_refs?.length ?? 0) > 0;

/**
 * Remote MCPs that need the local daemon: explicit proxy OAuth, header
 * references, vault bearer tokens, and `oauth.mode: "auto"` when the harness
 * cannot perform OAuth. `auth: "oauth"` without an `oauth` object stays on the
 * harness because both `trousse auth` and the proxy require `config.oauth`.
 */
export const shouldProxyMcp = (config: McpConfig, adapter: AdapterCapabilities): boolean => {
  if (typeof config.url !== "string" || config.url.length === 0) return false;
  if (config.oauth?.mode === "proxy") return true;
  if (hasHeaderRefs(config)) return true;
  if (config.bearer_env) return true;
  return config.oauth?.mode === "auto" && !adapter.capabilities.supportsRemoteOAuth;
};

export const TROUSSE_MANAGED_FLAG = "--trousse-managed";

export const trousseExecArgs = (id: string, ctx: McpWireContext, adapterId?: string): string[] => {
  const args = ["exec", id, TROUSSE_MANAGED_FLAG];
  if (adapterId) args.push("--adapter", adapterId);
  const defaults = defaultTroussePaths();
  if (path.resolve(ctx.storeRoot) !== defaults.storeRoot) args.push("--store", ctx.storeRoot);
  if (path.resolve(ctx.stateDir) !== defaults.stateDir) args.push("--state-dir", ctx.stateDir);
  if (ctx.machineId !== "default") args.push("--machine", ctx.machineId);
  return args;
};

/**
 * Rewrites the command without copying `cwd` or `env`. `trousse exec` applies
 * those from the store spec once; putting them on the wrapper would resolve a
 * relative directory twice.
 */
export const execWrappedMcpConfig = (id: string, config: McpConfig, ctx: McpWireContext, adapterId?: string): McpConfig => {
  const { cwd: _cwd, env: _env, ...rest } = config;
  return { ...rest, command: ctx.trousseExecutable ?? "trousse", args: trousseExecArgs(id, ctx, adapterId) };
};

/** Points the harness at the loopback proxy and drops upstream credential material. */
export const proxiedMcpConfig = (id: string, config: McpConfig, endpoint: ProxyEndpoint, adapterId?: string): McpConfig => ({
  enabled: config.enabled,
  targets: config.targets,
  transport: "streamable-http",
  url: proxyMcpUrl(endpoint.port, id, adapterId),
  headers: { [PROXY_TOKEN_HEADER]: endpoint.proxyToken },
});

const TROUSSE_BINARY = /^trousse(?:\.exe)?$/i;

const trousseCommandName = (command: string): boolean => TROUSSE_BINARY.test(path.basename(command));

const loopbackProxyUrl = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname.toLowerCase())) return false;
    return /^\/mcp\/[^/]+(?:\/[^/]+)?$/.test(url.pathname);
  } catch {
    return false;
  }
};

const headerCarriesProxyToken = (value: unknown): boolean =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, PROXY_TOKEN_HEADER);

const sameExecutable = (command: string, executable?: string): boolean => {
  if (!executable) return false;
  return command === executable || path.resolve(command) === path.resolve(executable);
};

const parseGeneratedExecArgs = (args: readonly unknown[]): { readonly valid: boolean; readonly marked: boolean } => {
  if (args[0] !== "exec" || typeof args[1] !== "string" || !ID_PATTERN.test(args[1])) return { valid: false, marked: false };
  const valueFlags = new Set(["--adapter", "--store", "--state-dir", "--machine"]);
  let marked = false;
  let index = 2;
  while (index < args.length) {
    const flag = args[index];
    if (flag === TROUSSE_MANAGED_FLAG) {
      marked = true;
      index += 1;
      continue;
    }
    const value = args[index + 1];
    if (typeof flag !== "string" || !valueFlags.has(flag) || typeof value !== "string" || value.startsWith("--")) {
      return { valid: false, marked: false };
    }
    if (flag === "--adapter" && !(ADAPTER_IDS as readonly string[]).includes(value)) {
      return { valid: false, marked: false };
    }
    index += 2;
  }
  return { valid: true, marked };
};

/** Native entries Trousse wrote. Adopt must not copy them into the synced store. */
export const isTrousseManagedNative = (value: Readonly<Record<string, unknown>>, executable?: string): boolean => {
  const urls = [value["url"], value["httpUrl"], value["serverUrl"]];
  const headers = value["headers"] ?? value["http_headers"];
  if (urls.some(loopbackProxyUrl) && headerCarriesProxyToken(headers)) return true;
  const command = value["command"];
  const declaredArgs = value["args"];
  const wrapped = typeof command === "string" && Array.isArray(declaredArgs)
    ? { command, args: declaredArgs }
    : Array.isArray(command) && command.length >= 3 && command.every((part) => typeof part === "string")
      ? { command: command[0] as string, args: command.slice(1) }
      : undefined;
  if (!wrapped) return false;
  const parsed = parseGeneratedExecArgs(wrapped.args);
  if (!parsed.valid) return false;
  return parsed.marked || trousseCommandName(wrapped.command) || sameExecutable(wrapped.command, executable);
};

export const wiredMcpConfig = async (
  id: string,
  config: McpConfig,
  adapter: AdapterCapabilities,
  ctx: McpWireContext,
  loadProxy: () => Promise<ProxyEndpoint>,
): Promise<McpConfig> => {
  if (shouldProxyMcp(config, adapter)) {
    if (config.transport === "sse") throw new ValidationError({ message: sseProxyMessage(id) });
    return proxiedMcpConfig(id, config, await loadProxy(), adapter.id);
  }
  if (shouldExecMcp(config)) return execWrappedMcpConfig(id, config, ctx, adapter.id);
  return config;
};

/** Shell variables the harness must supply itself. Vault and proxy refs are omitted. */
export const unmanagedEnvRefs = (config: McpConfig, adapter: AdapterCapabilities): readonly string[] => {
  if (shouldProxyMcp(config, adapter)) return [];
  const refs: string[] = [];
  if (!shouldExecMcp(config)) refs.push(...(config.env_refs ?? []));
  refs.push(...Object.values(config.header_refs ?? {}));
  if (config.bearer_env) refs.push(config.bearer_env);
  if (config.oauth?.client_secret_env) refs.push(config.oauth.client_secret_env);
  return refs;
};
