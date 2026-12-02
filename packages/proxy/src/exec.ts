import { spawn } from "node:child_process";
import type { McpConfig } from "@trousse/core";
import { AuthRequiredError } from "@trousse/core";
import type { VaultPayload } from "./vault";

export const resolveStdioEnv = (mcp: McpConfig, vault: Pick<VaultPayload, "secrets">, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const env = Object.assign(Object.create(null) as NodeJS.ProcessEnv, baseEnv, mcp.env);
  const stripVaultKeys = () => { for (const key of Object.keys(env)) if (key.toUpperCase() === "TROUSSE_VAULT_KEY") delete env[key]; };
  stripVaultKeys();
  for (const ref of mcp.env_refs ?? []) {
    const value = Object.prototype.hasOwnProperty.call(vault.secrets, ref) ? vault.secrets[ref] : Object.prototype.hasOwnProperty.call(baseEnv, ref) ? baseEnv[ref] : undefined;
    if (value === undefined) throw new AuthRequiredError({ mcp: "stdio", adapter: "proxy", message: "Required MCP environment credential is missing", hint: ref });
    env[ref] = value;
  }
  stripVaultKeys();
  return env;
};
export interface ExecOptions { readonly baseEnv?: NodeJS.ProcessEnv; readonly cwd?: string; readonly stdio?: "inherit" | "pipe"; readonly stdin?: string | Uint8Array }
export interface ExecResult { readonly exitCode: number; readonly stdout: string; readonly stderr: string }
export const execStdioMcp = async (mcp: McpConfig, vault: Pick<VaultPayload, "secrets"> = { secrets: {} }, options: ExecOptions = {}): Promise<number | ExecResult> => {
  if (!mcp.command) throw new Error("stdio MCP command is required");
  const env = resolveStdioEnv(mcp, vault, options.baseEnv ?? process.env);
  if (options.stdio !== "pipe") return await new Promise<number>((resolve, reject) => {
    const child = spawn(mcp.command!, [...(mcp.args ?? [])], { cwd: options.cwd ?? mcp.cwd, env, stdio: "inherit" });
    child.once("error", () => reject(new Error("Unable to start MCP process")));
    child.once("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
  return await new Promise<ExecResult>((resolve, reject) => {
    const child = spawn(mcp.command!, [...(mcp.args ?? [])], { cwd: options.cwd ?? mcp.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (v: string) => { stdout += v; });
    child.stderr.setEncoding("utf8").on("data", (v: string) => { stderr += v; });
    child.once("error", () => reject(new Error("Unable to start MCP process")));
    child.once("close", (code, signal) => resolve({ exitCode: code ?? (signal ? 1 : 0), stdout, stderr }));
    child.stdin.end(options.stdin);
  });
};
