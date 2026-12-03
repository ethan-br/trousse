import { promises as fs } from "node:fs";
import path from "node:path";
import { ADAPTER_IDS, type AdapterId, type MachineLocalConfig } from "../schema";
import { ADAPTER_REGISTRY } from "./index";
import { findT3AntigravityTargets } from "./antigravity";
import { findGrokTargets, grokPathIdentity } from "./grok";
import { detectInstalledAdapters } from "./installed";
import type { AdapterTarget, NativeEntry } from "./types";
import { containRoot } from "../storage";

export interface DiscoverOptions {
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly sourcesOnly?: boolean;
  readonly installedAdapters?: ReadonlySet<AdapterId>;
}

const pathFor = (platform: NodeJS.Platform): typeof path => platform === "win32" ? path.win32 : path.posix;

const platformPaths = (id: Exclude<AdapterId, "grok">, home: string, paths: typeof path): AdapterTarget => {
  switch (id) {
    case "claude-code": return { id, adapter: id, config: paths.join(home, ".claude.json"), skills: paths.join(home, ".claude", "skills") };
    case "codex": return { id, adapter: id, config: paths.join(home, ".codex", "config.toml"), skills: paths.join(home, ".codex", "skills") };
    case "cursor": return { id, adapter: id, config: paths.join(home, ".cursor", "mcp.json"), skills: paths.join(home, ".cursor", "skills") };
    case "opencode": return { id, adapter: id, config: paths.join(home, ".config", "opencode", "opencode.json"), skills: paths.join(home, ".config", "opencode", "skills") };
    case "antigravity": return { id, adapter: id, config: paths.join(home, ".gemini", "config", "mcp_config.json"), skills: paths.join(home, ".gemini", "skills") };
  }
};

export const discoverTargets = async (options: DiscoverOptions = {}): Promise<readonly AdapterTarget[]> => {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const paths = pathFor(platform);
  const home = options.homeDir ?? env[platform === "win32" ? "USERPROFILE" : "HOME"] ?? env[platform === "win32" ? "HOME" : "USERPROFILE"] ?? "";
  if (!home) return [];
  const result: AdapterTarget[] = [];
  for (const id of ADAPTER_IDS) {
    if (id === "grok") result.push(...await findGrokTargets(home, env, paths));
    else result.push(platformPaths(id, home, paths));
  }
  const providers = await findT3AntigravityTargets(home, paths);
  result.push(...providers);
  // Suppress standalone Gemini only when a usable provider target exists.
  const candidates = result.filter((target) => target.id !== "antigravity" || providers.length === 0);
  const existing: AdapterTarget[] = [];
  for (const target of candidates) {
    let present = false;
    try { present = (await fs.stat(target.config)).isFile(); } catch { /* Not installed here. */ }
    if (!present) {
      try { present = (await fs.stat(target.skills)).isDirectory(); } catch { /* Not installed here. */ }
    }
    if (present) existing.push(target);
  }
  if (options.sourcesOnly) return existing;
  const installed = options.installedAdapters ?? await detectInstalledAdapters({ env, platform });
  for (const id of installed) {
    if (existing.some((target) => target.adapter === id || target.id === id)) continue;
    const target = candidates.find((candidate) => candidate.adapter === id);
    if (target) existing.push(target);
  }
  return existing;
};

export const newTargetMappings = async (
  saved: MachineLocalConfig["targets"],
  discovered: readonly AdapterTarget[],
  homeDir?: string,
): Promise<MachineLocalConfig["targets"]> => {
  const additions: Record<string, MachineLocalConfig["targets"][string]> = {};
  const grokConfigs = new Set(await Promise.all(Object.values(saved)
    .filter((target) => target.adapter === "grok")
    .map((target) => grokPathIdentity(target.config, homeDir))));
  for (const target of discovered) {
    if (!target.adapter || Object.hasOwn(saved, target.id)) continue;
    if (target.adapter === "grok") {
      const identity = await grokPathIdentity(target.config, homeDir);
      if (grokConfigs.has(identity)) continue;
      grokConfigs.add(identity);
    }
    additions[target.id] = { adapter: target.adapter, config: target.config, skills: target.skills };
  }
  return additions;
};

export const isProviderDefaultMcp = (
  adapterId: AdapterId,
  entry: NativeEntry,
  targetId: string = adapterId,
): boolean => ADAPTER_REGISTRY[adapterId].isDefaultMcp?.(entry.id, entry.value, targetId) ?? false;

export interface ShadowMcp {
  readonly targetId: string;
  readonly mcpId: string;
  readonly reason: string;
}

export const detectShadowMcps = async (
  targets: readonly AdapterTarget[],
  options: { readonly entriesByTarget?: ReadonlyMap<string, readonly NativeEntry[]> } = {},
): Promise<readonly ShadowMcp[]> => {
  const result: ShadowMcp[] = [];
  const owners = new Map<string, string[]>();
  const legacyEntries: ShadowMcp[] = [];
  for (const target of targets) {
    const adapterId = target.adapter ?? (ADAPTER_IDS as readonly string[]).find((id) => target.id.startsWith(id)) as AdapterId | undefined;
    if (adapterId === undefined) continue;
    const adapter = ADAPTER_REGISTRY[adapterId];
    let entries = options.entriesByTarget?.get(target.id);
    let legacy: readonly string[] = [];
    if (entries === undefined) {
      try {
        await (await containRoot(path.dirname(target.config))).assertContained(target.config);
        const doc = await adapter.readDocument(target.config);
        entries = doc.readEntries();
        legacy = doc.legacyEntries ?? [];
      } catch { entries = []; }
    }
    for (const entry of entries) {
      if (isProviderDefaultMcp(adapterId, entry, target.id)) continue;
      const targetIds = owners.get(entry.id) ?? [];
      targetIds.push(target.id);
      owners.set(entry.id, targetIds);
    }
    for (const id of legacy) legacyEntries.push({ targetId: target.id, mcpId: id, reason: "legacy OpenCode mcp.servers entry" });
  }
  for (const [mcpId, targetIds] of owners) if (targetIds.length > 1) {
    for (const targetId of targetIds) result.push({ targetId, mcpId, reason: `duplicate MCP is configured in ${targetIds.length} host stores` });
  }
  result.push(...legacyEntries);
  return result;
};
