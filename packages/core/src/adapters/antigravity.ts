import { promises as fs } from "node:fs";
import path from "node:path";
import type { AdapterTarget, HarnessAdapter } from "./types";

const T3_ANTIGRAVITY_TARGET_PREFIX = "t3-antigravity-";

export const antigravityAdapter: HarnessAdapter = {
  id: "antigravity", displayName: "Antigravity",
  defaultPaths: (homeDir) => ({ id: "antigravity", config: path.join(homeDir, ".gemini", "config", "mcp_config.json"), skills: path.join(homeDir, ".gemini", "skills") }),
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
    const skills = pathModule.join(provider, "config", "skills");
    // MCP config is no longer read; a provider with only a skills directory is
    // still a valid target. An existing but unsafe config still disqualifies it.
    let configState: "safe" | "missing" | "unsafe" = "unsafe";
    try {
      if (await hasSafePath(provider, config, "file")) configState = "safe";
      else {
        try { await fs.lstat(config); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") configState = "missing"; }
      }
    } catch { configState = "missing"; }
    if (configState === "unsafe") continue;
    let skillsState: "safe" | "missing" | "unsafe" = "unsafe";
    try { skillsState = await hasSafePath(provider, skills, "directory") ? "safe" : "unsafe"; }
    catch (error) { skillsState = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe"; }
    if (skillsState === "unsafe") {
      try { await fs.lstat(skills); continue; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue; skillsState = "missing"; }
    }
    if (skillsState === "safe") {
      const real = await fs.realpath(skills);
      const providerRoot = await fs.realpath(provider);
      const geminiSkills = pathModule.join(homeDir, ".gemini", "config", "skills");
      let realGemini: string | undefined;
      try { realGemini = await fs.realpath(geminiSkills); } catch { /* Not linked to a standalone Gemini path. */ }
      if (real !== providerRoot && !real.startsWith(`${providerRoot}${pathModule.sep}`) && real !== realGemini) continue;
    } else if (configState !== "safe") continue;
    targets.push({ id: `${T3_ANTIGRAVITY_TARGET_PREFIX}${hash}`, adapter: "antigravity", config, skills });
  }
  return targets;
};
