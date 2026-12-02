import { promises as fs } from "node:fs";
import path from "node:path";
import type { McpConfig } from "../schema";
import { JsonConfigDoc } from "./json-doc";
import { mcpFromNative, type AdapterTarget, type HarnessAdapter, type NativeEntry } from "./types";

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
  doctorWarnings: (_target, entries: readonly NativeEntry[]) => entries.some((entry) => entry.value["oauth"] !== undefined)
    ? ["Antigravity uses headless ACP and does not support native OAuth; configure proxy-managed auth instead."]
    : [],
};

export const findT3AntigravityTargets = async (homeDir: string, pathModule: typeof path = path): Promise<readonly AdapterTarget[]> => {
  const root = pathModule.join(homeDir, ".t3", "userdata", "providers", "antigravity");
  let names: string[];
  try { names = await fs.readdir(root); } catch { return []; }
  const targets: AdapterTarget[] = [];
  for (const hash of names.sort()) {
    const provider = pathModule.join(root, hash);
    const config = pathModule.join(provider, "config", "mcp_config.json");
    try { await fs.access(config); } catch { continue; }
    const skills = pathModule.join(root, hash, "config", "skills");
    try {
      const real = await fs.realpath(skills);
      const providerRoot = await fs.realpath(provider);
      const geminiSkills = pathModule.join(homeDir, ".gemini", "config", "skills");
      let realGemini: string | undefined;
      try { realGemini = await fs.realpath(geminiSkills); } catch { /* Not linked to a standalone Gemini path. */ }
      if (real !== providerRoot && !real.startsWith(`${providerRoot}${pathModule.sep}`) && real !== realGemini) continue;
    } catch { /* A missing skills directory can still be created under the provider. */ }
    targets.push({ id: `t3-antigravity-${hash}`, adapter: "antigravity", config, skills });
  }
  return targets;
};
