import path from "node:path";
import type { McpConfig } from "../schema";
import { JsonConfigDoc } from "./json-doc";
import { mcpFromNative, type HarnessAdapter } from "./types";

export const opencodeAdapter: HarnessAdapter = {
  id: "opencode", displayName: "OpenCode",
  capabilities: {
    supportsRemoteOAuth: true, supportsEnvInterpolation: true, supportsCustomHeaders: true,
    supportsSse: true, supportsStreamableHttp: true, loginCommandHint: "opencode auth login",
    verifyCommand: ["opencode", "mcp", "list"],
  },
  defaultPaths: (homeDir) => ({ id: "opencode", config: path.join(homeDir, ".config", "opencode", "opencode.json"), skills: path.join(homeDir, ".config", "opencode", "skills") }),
  readDocument: (configPath) => JsonConfigDoc.read(configPath, ["mcp"], true, ["mcp", "servers"]),
  encodeMcp: (_id, config: McpConfig) => config.url !== undefined
    ? { type: "remote", url: config.url, headers: config.headers ?? {} }
    : { type: "local", command: [config.command ?? "", ...(config.args ?? [])], environment: config.env ?? {}, cwd: config.cwd },
  decodeMcp: (_id, value) => mcpFromNative(_id, value),
  doctorWarnings: (_target, _entries) => [],
};
