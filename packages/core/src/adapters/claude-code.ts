import path from "node:path";
import type { AdapterTarget, HarnessAdapter } from "./types";

export const claudeCodeAdapter: HarnessAdapter = {
  id: "claude-code",
  displayName: "Claude Code",
  defaultPaths(homeDir: string): AdapterTarget {
    return { id: "claude-code", config: path.join(homeDir, ".claude.json"), skills: path.join(homeDir, ".claude", "skills") };
  },
};
