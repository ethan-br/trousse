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
  grok: ["grok"],
  opencode: ["opencode"],
  antigravity: ["agy", "antigravity"],
} satisfies Record<AdapterId, readonly string[]>;

export const resolveExecutableOnPath = async (
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> => {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const readEnv = (key: string): string | undefined =>
    env[key] ?? (windows ? Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1] : undefined);
  const seen = new Set<string>();
  const directories = (readEnv("PATH") ?? "").split(paths.delimiter)
    .map((directory) => windows ? directory.replace(/^"(.*)"$/, "$1") : directory)
    .filter((directory) => {
      const key = windows ? paths.normalize(directory).toLowerCase() : directory;
      if (!directory || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const pathExt = (readEnv("PATHEXT") ?? "").split(";").map((extension) => extension.trim()).filter(Boolean);
  const extensions = windows && !paths.extname(command)
    ? (pathExt.length ? pathExt : [".EXE", ".CMD", ".BAT"])
    : [""];
  const candidates = directories.flatMap((directory) =>
    extensions.map((extension) => `${paths.join(directory, command)}${extension}`));
  const executable = async (candidate: string): Promise<string | null> => {
    try {
      if (!(await fs.stat(candidate)).isFile()) return null;
      if (platform !== "win32") await fs.access(candidate, fsConstants.X_OK);
      return await fs.realpath(candidate);
    } catch { return null; }
  };
  // Preserve PATH and PATHEXT precedence while overlapping filesystem lookups.
  for (let offset = 0; offset < candidates.length; offset += 16) {
    const found = (await Promise.all(candidates.slice(offset, offset + 16).map(executable))).find(Boolean);
    if (found) return found;
  }
  return null;
};

/** Detect supported binaries without launching them during discovery or diagnostics. */
export const detectInstalledAdapters = async (options: InstalledAdapterOptions = {}): Promise<ReadonlySet<AdapterId>> => {
  const resolve = options.resolveExecutable ?? ((name: string) => resolveExecutableOnPath(name, options.env, options.platform));
  const found = await Promise.all((Object.entries(executableCommands) as [AdapterId, readonly string[]][]).map(async ([adapter, binaries]) => {
    for (const binary of binaries) {
      const resolved = await resolve(binary);
      if (resolved && (binary !== "agent" || isCursorAgentCli(resolved))) return adapter;
    }
    return undefined;
  }));
  return new Set(found.filter((adapter) => adapter !== undefined));
};
