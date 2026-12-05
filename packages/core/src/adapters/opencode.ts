import path from "node:path";
import type { HarnessAdapter } from "./types";

export const opencodeAdapter: HarnessAdapter = {
  id: "opencode", displayName: "OpenCode",
  defaultPaths: (homeDir) => ({ id: "opencode", config: path.join(homeDir, ".config", "opencode", "opencode.json"), skills: path.join(homeDir, ".config", "opencode", "skills") }),
};
