import path from "node:path";
import type { HarnessAdapter } from "./types";

export const codexAdapter: HarnessAdapter = {
  id: "codex", displayName: "Codex",
  defaultPaths: (homeDir) => ({ id: "codex", config: path.join(homeDir, ".codex", "config.toml"), skills: path.join(homeDir, ".codex", "skills") }),
};
