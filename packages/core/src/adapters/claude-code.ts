import path from "node:path";
import type { McpConfig } from "../schema";
import { JsonConfigDoc } from "./json-doc";
import { mcpFromNative, type AdapterTarget, type HarnessAdapter } from "./types";

const CLAUDE_CODE_DEFAULT_MCPS = new Set([
  "claude-in-chrome",
  "computer-use",
  "workspace",
  "claude preview",
  "claude browser",
]);

export const claudeCodeAdapter: HarnessAdapter = {
  id: "claude-code",
  displayName: "Claude Code",
  capabilities: {
    supportsRemoteOAuth: true, supportsEnvInterpolation: true, supportsCustomHeaders: true,
    supportsSse: true, supportsStreamableHttp: true, loginCommandHint: "claude mcp",
    verifyCommand: ["claude", "mcp", "list"],
  },
  defaultPaths(homeDir: string): AdapterTarget {
    return { id: "claude-code", config: path.join(homeDir, ".claude.json"), skills: path.join(homeDir, ".claude", "skills") };
  },
  readDocument: (configPath) => JsonConfigDoc.read(configPath, ["mcpServers"], false),
  encodeMcp(_id: string, config: McpConfig) {
    return config.url !== undefined
      ? { type: config.transport === "sse" ? "sse" : "http", url: config.url, headers: config.headers }
      : { command: config.command, args: config.args ?? [], env: config.env, cwd: config.cwd };
  },
  decodeMcp: (_id, value) => mcpFromNative(_id, value),
  isDefaultMcp: (id) => CLAUDE_CODE_DEFAULT_MCPS.has(id.toLowerCase()),
};
