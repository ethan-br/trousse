import { promises as fs } from "node:fs";
import path from "node:path";
import type { McpConfig } from "../schema";
import { JsonConfigDoc } from "./json-doc";
import { mcpFromNative, type AdapterTarget, type HarnessAdapter, type NativeEntry } from "./types";

const T3_ANTIGRAVITY_TARGET_PREFIX = "t3-antigravity-";

export const antigravityAdapter: HarnessAdapter = {
  id: "antigravity", displayName: "Antigravity",
  capabilities: {
    supportsRemoteOAuth: false, supportsEnvInterpolation: false, supportsCustomHeaders: false,
    supportsSse: false, supportsStreamableHttp: true,
    verifyCommand: ["gemini", "mcp", "list"],
  },
  defaultPaths: (homeDir) => ({ id: "antigravity", config: path.join(homeDir, ".gemini", "config", "mcp_config.json"), skills: path.join(homeDir, ".gemini", "skills") }),
  readDocument: (configPath) => JsonConfigDoc.read(configPath, ["mcpServers"], false),
  encodeMcp: (_id, config: McpConfig) => config.url !== undefined
    ? { httpUrl: config.url, headers: config.headers ?? {} }
    : { command: config.command, args: config.args ?? [], env: config.env ?? {}, cwd: config.cwd },
  decodeMcp: (_id, value) => mcpFromNative(_id, value["url"] === undefined && typeof value["httpUrl"] === "string" ? { ...value, url: value["httpUrl"] } : value),
  isDefaultMcp: (id, _value, targetId) => targetId.startsWith(T3_ANTIGRAVITY_TARGET_PREFIX) && id.toLowerCase() === "t3-code",
  doctorWarnings: (_target, entries: readonly NativeEntry[]) => entries.some((entry) => entry.value["oauth"] !== undefined)
    ? ["Antigravity uses headless ACP and does not support native OAuth; configure proxy-managed auth instead."]
    : [],
};

export const findT3AntigravityTargets = async (homeDir: string, pathModule: typeof path = path): Promise<readonly AdapterTarget[]> => {
  const root = pathModule.join(homeDir, ".t3", "userdata", "providers", "antigravity");
  let names: string[];
  try { names = await fs.readdir(root); } catch { return []; }
  const targets: AdapterTarget[] = [];
  const hasSafePath = async (rootPath: string, targetPath: string, expected: "file" | "directory"): Promise<boolean> => {
    const rootStat = await fs.lstat(rootPath);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
    const relative = pathModule.relative(rootPath, targetPath);
    if (relative === ".." || relative.startsWith(`..${pathModule.sep}`) || pathModule.isAbsolute(relative)) return false;
    let current = rootPath;
    for (const segment of relative.split(pathModule.sep).filter(Boolean)) {
      current = pathModule.join(current, segment);
      let stat;
      try { stat = await fs.lstat(current); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
      if (stat.isSymbolicLink()) return false;
      if (current !== targetPath && !stat.isDirectory()) return false;
    }
    const stat = await fs.lstat(targetPath);
    return expected === "file" ? stat.isFile() : stat.isDirectory();
  };
  for (const hash of names.sort()) {
    const provider = pathModule.join(root, hash);
    const config = pathModule.join(provider, "config", "mcp_config.json");
    try { if (!(await hasSafePath(provider, config, "file"))) continue; } catch { continue; }
    const skills = pathModule.join(root, hash, "config", "skills");
    try {
      if (!(await hasSafePath(provider, skills, "directory"))) {
        try { await fs.lstat(skills); continue; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue; }
      }
      const real = await fs.realpath(skills);
      const providerRoot = await fs.realpath(provider);
      const geminiSkills = pathModule.join(homeDir, ".gemini", "config", "skills");
      let realGemini: string | undefined;
      try { realGemini = await fs.realpath(geminiSkills); } catch { /* Not linked to a standalone Gemini path. */ }
      if (real !== providerRoot && !real.startsWith(`${providerRoot}${pathModule.sep}`) && real !== realGemini) continue;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue; try { await fs.lstat(skills); continue; } catch { /* Missing skills can be created. */ } }
    targets.push({ id: `${T3_ANTIGRAVITY_TARGET_PREFIX}${hash}`, adapter: "antigravity", config, skills });
  }
  return targets;
};
