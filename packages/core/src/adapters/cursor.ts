import path from "node:path";
import type { HarnessAdapter } from "./types";

export const isCursorAgentCli = (resolvedPath: string | null | undefined): boolean => {
  if (!resolvedPath) return false;
  const base = path.win32.basename(resolvedPath).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  return base === "cursor-agent" || /(?:^|[\\/])(?:cursor|cursor-agent|\.cursor)(?:[\\/]|$)/i.test(resolvedPath);
};

export const cursorAdapter: HarnessAdapter = {
  id: "cursor", displayName: "Cursor",
  defaultPaths: (homeDir) => ({ id: "cursor", config: path.join(homeDir, ".cursor", "mcp.json"), skills: path.join(homeDir, ".cursor", "skills") }),
};
