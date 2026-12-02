import { promises as fs } from "node:fs";
import path from "node:path";
import { isAlias, isMap, isScalar, isSeq, parseDocument, type Document } from "yaml";
import { ValidationError } from "./errors";
import {
  ADAPTER_IDS,
  ID_PATTERN,
  type AdapterId,
  type McpAdapterOverride,
  type McpConfig,
  type ScopeManifest,
  type SkillConfig,
  type TransportMode,
  decodeScopeManifest,
} from "./schema";
import { type ContainedRoot, containRoot } from "./storage";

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

/* -------------------------------------------------------------------------- */
/* Transports                                                                 */
/* -------------------------------------------------------------------------- */

const REMOTE_ONLY_FIELDS = ["url", "headers", "header_refs", "bearer_env", "oauth"] as const;
const STDIO_ONLY_FIELDS = ["command", "args", "cwd", "env", "env_refs"] as const;

const isTransportMode = (value: unknown): value is TransportMode =>
  value === "stdio" || value === "streamable-http" || value === "sse";

const transportKind = (mode: TransportMode): "stdio" | "remote" =>
  mode === "stdio" ? "stdio" : "remote";

/**
 * Infers the transport a config fragment implies, preserving an inherited
 * remote protocol (`sse` vs `streamable-http`) when a layer changes only `url`.
 */
const inferTransport = (
  config: Readonly<Record<string, unknown>>,
  inherited?: TransportMode,
): TransportMode | undefined => {
  if (isTransportMode(config["transport"])) return config["transport"];
  if (config["url"] !== undefined) {
    return inherited !== undefined && inherited !== "stdio" ? inherited : "streamable-http";
  }
  if (config["command"] !== undefined) return "stdio";
  return undefined;
};

