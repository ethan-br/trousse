import path from "node:path";
import type { HarnessAdapter } from "./adapters/types";
import { PROXY_TOKEN_HEADER, proxyMcpUrl, type ProxyEndpoint } from "./proxy-state";
import type { McpConfig } from "./schema";

export const DAEMON_PROXY_WARNING = "Start the local Trousse daemon (`trousse daemon start` or `trousse daemon install`) for proxied MCPs.";

export interface McpWireContext {
  readonly storeRoot: string;
  readonly stateDir: string;
  readonly machineId: string;
  readonly trousseExecutable?: string;
}

type AdapterCapabilities = Pick<HarnessAdapter, "capabilities">;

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
 * references, vault bearer tokens, and OAuth that the harness cannot perform.
 * Explicit `oauth.mode: "native"` stays on the harness unless another proxy
 * reason (headers or bearer) also applies.
 */
export const shouldProxyMcp = (config: McpConfig, adapter: AdapterCapabilities): boolean => {
  if (typeof config.url !== "string" || config.url.length === 0) return false;
  if (config.oauth?.mode === "proxy") return true;
  if (hasHeaderRefs(config)) return true;
  // `bearer_env` is resolved from the Trousse vault (then the environment) by
  // the local proxy. Adapters that cannot interpolate environment variables
  // have no other way to supply it.
  if (config.bearer_env) return true;
  const autoOAuth = config.oauth?.mode !== "native" && (config.oauth?.mode === "auto" || config.auth === "oauth");
  return autoOAuth && !adapter.capabilities.supportsRemoteOAuth;
};

export const trousseExecArgs = (id: string, ctx: McpWireContext): string[] => {
  const args = ["exec", id];
  const defaults = defaultTroussePaths();
  if (path.resolve(ctx.storeRoot) !== defaults.storeRoot) args.push("--store", ctx.storeRoot);
  if (path.resolve(ctx.stateDir) !== defaults.stateDir) args.push("--state-dir", ctx.stateDir);
  if (ctx.machineId !== "default") args.push("--machine", ctx.machineId);
  return args;
};

/** Rewrites the command without removing vault references or copying secret values. */
export const execWrappedMcpConfig = (id: string, config: McpConfig, ctx: McpWireContext): McpConfig => ({
  ...config,
  command: ctx.trousseExecutable ?? "trousse",
  args: trousseExecArgs(id, ctx),
});

/** Points the harness at the loopback proxy and drops upstream credential material. */
export const proxiedMcpConfig = (id: string, config: McpConfig, endpoint: ProxyEndpoint): McpConfig => ({
  enabled: config.enabled,
  targets: config.targets,
  transport: config.transport === "sse" ? "sse" : "streamable-http",
  url: proxyMcpUrl(endpoint.port, id),
  headers: { [PROXY_TOKEN_HEADER]: endpoint.proxyToken },
});

export const wiredMcpConfig = async (
  id: string,
  config: McpConfig,
  adapter: AdapterCapabilities,
  ctx: McpWireContext,
  loadProxy: () => Promise<ProxyEndpoint>,
): Promise<McpConfig> => {
  if (shouldProxyMcp(config, adapter)) return proxiedMcpConfig(id, config, await loadProxy());
  if (shouldExecMcp(config)) return execWrappedMcpConfig(id, config, ctx);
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
