import { promises as fs } from "node:fs";
import path from "node:path";
import { isAlias, isMap, isScalar, isSeq, parseDocument, type Document } from "yaml";
import { ValidationError } from "./errors";
import {
  ID_PATTERN,
  type ScopeManifest,
  type SkillConfig,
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

export interface MergedScope {
  readonly skills: Readonly<Record<string, MergedSkill>>;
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

const mergeSkill = (id: string, layers: readonly Layer<SkillConfig>[]): MergedSkill => {
  const { config, sources } = mergeFields(layers);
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

  return { skills };
};

const assertItemId = (id: string, kind: string): void => {
  if (!ID_PATTERN.test(id)) {
    throw new ValidationError({ message: `invalid ${kind} id: ${id}` });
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

export interface ResolvedScope {
  readonly storeRoot: string;
  readonly machineId: string;
  readonly skills: Readonly<Record<string, ResolvedSkill>>;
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

  return { storeRoot: guard.root, machineId, skills };
};
