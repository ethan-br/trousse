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

const convertManifest = (raw: unknown, skipped: string[], scopeLabel: string): ScopeManifest => {
  const input = record(raw);
  const skills: Record<string, { enabled?: boolean; targets?: readonly ("claude-code" | "codex" | "cursor" | "opencode" | "antigravity")[]; path?: string }> = Object.create(null) as Record<string, { enabled?: boolean; targets?: readonly ("claude-code" | "codex" | "cursor" | "opencode" | "antigravity")[]; path?: string }>;
  const rawSkills = record(input["skills"]);
  for (const [id, value] of Object.entries(rawSkills)) {
    if (!ID_PATTERN.test(id)) { skipped.push(`${scopeLabel}/${id}: invalid skill id`); continue; }
    const config = record(value);
    const skill: { enabled?: boolean; targets?: readonly ("claude-code" | "codex" | "cursor" | "opencode" | "antigravity")[]; path?: string } = { enabled: typeof config["enabled"] === "boolean" ? config["enabled"] : true };
    if (Array.isArray(config["targets"])) skill.targets = config["targets"] as typeof skill.targets;
    if (typeof config["path"] === "string") skill.path = config["path"];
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

const copySkills = async (sourceRoot: string, source: string, destinationRoot: string, destination: string, migrated: string[], skipped: string[]): Promise<void> => {
  await (await containRoot(sourceRoot)).assertContained(source);
  const destinationGuard = await containRoot(destinationRoot);
  await destinationGuard.assertContained(destination);
  let names: string[];
  try { names = await fs.readdir(source); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  for (const name of names.sort()) {
    if (!ID_PATTERN.test(name) || !isPortableRelativePath(name)) { skipped.push(`${source}/${name}: invalid skill id`); continue; }
    const from = path.join(source, name);
    const stat = await fs.lstat(from);
    if (!stat.isDirectory() || stat.isSymbolicLink()) { skipped.push(`${name}: skill is not a directory`); continue; }
    const sourceGuard = await containRoot(sourceRoot);
    await sourceGuard.assertContained(from);
    const skillFile = path.join(from, "SKILL.md");
    try { await fs.access(skillFile); } catch { skipped.push(`${name}: missing SKILL.md`); continue; }
    const target = path.join(destination, name);
    await destinationGuard.assertContained(target);
    await copyTree(sourceRoot, from, destinationRoot, target);
    migrated.push(path.join(destination, name));
  }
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


const preflightSkillCopy = async (sourceRoot: string, source: string, destinationRoot: string, destination: string): Promise<void> => {
  const sourceGuard = await containRoot(sourceRoot);
  const destinationGuard = await containRoot(destinationRoot);
  await sourceGuard.assertContained(source);
  await destinationGuard.assertContained(destination);
  let stats;
  try { stats = await fs.lstat(source); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (stats.isSymbolicLink()) throw new ValidationError({ message: "Fleet skills cannot contain symbolic links", path: source });
  if (stats.isDirectory()) {
    for (const name of (await fs.readdir(source)).sort()) {
      if (!isPortableRelativePath(name)) throw new ValidationError({ message: "Fleet skill contains a non-portable asset path", path: name });
      await preflightSkillCopy(sourceRoot, path.join(source, name), destinationRoot, path.join(destination, name));
    }
  } else if (!stats.isFile()) throw new ValidationError({ message: "Fleet skills contain an unsupported filesystem entry", path: source });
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
  const sharedConfig = convertManifest(await readJson(sharedConfigPath), skipped, "shared");
  const sharedTarget = path.join(storeRoot.root, "shared");
  const machineSource = path.join(sourceRoot.root, "machines", machineId);
  const machineConfigPath = path.join(machineSource, "config.json");
  await sourceRoot.assertContained(machineConfigPath);
  let machineConfig = convertManifest(await readJson(machineConfigPath), skipped, `machines/${machineId}`);
  let privateRoot: Awaited<ReturnType<typeof containRoot>> | undefined;
  if (options.privateDir) {
    privateRoot = await containRoot(options.privateDir);
    const privateConfigPath = path.join(privateRoot.root, "config.json");
    await privateRoot.assertContained(privateConfigPath);
    const privateConfig = convertManifest(await readJson(privateConfigPath), skipped, "private");
    machineConfig = {
      skills: Object.fromEntries([...new Set([...Object.keys(machineConfig.skills ?? {}), ...Object.keys(privateConfig.skills ?? {})])].map((id) => [id, { ...machineConfig.skills?.[id], ...privateConfig.skills?.[id] }])),
      mcps: Object.fromEntries([...new Set([...Object.keys(machineConfig.mcps ?? {}), ...Object.keys(privateConfig.mcps ?? {})])].map((id) => [id, { ...machineConfig.mcps?.[id], ...privateConfig.mcps?.[id] }])),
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

  await fs.mkdir(sharedTarget, { recursive: true });
  await atomicWriteFile(path.join(sharedTarget, "config.json"), canonicalJsonString(sharedConfig), 0o600);
  await copySkills(sourceRoot.root, sharedSkillsSource, storeRoot.root, sharedSkillsDestination, migrated, skipped);
  await fs.mkdir(machineTarget, { recursive: true });
  await atomicWriteFile(path.join(machineTarget, "config.json"), canonicalJsonString(machineConfig), 0o600);
  await copySkills(sourceRoot.root, machineSkillsSource, storeRoot.root, machineSkillsDestination, migrated, skipped);
  if (privateRoot) await copySkills(privateRoot.root, path.join(privateRoot.root, "skills"), storeRoot.root, machineSkillsDestination, migrated, skipped);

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
