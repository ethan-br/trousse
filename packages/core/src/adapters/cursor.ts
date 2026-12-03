import path from "node:path";
import type { McpConfig } from "../schema";
import { JsonConfigDoc } from "./json-doc";
import { mcpFromNative, type HarnessAdapter } from "./types";

export const isCursorAgentCli = (resolvedPath: string | null | undefined): boolean => {
  if (!resolvedPath) return false;
  const base = path.win32.basename(resolvedPath).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  return base === "cursor-agent" || /(?:^|[\\/])(?:cursor|cursor-agent|\.cursor)(?:[\\/]|$)/i.test(resolvedPath);
};

const CURSOR_DEFAULT_MCPS = new Set(["cursor-ide-browser", "cursor-browser-extension"]);

export const cursorAdapter: HarnessAdapter = {
  id: "cursor", displayName: "Cursor",
  capabilities: {
    supportsRemoteOAuth: true, supportsEnvInterpolation: true, supportsCustomHeaders: true,
    supportsSse: false, supportsStreamableHttp: true, loginCommandHint: "agent mcp login <name>",
    approveCommandHint: "agent mcp enable <name>", verifyCommand: ["agent", "mcp", "list"],
  },
  defaultPaths: (homeDir) => ({ id: "cursor", config: path.join(homeDir, ".cursor", "mcp.json"), skills: path.join(homeDir, ".cursor", "skills") }),
  readDocument: (configPath) => JsonConfigDoc.read(configPath, ["mcpServers"], true),
  encodeMcp: (_id, config: McpConfig) => config.url !== undefined
    ? { url: config.url, headers: config.headers }
    : { command: config.command, args: config.args ?? [], env: config.env, cwd: config.cwd },
  decodeMcp: (_id, value) => mcpFromNative(_id, value),
  isDefaultMcp: (id) => CURSOR_DEFAULT_MCPS.has(id.toLowerCase()),
  doctorWarnings: (_target, _entries) => [],
};
