import { promises as fs } from "node:fs";
import path from "node:path";
import { Schema } from "effect";
import { ValidationError } from "./errors";
import {
  ADAPTER_IDS,
  ID_PATTERN,
  type AdapterId,
  type McpAdapterOverride,
  type McpConfig,
  type ScopeManifest,
  ScopeManifest as ScopeManifestSchema,
  type SkillConfig,
  type TransportMode,
} from "./schema";
import { assertWithinRoot } from "./storage";

/* -------------------------------------------------------------------------- */
/* Layers                                                                     */
/* -------------------------------------------------------------------------- */

export type SourceLayer = "shared" | `machine:${string}`;

interface Layer<T> {
  readonly source: SourceLayer;
  readonly value: T | undefined;
}

export interface MergedItem<T> {
  readonly id: string;
  readonly config: T;
  /** Field name -> the layer that supplied the winning value. */
  readonly sources: Readonly<Record<string, SourceLayer>>;
  readonly enabled: boolean;
}

export type MergedSkill = MergedItem<SkillConfig>;
export type MergedMcp = MergedItem<McpConfig>;

export interface MergedScope {
  readonly skills: Readonly<Record<string, MergedSkill>>;
  readonly mcps: Readonly<Record<string, MergedMcp>>;
}

/* -------------------------------------------------------------------------- */
/* Merging                                                                    */
/* -------------------------------------------------------------------------- */

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const mergeFields = <T extends object>(
  layers: readonly Layer<T>[],
): { config: T; sources: Record<string, SourceLayer> } => {
  const config: Record<string, unknown> = {};
  const sources: Record<string, SourceLayer> = {};

  for (const { source, value } of layers) {
    if (value === undefined) continue;
    for (const [field, fieldValue] of Object.entries(value as Readonly<Record<string, unknown>>)) {
      if (fieldValue === undefined || field === "overrides") continue;
      config[field] = fieldValue;
      sources[field] = source;
    }
  }

  return { config: config as T, sources };
};

const mergeOverrides = (
  layers: readonly Layer<McpConfig>[],
): {
  overrides: Partial<Record<AdapterId, McpAdapterOverride>>;
  sources: Record<string, SourceLayer>;
  lastSource: SourceLayer | undefined;
} => {
  const overrides: Partial<Record<AdapterId, McpAdapterOverride>> = {};
  const sources: Record<string, SourceLayer> = {};
  let lastSource: SourceLayer | undefined;

  for (const { source, value } of layers) {
    if (value?.overrides === undefined) continue;
    for (const adapter of ADAPTER_IDS) {
      const override = value.overrides[adapter];
      if (override === undefined) continue;
      const target = (overrides[adapter] ??= {}) as Record<string, unknown>;
      for (const [field, fieldValue] of Object.entries(override as Readonly<Record<string, unknown>>)) {
        if (fieldValue === undefined) continue;
        target[field] = fieldValue;
        sources[`overrides.${adapter}.${field}`] = source;
        lastSource = source;
      }
      sources[`overrides.${adapter}`] = source;
    }
  }

  return { overrides, sources, lastSource };
};

const mergeSkill = (id: string, layers: readonly Layer<SkillConfig>[]): MergedSkill => {
  const { config, sources } = mergeFields(layers);
  return { id, config, sources, enabled: config.enabled !== false };
};

const mergeMcp = (id: string, layers: readonly Layer<McpConfig>[]): MergedMcp => {
  const { config, sources } = mergeFields(layers);
  const overrideMerge = mergeOverrides(layers);

  if (Object.keys(overrideMerge.overrides).length > 0) {
    (config as Record<string, unknown>)["overrides"] = overrideMerge.overrides;
    sources["overrides"] = overrideMerge.lastSource ?? "shared";
    Object.assign(sources, overrideMerge.sources);
  }

  return { id, config, sources, enabled: config.enabled !== false };
};

/**
 * Merges the shared and machine manifests. Machine fields win over shared
 * fields; arrays are replaced wholesale, and `overrides` merge per adapter.
 */
export const mergeManifests = (
  shared: ScopeManifest,
  machine: ScopeManifest,
  machineId: string,
): MergedScope => {
  const machineSource: SourceLayer = `machine:${machineId}`;

  const skillIds = new Set([...Object.keys(shared.skills ?? {}), ...Object.keys(machine.skills ?? {})]);
  const skills: Record<string, MergedSkill> = {};
  for (const id of [...skillIds].sort(compareStrings)) {
    assertItemId(id, "skill");
    skills[id] = mergeSkill(id, [
      { source: "shared", value: shared.skills?.[id] },
      { source: machineSource, value: machine.skills?.[id] },
    ]);
  }

  const mcpIds = new Set([...Object.keys(shared.mcps ?? {}), ...Object.keys(machine.mcps ?? {})]);
  const mcps: Record<string, MergedMcp> = {};
  for (const id of [...mcpIds].sort(compareStrings)) {
    assertItemId(id, "mcp");
    mcps[id] = mergeMcp(id, [
      { source: "shared", value: shared.mcps?.[id] },
      { source: machineSource, value: machine.mcps?.[id] },
    ]);
  }

  return { skills, mcps };
};

