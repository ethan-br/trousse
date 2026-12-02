import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ValidationError } from "./errors";
import { decodeScopeManifest, ID_PATTERN, type McpConfig, type ScopeManifest } from "./schema";
import { atomicWriteFile, canonicalJsonString, containRoot, isPortableRelativePath } from "./storage";

export interface FleetImportOptions { readonly privateDir?: string; readonly machineId?: string; }
export interface FleetImportResult { readonly storeId: string; readonly migrated: readonly string[]; readonly skipped: readonly string[]; }

const readJson = async (filePath: string): Promise<unknown> => {
  try { return JSON.parse(await fs.readFile(filePath, "utf8")) as unknown; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
};

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : Object.create(null) as Record<string, unknown>;

const convertMcp = (raw: unknown): McpConfig => {
  const input = record(raw);
  const config: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of ["enabled", "targets", "transport", "command", "args", "cwd", "env", "env_refs", "url", "headers", "header_refs", "bearer_env", "auth", "oauth"] as const) {
    if (Object.hasOwn(input, key)) config[key] = input[key];
  }
  if (!Array.isArray(input["env_refs"]) && Array.isArray(input["env_vars"])) config["env_refs"] = input["env_vars"];
  return config as McpConfig;
};

const convertManifest = (raw: unknown, skipped: string[], scopeLabel: string, storeRelativeBase: string): ScopeManifest => {
  const input = record(raw);
  const skills: Record<string, { enabled?: boolean; targets?: readonly ("claude-code" | "codex" | "cursor" | "opencode" | "antigravity")[]; path?: string }> = Object.create(null) as Record<string, { enabled?: boolean; targets?: readonly ("claude-code" | "codex" | "cursor" | "opencode" | "antigravity")[]; path?: string }>;
  const rawSkills = record(input["skills"]);
  for (const [id, value] of Object.entries(rawSkills)) {
    if (!ID_PATTERN.test(id)) { skipped.push(`${scopeLabel}/${id}: invalid skill id`); continue; }
    const config = record(value);
    const skill: { enabled?: boolean; targets?: readonly ("claude-code" | "codex" | "cursor" | "opencode" | "antigravity")[]; path?: string } = {};
    if (typeof config["enabled"] === "boolean") skill.enabled = config["enabled"];
    if (Array.isArray(config["targets"])) skill.targets = config["targets"] as typeof skill.targets;
    if (typeof config["path"] === "string") {
      const sourcePath = config["path"];
      if (!isPortableRelativePath(sourcePath)) { skipped.push(`${scopeLabel}/${id}: invalid skill path`); continue; }
      skill.path = path.posix.join(storeRelativeBase.replaceAll(path.sep, "/"), sourcePath.replaceAll("\\", "/"));
    }
    skills[id] = skill;
  }
  const mcps: Record<string, McpConfig> = Object.create(null) as Record<string, McpConfig>;
  const rawMcps = record(input["mcps"] ?? input["mcpServers"]);
  for (const [id, value] of Object.entries(rawMcps)) {
    if (!ID_PATTERN.test(id)) { skipped.push(`${scopeLabel}/${id}: invalid MCP id`); continue; }
    try {
      const config = convertMcp(value);
      decodeScopeManifest({ mcps: { [id]: config } });
      mcps[id] = config;
    } catch (error) {
      skipped.push(`${scopeLabel}/${id}: invalid MCP configuration (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return decodeScopeManifest({ skills, mcps });
};

const copyTree = async (sourceRoot: string, source: string, destinationRoot: string, destination: string): Promise<void> => {
  const sourceGuard = await containRoot(sourceRoot);
  const destinationGuard = await containRoot(destinationRoot);
  await sourceGuard.assertContained(source);
  await destinationGuard.assertContained(destination);
  const stat = await fs.lstat(source);
  if (stat.isSymbolicLink()) throw new ValidationError({ message: "Fleet skills cannot contain symbolic links", path: source });
  if (stat.isDirectory()) {
    await fs.mkdir(destination, { recursive: true });
    for (const child of (await fs.readdir(source)).sort()) {
      if (!isPortableRelativePath(child)) throw new ValidationError({ message: "Fleet skill contains a non-portable asset path", path: child });
      await copyTree(sourceRoot, path.join(source, child), destinationRoot, path.join(destination, child));
    }
    return;
  }
  if (!stat.isFile()) throw new ValidationError({ message: "Fleet skills contain an unsupported filesystem entry", path: source });
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await atomicWriteFile(destination, await fs.readFile(source), stat.mode & 0o777);
};


const preflightSkillCopy = async (sourceRoot: string, source: string, destinationRoot: string, destination: string, required = false): Promise<boolean> => {
  const sourceGuard = await containRoot(sourceRoot);
  const destinationGuard = await containRoot(destinationRoot);
  await sourceGuard.assertContained(source);
  await destinationGuard.assertContained(destination);
  const destinationRelative = path.relative(path.resolve(destinationRoot), path.dirname(path.resolve(destination)));
  let destinationParent = path.resolve(destinationRoot);
  const parentParts = destinationRelative === "" ? [] : destinationRelative.split(path.sep);
  for (const part of parentParts) {
    destinationParent = path.join(destinationParent, part);
    try {
      const parentStat = await fs.lstat(destinationParent);
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) throw new ValidationError({ message: "Fleet skill destination parent is not a directory", path: destinationParent });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; break; }
  }
  let stats;
  try { stats = await fs.lstat(source); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { if (required) throw new ValidationError({ message: "enabled Fleet skill source is missing", path: source }); return false; } throw error; }
  if (stats.isSymbolicLink()) throw new ValidationError({ message: "Fleet skills cannot contain symbolic links", path: source });
  try {
    const destinationStat = await fs.lstat(destination);
    if (destinationStat.isSymbolicLink() || (stats.isDirectory() ? !destinationStat.isDirectory() : !destinationStat.isFile())) throw new ValidationError({ message: "Fleet skill destination has an incompatible filesystem type", path: destination });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (stats.isDirectory()) {
    for (const name of (await fs.readdir(source)).sort()) {
      if (!isPortableRelativePath(name)) throw new ValidationError({ message: "Fleet skill contains a non-portable asset path", path: name });
      await preflightSkillCopy(sourceRoot, path.join(source, name), destinationRoot, path.join(destination, name));
    }
  } else if (!stats.isFile()) throw new ValidationError({ message: "Fleet skills contain an unsupported filesystem entry", path: source });
  return true;
};

const collectSkillCopies = async (
  sourceRoot: string,
  source: string,
  destinationRoot: string,
  destination: string,
  skipped: string[],
): Promise<{ source: string; destination: string }[]> => {
  let names: string[];
  try { names = await fs.readdir(source); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const copies: { source: string; destination: string }[] = [];
  for (const name of names.sort()) {
    if (!ID_PATTERN.test(name) || !isPortableRelativePath(name)) { skipped.push(`${source}/${name}: invalid skill id`); continue; }
    const from = path.join(source, name);
    const stat = await fs.lstat(from);
    if (!stat.isDirectory() || stat.isSymbolicLink()) { skipped.push(`${name}: skill is not a directory`); continue; }
    try { await fs.access(path.join(from, "SKILL.md")); } catch { skipped.push(`${name}: missing SKILL.md`); continue; }
    const target = path.join(destination, name);
    await preflightSkillCopy(sourceRoot, from, destinationRoot, target, true);
    copies.push({ source: from, destination: target });
  }
  return copies;
};

export const importFromFleet = async (
  fleetRepoPath: string,
  targetStoreRoot: string,
  options: FleetImportOptions = {},
): Promise<FleetImportResult> => {
  const sourceRoot = await containRoot(fleetRepoPath);
  const storeRoot = await containRoot(targetStoreRoot);
  const machineId = options.machineId ?? "default";
  if (!ID_PATTERN.test(machineId)) throw new ValidationError({ message: "invalid target machine id" });
  const migrated: string[] = [];
  const skipped: string[] = [];
  const sharedBase = path.join(sourceRoot.root, "shared");
  const sharedConfigPath = path.join(sharedBase, "config.json");
  await sourceRoot.assertContained(sharedConfigPath);
  const sharedConfig = convertManifest(await readJson(sharedConfigPath), skipped, "shared", "shared");
  const sharedTarget = path.join(storeRoot.root, "shared");
  const machineSource = path.join(sourceRoot.root, "machines", machineId);
  const machineConfigPath = path.join(machineSource, "config.json");
  await sourceRoot.assertContained(machineConfigPath);
  let machineConfig = convertManifest(await readJson(machineConfigPath), skipped, `machines/${machineId}`, `machines/${machineId}`);
  const machineFleetConfig = machineConfig;
  let privateConfig: ScopeManifest | undefined;
  let privateRoot: Awaited<ReturnType<typeof containRoot>> | undefined;
  if (options.privateDir) {
    privateRoot = await containRoot(options.privateDir);
    const privateConfigPath = path.join(privateRoot.root, "config.json");
    await privateRoot.assertContained(privateConfigPath);
    privateConfig = convertManifest(await readJson(privateConfigPath), skipped, "private", `machines/${machineId}`);
    const merge = <T extends Record<string, unknown>>(base: Record<string, T> | undefined, overrides: Record<string, T> | undefined): Record<string, T> => {
      const result: Record<string, T> = Object.create(null) as Record<string, T>;
      for (const id of new Set([...Object.keys(base ?? {}), ...Object.keys(overrides ?? {})])) {
        const left = base?.[id]; const right = overrides?.[id];
        result[id] = { ...left, ...Object.fromEntries(Object.entries(right ?? {}).filter(([, value]) => value !== undefined)) } as T;
      }
      return result;
    };
    machineConfig = {
      skills: merge(machineConfig.skills as Record<string, Record<string, unknown>> | undefined, privateConfig.skills as Record<string, Record<string, unknown>> | undefined) as ScopeManifest["skills"],
      mcps: merge(machineConfig.mcps as Record<string, Record<string, unknown>> | undefined, privateConfig.mcps as Record<string, Record<string, unknown>> | undefined) as ScopeManifest["mcps"],
    };
  }
  machineConfig = decodeScopeManifest(machineConfig);
  const machineTarget = path.join(storeRoot.root, "machines", machineId);
  for (const manifestPath of [path.join(sharedTarget, "config.json"), path.join(machineTarget, "config.json"), path.join(storeRoot.root, "trousse.json")]) await storeRoot.assertContained(manifestPath);
  const sharedSkillsSource = path.join(sharedBase, "skills");
  const machineSkillsSource = path.join(machineSource, "skills");
  const sharedSkillsDestination = path.join(sharedTarget, "skills");
  const machineSkillsDestination = path.join(machineTarget, "skills");
  await preflightSkillCopy(sourceRoot.root, sharedSkillsSource, storeRoot.root, sharedSkillsDestination);
  await preflightSkillCopy(sourceRoot.root, machineSkillsSource, storeRoot.root, machineSkillsDestination);
  if (privateRoot) await preflightSkillCopy(privateRoot.root, path.join(privateRoot.root, "skills"), storeRoot.root, machineSkillsDestination);
  const effectiveSkillEnabled = (id: string): boolean => {
    const machineEntry = machineConfig.skills?.[id];
    if (machineEntry?.enabled !== undefined) return machineEntry.enabled;
    const sharedEntry = sharedConfig.skills?.[id];
    if (sharedEntry?.enabled !== undefined) return sharedEntry.enabled;
    return true;
  };
  const pathExists = async (candidate: string): Promise<boolean> => {
    try { await fs.lstat(candidate); return true; } catch { return false; }
  };
  const effectiveSkillPath = async (id: string): Promise<string | undefined> => {
    const machineEntry = machineConfig.skills?.[id];
    const sharedEntry = sharedConfig.skills?.[id];
    if (machineEntry?.path !== undefined) return machineEntry.path;
    if (machineEntry !== undefined) {
      if (await pathExists(path.join(machineSource, "skills", id)) || (privateRoot !== undefined && await pathExists(path.join(privateRoot.root, "skills", id)))) {
        return `machines/${machineId}/skills/${id}`;
      }
      if (sharedEntry === undefined) return `machines/${machineId}/skills/${id}`;
    }
    if (sharedEntry?.path !== undefined) return sharedEntry.path;
    if (sharedEntry !== undefined) return `shared/skills/${id}`;
    return undefined;
  };
  for (const [scopeRoot, prefix, manifest] of [[sharedBase, "shared", sharedConfig], [machineSource, `machines/${machineId}`, machineFleetConfig]] as const) {
    for (const [id, skill] of Object.entries(manifest.skills ?? {})) {
      if (skill.path && path.posix.relative(prefix, skill.path) !== `skills/${id}`) continue;
      if (prefix !== "shared" && privateConfig?.skills?.[id]?.path !== undefined) continue;
      const storePath = `${prefix}/skills/${id}`;
      const sourceSkills = path.join(scopeRoot, "skills", id);
      const destinationSkills = path.join(storeRoot.root, prefix, "skills", id);
      const required = effectiveSkillEnabled(id) && (await effectiveSkillPath(id)) === storePath;
      const present = await preflightSkillCopy(sourceRoot.root, sourceSkills, storeRoot.root, destinationSkills, required);
      if (present && required) {
        try { await fs.access(path.join(sourceSkills, "SKILL.md")); }
        catch { throw new ValidationError({ message: "enabled Fleet skill is missing SKILL.md", path: sourceSkills }); }
      }
    }
  }
  const customSkillCopies: { source: string; destination: string; private?: boolean }[] = [];
  for (const [scopeRoot, prefix, manifest] of [[sharedBase, "shared", sharedConfig], [machineSource, `machines/${machineId}`, machineFleetConfig]] as const) {
    for (const [id, skill] of Object.entries(manifest.skills ?? {})) {
      if (!skill.path) continue;
      if (prefix !== "shared" && privateConfig?.skills?.[id]?.path !== undefined && privateConfig.skills[id]?.path !== skill.path) continue;
      const relative = path.posix.relative(prefix, skill.path);
      if (relative === `skills/${id}`) continue;
      if (!isPortableRelativePath(relative)) throw new ValidationError({ message: "Fleet skill path is outside its scope", path: skill.path });
      const source = path.join(scopeRoot, ...relative.split("/"));
      const destination = path.join(storeRoot.root, ...skill.path.split("/"));
      const required = effectiveSkillEnabled(id) && (await effectiveSkillPath(id)) === skill.path;
      const present = await preflightSkillCopy(sourceRoot.root, source, storeRoot.root, destination, required);
      if (present) customSkillCopies.push({ source, destination });
    }
  }
  if (privateRoot && privateConfig) for (const [id, skill] of Object.entries(privateConfig.skills ?? {})) {
    if (!skill.path) continue;
    const relative = path.posix.relative(`machines/${machineId}`, skill.path);
    if (relative === `skills/${id}`) continue;
    if (!isPortableRelativePath(relative)) throw new ValidationError({ message: "private Fleet skill path is outside its scope", path: skill.path });
    const source = path.join(privateRoot.root, ...relative.split("/"));
    const destination = path.join(storeRoot.root, ...skill.path.split("/"));
    const required = effectiveSkillEnabled(id) && (await effectiveSkillPath(id)) === skill.path;
    const present = await preflightSkillCopy(privateRoot.root, source, storeRoot.root, destination, required);
    if (present) customSkillCopies.push({ source, destination, private: true });
  }

  const skillCopies: { source: string; destination: string; private?: boolean }[] = [
    ...await collectSkillCopies(sourceRoot.root, sharedSkillsSource, storeRoot.root, sharedSkillsDestination, skipped),
    ...await collectSkillCopies(sourceRoot.root, machineSkillsSource, storeRoot.root, machineSkillsDestination, skipped),
    ...(privateRoot ? await collectSkillCopies(privateRoot.root, path.join(privateRoot.root, "skills"), storeRoot.root, machineSkillsDestination, skipped) : []),
    ...customSkillCopies,
  ];

  await fs.mkdir(sharedTarget, { recursive: true });
  await atomicWriteFile(path.join(sharedTarget, "config.json"), canonicalJsonString(sharedConfig), 0o600);
  await fs.mkdir(machineTarget, { recursive: true });
  await atomicWriteFile(path.join(machineTarget, "config.json"), canonicalJsonString(machineConfig), 0o600);
  for (const copy of skillCopies) {
    await copyTree(copy.private ? privateRoot!.root : sourceRoot.root, copy.source, storeRoot.root, copy.destination);
    migrated.push(copy.destination);
  }

  const metaPath = path.join(storeRoot.root, "trousse.json");
  await storeRoot.assertContained(metaPath);
  let storeId = "";
  try { await fs.access(metaPath); }
  catch {
    storeId = randomUUID();
    await atomicWriteFile(metaPath, canonicalJsonString({ version: 1, storeId, createdAt: new Date().toISOString() }), 0o600);
  }
  if (!storeId) {
    try {
      const metadata = record(await readJson(metaPath));
      storeId = typeof metadata["storeId"] === "string" ? metadata["storeId"] : "existing";
    } catch { storeId = "existing"; }
  }
  return { storeId, migrated: migrated.sort(), skipped: skipped.sort() };
};