/** Transport-specific fields that must not survive a switch between stdio and remote. */
const incompatibleFieldsForTarget = (to: TransportMode): readonly string[] =>
  to === "stdio" ? REMOTE_ONLY_FIELDS : STDIO_ONLY_FIELDS;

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
  const adapterTransports: Partial<Record<AdapterId, TransportMode>> = {};
  let baseTransport: TransportMode | undefined;
  let lastSource: SourceLayer | undefined;

  for (const { source, value } of layers) {
    if (value !== undefined) {
      const inferredBase = inferTransport(value as unknown as Readonly<Record<string, unknown>>, baseTransport);
      if (inferredBase !== undefined) baseTransport = inferredBase;
    }
    if (value?.overrides === undefined) continue;
    for (const adapter of ADAPTER_IDS) {
      const override = value.overrides[adapter];
      if (override === undefined) continue;
      const target = (overrides[adapter] ??= {}) as Record<string, unknown>;
      const overrideRecord = override as Readonly<Record<string, unknown>>;
      const inheritedTransport = adapterTransports[adapter] ?? baseTransport;
      const nextTransport = inferTransport(overrideRecord, inheritedTransport);

      if (nextTransport !== undefined) {
        // Clear any earlier-layer fields belonging to the opposite transport kind,
        // even when the earlier override only set partial fields (e.g. headers/args).
        for (const field of incompatibleFieldsForTarget(nextTransport)) {
          const sourceKey = `overrides.${adapter}.${field}`;
          if (sources[sourceKey] !== undefined && sources[sourceKey] !== source) {
            delete target[field];
            delete sources[sourceKey];
          }
        }
        if (
          inheritedTransport !== undefined &&
          transportKind(inheritedTransport) !== transportKind(nextTransport)
        ) {
          target["transport"] = nextTransport;
          sources[`overrides.${adapter}.transport`] = source;
        }
      }

      for (const [field, fieldValue] of Object.entries(overrideRecord)) {
        if (fieldValue === undefined) continue;
        target[field] = fieldValue;
        sources[`overrides.${adapter}.${field}`] = source;
      }

      if (nextTransport !== undefined) adapterTransports[adapter] = nextTransport;
      sources[`overrides.${adapter}`] = source;
      // Even an empty override object comes from this layer; attribution must
      // not fall back to the shared layer.
      lastSource = source;
    }
  }

  for (const adapter of ADAPTER_IDS) {
    const target = overrides[adapter] as Record<string, unknown> | undefined;
    const adapterTransport = adapterTransports[adapter];
    if (
      target !== undefined &&
      adapterTransport !== undefined &&
      target["transport"] === undefined &&
      adapterTransport !== baseTransport
    ) {
      target["transport"] = adapterTransport;
      sources[`overrides.${adapter}.transport`] =
        sources[`overrides.${adapter}.url`] ?? sources[`overrides.${adapter}`] ?? "shared";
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
  const configRecord = config as Record<string, unknown>;

  let transport: TransportMode | undefined;
  for (const layer of layers) {
    if (layer.value === undefined) continue;
    const nextTransport = inferTransport(layer.value as unknown as Record<string, unknown>, transport);
    if (nextTransport === undefined) continue;

    if (transport !== undefined && transportKind(transport) !== transportKind(nextTransport)) {
      for (const field of incompatibleFieldsForTarget(nextTransport)) {
        if (sources[field] !== undefined && sources[field] !== layer.source) {
          delete configRecord[field];
          delete sources[field];
        }
      }
      configRecord["transport"] = nextTransport;
      sources["transport"] = layer.source;
    }

    transport = nextTransport;
  }

  const overrideMerge = mergeOverrides(layers);
  if (Object.keys(overrideMerge.overrides).length > 0) {
    configRecord["overrides"] = overrideMerge.overrides;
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
  const baseRecord = mcp as Readonly<Record<string, unknown>>;
  const overrideRecord = (override ?? {}) as Readonly<Record<string, unknown>>;
  const baseTransport = inferTransport(baseRecord);
  const overrideTransport = override === undefined ? undefined : inferTransport(overrideRecord, baseTransport);

  const fields: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(baseRecord)) {
    if (field === "overrides" || field === "transport" || value === undefined) continue;
    fields[field] = value;
  }

  if (
    overrideTransport !== undefined &&
    (baseTransport === undefined || transportKind(baseTransport) !== transportKind(overrideTransport))
  ) {
    for (const field of incompatibleFieldsForTarget(overrideTransport)) {
      delete fields[field];
    }
  }

  if (override !== undefined) {
    for (const [field, value] of Object.entries(overrideRecord)) {
      if (field === "transport" || value === undefined) continue;
      fields[field] = value;
    }
  }

  let transport: TransportMode;
  if (override?.transport !== undefined) {
    transport = override.transport;
  } else if (overrideTransport !== undefined) {
    transport = overrideTransport;
  } else {
    transport = mcp.transport ?? (fields["url"] === undefined ? "stdio" : "streamable-http");
  }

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

export type FrontmatterValue = string | boolean | readonly string[] | Readonly<Record<string, string>>;

const setOwn = <T>(record: Record<string, T>, key: string, value: T): void => {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

/**
 * Parses the YAML frontmatter block used by `SKILL.md` per the Agent Skills
 * specification. Duplicate keys and non-string keys are rejected; `metadata`
 * may be a mapping of string keys to exact string values (preserving whitespace
 * and arbitrary keys like `__proto__`), while standard fields (including `name`
 * and `description`) must be strings. Returns `null` when no frontmatter block
 * exists.
 */
const resolveYamlNode = (document: Document, node: unknown): unknown => {
  let current: unknown = node;
  let depth = 0;
  while (isAlias(current)) {
    depth += 1;
    if (depth > 32) {
      throw new ValidationError({ message: "YAML alias cycle detected in SKILL.md frontmatter" });
    }
    current = current.resolve(document);
  }
  return current;
};

export const parseFrontmatter = (text: string): Record<string, FrontmatterValue> | null => {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  if (!/^---\s*$/.test(lines[0] ?? "")) return null;

  const closing = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  if (closing === -1) return null;

  const blockLines = lines.slice(1, closing);
  const block = blockLines.length === 0 ? "" : `${blockLines.join("\n")}\n`;
  const document = parseDocument(block, { uniqueKeys: true });
  if (document.errors.length > 0) {
    throw new ValidationError({
      message: `invalid YAML frontmatter: ${document.errors[0]!.message}`,
    });
  }

  const root = resolveYamlNode(document, document.contents);
  if (root === null || root === undefined) {
    return Object.create(null) as Record<string, FrontmatterValue>;
  }
  if (!isMap(root)) {
    throw new ValidationError({ message: "SKILL.md frontmatter must be a YAML mapping" });
  }

  const fields = Object.create(null) as Record<string, FrontmatterValue>;
  for (const pair of root.items) {
    const keyNode = resolveYamlNode(document, pair.key);
    if (!isScalar(keyNode) || typeof keyNode.value !== "string") {
      throw new ValidationError({ message: "SKILL.md frontmatter keys must be strings" });
    }
    const key = keyNode.value;
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      throw new ValidationError({ message: `duplicate SKILL.md frontmatter key "${key}"` });
    }
    const valueNode = resolveYamlNode(document, pair.value);

    if (key === "metadata") {
      if (!isMap(valueNode)) {
        throw new ValidationError({
          message: 'SKILL.md frontmatter field "metadata" must be a mapping of strings',
        });
      }
      const metadata = Object.create(null) as Record<string, string>;
      for (const metaPair of valueNode.items) {
        const metaKeyNode = resolveYamlNode(document, metaPair.key);
        if (!isScalar(metaKeyNode) || typeof metaKeyNode.value !== "string") {
          throw new ValidationError({
            message: "SKILL.md frontmatter metadata keys must be strings",
          });
        }
        const metaKey = metaKeyNode.value;
        if (Object.prototype.hasOwnProperty.call(metadata, metaKey)) {
          throw new ValidationError({
            message: `duplicate SKILL.md frontmatter metadata key "${metaKey}"`,
          });
        }
        const metaValNode = resolveYamlNode(document, metaPair.value);
        if (!isScalar(metaValNode) || typeof metaValNode.value !== "string") {
          throw new ValidationError({
            message: `SKILL.md frontmatter metadata.${metaKey} must be a string`,
          });
        }
        setOwn(metadata, metaKey, metaValNode.value);
      }
      setOwn(fields, key, metadata);
      continue;
    }

    if (isSeq(valueNode) && !["name", "description", "license", "compatibility", "metadata"].includes(key)) {
      const items: string[] = [];
      for (const item of valueNode.items) {
        const scalar = resolveYamlNode(document, item);
        if (!isScalar(scalar) || typeof scalar.value !== "string") throw new ValidationError({ message: `SKILL.md frontmatter field "${key}" must be a sequence of strings` });
        items.push(scalar.value);
      }
      setOwn(fields, key, items);
      continue;
    }
    if (!isScalar(valueNode) || (typeof valueNode.value !== "string" && !(typeof valueNode.value === "boolean" && !["name", "description", "license", "compatibility"].includes(key)))) {
      throw new ValidationError({
        message: `SKILL.md frontmatter field "${key}" must be a string`,
      });
    }
    setOwn(fields, key, typeof valueNode.value === "string" ? valueNode.value.trim() : valueNode.value);
  }

  return fields;
};

export const validateSkillFrontmatter = (
  content: string,
  skillFile: string,
): Record<string, FrontmatterValue> => {
  let fields: Record<string, FrontmatterValue> | null;
  try {
    fields = parseFrontmatter(content);
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new ValidationError({ message: error.message, path: skillFile, details: error.details });
    }
    throw error;
  }

  if (fields === null) {
    throw new ValidationError({ message: "SKILL.md is missing YAML frontmatter", path: skillFile });
  }

  const name = typeof fields["name"] === "string" ? fields["name"].trim() : undefined;
  const description = typeof fields["description"] === "string" ? fields["description"].trim() : undefined;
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
  /** Present only for enabled skills that passed path and frontmatter checks. */
  readonly directory?: string;
  readonly skillFile?: string;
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
  guard: ContainedRoot,
  machineId: string,
  id: string,
  config: SkillConfig,
): Promise<string> => {
  if (config.path !== undefined) {
    const directory = path.resolve(guard.root, config.path);
    await guard.assertContained(directory);
    return directory;
  }

  const machineDirectory = path.join(guard.root, "machines", machineId, "skills", id);
  await guard.assertContained(machineDirectory);
  if (await isDirectory(machineDirectory)) return machineDirectory;

  const sharedDirectory = path.join(guard.root, "shared", "skills", id);
  await guard.assertContained(sharedDirectory);
  return sharedDirectory;
};

const readSkillFile = async (guard: ContainedRoot, skillFile: string): Promise<string> => {
  await guard.assertContained(skillFile);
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
    return decodeScopeManifest(parsed);
  } catch (error) {
    throw new ValidationError({
      message: error instanceof Error ? error.message : `invalid scope manifest: ${String(error)}`,
      path: manifestPath,
      details: error instanceof ValidationError ? error.details : undefined,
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

  const guard = await containRoot(storeRoot);
  const sharedManifest = path.join(guard.root, "shared", "config.json");
  const machineManifest = path.join(guard.root, "machines", machineId, "config.json");
  await guard.assertContained(sharedManifest);
  await guard.assertContained(machineManifest);

  const shared = await loadManifest(sharedManifest);
  const machine = await loadManifest(machineManifest);
  const merged = mergeManifests(shared, machine, machineId);

  const skills: Record<string, ResolvedSkill> = {};
  for (const [id, item] of Object.entries(merged.skills)) {
    // Disabled skills keep their manifest shape but are never resolved against
    // the filesystem: a missing or out-of-root path must not break resolution.
    if (!item.enabled) {
      skills[id] = { ...item };
      continue;
    }

    const directory = await resolveSkillDirectory(guard, machineId, id, item.config);
    const skillFile = path.join(directory, "SKILL.md");
    validateSkillFrontmatter(await readSkillFile(guard, skillFile), skillFile);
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

  return { storeRoot: guard.root, machineId, skills, mcps };
};