const assertItemId = (id: string, kind: string): void => {
  if (!ID_PATTERN.test(id)) {
    throw new ValidationError({ message: `invalid ${kind} id: ${id}` });
  }
};

/* -------------------------------------------------------------------------- */
/* Per-adapter effective specs                                                */
/* -------------------------------------------------------------------------- */

export type EffectiveMcp = Omit<McpConfig, "overrides" | "transport"> & {
  readonly transport: TransportMode;
};

/**
 * Applies `overrides[adapter]` to the base MCP spec. Overrides are shallow:
 * fields the override omits are inherited from the base spec, and arrays are
 * replaced rather than concatenated.
 */
export const resolveForAdapter = (mcp: McpConfig, adapter: AdapterId): EffectiveMcp => {
  const override = mcp.overrides?.[adapter];
  const fields: Record<string, unknown> = {};

  for (const [field, value] of Object.entries(mcp as Readonly<Record<string, unknown>>)) {
    if (field === "overrides" || field === "transport" || value === undefined) continue;
    fields[field] = value;
  }

  if (override !== undefined) {
    for (const [field, value] of Object.entries(override as Readonly<Record<string, unknown>>)) {
      if (value === undefined) continue;
      fields[field] = value;
    }
  }

  const transport =
    override?.transport ??
    mcp.transport ??
    (fields["url"] === undefined ? "stdio" : "streamable-http");

  return { ...fields, transport } as EffectiveMcp;
};

export const isEnabledForAdapter = (mcp: McpConfig, adapter: AdapterId): boolean => {
  if (mcp.enabled === false) return false;
  if (mcp.overrides?.[adapter]?.enabled === false) return false;
  return mcp.targets === undefined || mcp.targets.includes(adapter);
};

const validateMcpSpec = (id: string, adapter: AdapterId, spec: EffectiveMcp): void => {
  const where = `mcp "${id}" for adapter "${adapter}"`;

  if (spec.transport === "stdio") {
    if (spec.url !== undefined) {
      throw new ValidationError({ message: `${where}: stdio transport cannot define a url` });
    }
    if (spec.command === undefined || spec.command.trim() === "") {
      throw new ValidationError({ message: `${where}: stdio transport requires a command` });
    }
    return;
  }

  if (spec.command !== undefined) {
    throw new ValidationError({ message: `${where}: remote transport cannot define a command` });
  }
  if (spec.url === undefined) {
    throw new ValidationError({ message: `${where}: remote transport requires a url` });
  }
};

/* -------------------------------------------------------------------------- */
/* Skill files                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Parses the small YAML subset used by `SKILL.md`: `key: value` pairs and
 * `|` / `>` block scalars. Returns `null` when no frontmatter block exists.
 */
export const parseFrontmatter = (text: string): Record<string, string> | null => {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return null;

  const closing = lines.findIndex(
    (line, index) => index > 0 && (line.trim() === "---" || line.trim() === "..."),
  );
  if (closing === -1) return null;

  const fields: Record<string, string> = {};
  let index = 1;

  while (index < closing) {
    const line = lines[index]!;
    const match = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line);
    if (match === null) {
      index += 1;
      continue;
    }

    const key = match[1]!;
    let value = match[2] ?? "";
    index += 1;

    if (/^[|>][+-]?$/.test(value.trim())) {
      const folded = value.trim().startsWith(">");
      const block: string[] = [];
      while (index < closing) {
        const next = lines[index]!;
        if (next.trim() !== "" && !/^[ \t]/.test(next)) break;
        block.push(next.trim());
        index += 1;
      }
      value = folded ? block.join(" ").trim() : block.join("\n").trim();
    } else {
      value = unquote(value.trim());
    }

    fields[key] = value;
  }

  return fields;
};

const unquote = (value: string): string => {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return value.slice(1, -1);
  }
  return value;
};

export const validateSkillFrontmatter = (content: string, skillFile: string): Record<string, string> => {
  const fields = parseFrontmatter(content);
  if (fields === null) {
    throw new ValidationError({ message: "SKILL.md is missing YAML frontmatter", path: skillFile });
  }

  const name = fields["name"]?.trim();
  const description = fields["description"]?.trim();
  if (name === undefined || name === "") {
    throw new ValidationError({ message: "SKILL.md frontmatter requires a name", path: skillFile });
  }
  if (description === undefined || description === "") {
    throw new ValidationError({ message: "SKILL.md frontmatter requires a description", path: skillFile });
  }

  return fields;
};

