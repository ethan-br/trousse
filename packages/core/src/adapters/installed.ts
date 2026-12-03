import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import type { AdapterId } from "../schema";
import { isCursorAgentCli } from "./cursor";

export interface InstalledAdapterOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly resolveExecutable?: (name: string) => Promise<string | null>;
}

const executableCommands = {
  "claude-code": ["claude"],
  codex: ["codex"],
  cursor: ["cursor-agent", "cursor", "agent"],
  opencode: ["opencode"],
  antigravity: ["agy", "antigravity"],
} satisfies Record<AdapterId, readonly string[]>;

export const resolveExecutableOnPath = async (
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> => {
  const paths = platform === "win32" ? path.win32 : path;
  const searchPath = env["PATH"] ?? "";
  const directories = searchPath.split(paths.delimiter).filter(Boolean);
  const extensions = platform === "win32" && !path.win32.extname(command)
    ? (env["PATHEXT"] ?? ".EXE;.CMD;.BAT").split(";")
    : [""];
  for (const directory of directories) {
    const base = paths.join(directory, command);
    for (const extension of extensions) {
      const candidate = `${base}${extension}`;
      try {
        const stat = await fs.stat(candidate);
        if (!stat.isFile()) continue;
        await fs.access(candidate, platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
        return await fs.realpath(candidate);
      } catch { /* Try the next PATH entry or executable extension. */ }
    }
  }
  return null;
};

/** Detect supported binaries without launching them during discovery or diagnostics. */
export const detectInstalledAdapters = async (options: InstalledAdapterOptions = {}): Promise<ReadonlySet<AdapterId>> => {
  const resolve = options.resolveExecutable ?? ((name: string) => resolveExecutableOnPath(name, options.env, options.platform));
  const installed = new Set<AdapterId>();
  for (const [adapter, binaries] of Object.entries(executableCommands)) {
    for (const binary of binaries) {
      const resolved = await resolve(binary);
      if (!resolved || (binary === "agent" && !isCursorAgentCli(resolved))) continue;
      installed.add(adapter as AdapterId);
      break;
    }
  }
  return installed;
};