/* -------------------------------------------------------------------------- */
/* Resolution                                                                 */
/* -------------------------------------------------------------------------- */

export interface ResolvedSkill extends MergedSkill {
  readonly directory: string;
  readonly skillFile: string;
}

export interface ResolvedMcp extends MergedMcp {
  readonly specs: Readonly<Partial<Record<AdapterId, EffectiveMcp>>>;
}

export interface ResolvedScope {
  readonly storeRoot: string;
  readonly machineId: string;
  readonly skills: Readonly<Record<string, ResolvedSkill>>;
  readonly mcps: Readonly<Record<string, ResolvedMcp>>;
}

const isDirectory = async (candidate: string): Promise<boolean> => {
  try {
    return (await fs.lstat(candidate)).isDirectory();
  } catch {
    return false;
  }
};

const resolveSkillDirectory = async (
  storeRoot: string,
  machineId: string,
  id: string,
  config: SkillConfig,
): Promise<string> => {
  if (config.path !== undefined) {
    const directory = path.resolve(storeRoot, config.path);
    await assertWithinRoot(storeRoot, directory);
    return directory;
  }

  const machineDirectory = path.join(storeRoot, "machines", machineId, "skills", id);
  if (await isDirectory(machineDirectory)) return machineDirectory;

  return path.join(storeRoot, "shared", "skills", id);
};

const readSkillFile = async (storeRoot: string, skillFile: string): Promise<string> => {
  await assertWithinRoot(storeRoot, skillFile);
  try {
    return await fs.readFile(skillFile, "utf8");
  } catch (error) {
    throw new ValidationError({
      message: "enabled skill is missing a readable SKILL.md",
      path: skillFile,
      details: { cause: error instanceof Error ? error.message : String(error) },
    });
  }
};

const parseManifest = (raw: string, manifestPath: string): ScopeManifest => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ValidationError({
      message: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      path: manifestPath,
    });
  }

  try {
    return Schema.decodeUnknownSync(ScopeManifestSchema)(parsed);
  } catch (error) {
    throw new ValidationError({
      message: `invalid scope manifest: ${error instanceof Error ? error.message : String(error)}`,
      path: manifestPath,
    });
  }
};

/** Reads a manifest; a missing file is an empty manifest. */
export const loadManifest = async (manifestPath: string): Promise<ScopeManifest> => {
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new ValidationError({
      message: "failed to read scope manifest",
      path: manifestPath,
      details: { cause: error instanceof Error ? error.message : String(error) },
    });
  }

  return parseManifest(raw, manifestPath);
};

/**
 * Resolves the two-layer scope for a machine and validates every enabled item.
 *
 * Deliberately performs no host-specific checks: commands are not looked up on
 * `PATH` and environment references are not read. Editing manifests on one
 * machine must never fail because another machine lacks a binary or secret;
 * those checks belong to `doctor` and `plan` on the target host.
 */
export const resolveScope = async (storeRoot: string, machineId: string): Promise<ResolvedScope> => {
  if (!ID_PATTERN.test(machineId)) {
    throw new ValidationError({ message: `invalid machine id: ${machineId}` });
  }

  const shared = await loadManifest(path.join(storeRoot, "shared", "config.json"));
  const machine = await loadManifest(path.join(storeRoot, "machines", machineId, "config.json"));
  const merged = mergeManifests(shared, machine, machineId);

  const skills: Record<string, ResolvedSkill> = {};
  for (const [id, item] of Object.entries(merged.skills)) {
    const directory = await resolveSkillDirectory(storeRoot, machineId, id, item.config);
    const skillFile = path.join(directory, "SKILL.md");
    if (item.enabled) {
      validateSkillFrontmatter(await readSkillFile(storeRoot, skillFile), skillFile);
    }
    skills[id] = { ...item, directory, skillFile };
  }

  const mcps: Record<string, ResolvedMcp> = {};
  for (const [id, item] of Object.entries(merged.mcps)) {
    const specs: Partial<Record<AdapterId, EffectiveMcp>> = {};
    const targets = item.config.targets;

    if (item.enabled && (targets === undefined || targets.length > 0)) {
      for (const adapter of targets ?? ADAPTER_IDS) {
        if (item.config.overrides?.[adapter]?.enabled === false) continue;
        const spec = resolveForAdapter(item.config, adapter);
        validateMcpSpec(id, adapter, spec);
        specs[adapter] = spec;
      }
    }

    mcps[id] = { ...item, specs };
  }

  return { storeRoot, machineId, skills, mcps };
};
