import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ValidationError } from "./errors";
import { validateSkillFrontmatter } from "./resolver";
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

const stageTree = async (
  sourceRoot: string,
  source: string,
  destinationRoot: string,
  destRelPosix: string,
  isPrivate: boolean,
  plannedDirs: Set<string>,
  plannedFiles: Map<string, { bytes: Buffer; mode: number; private: boolean }>,
): Promise<boolean> => {
  const sourceGuard = await containRoot(sourceRoot);
  const destinationGuard = await containRoot(destinationRoot);
  await sourceGuard.assertContained(source);
  const destination = path.join(destinationRoot, ...destRelPosix.split("/"));
  await destinationGuard.assertContained(destination);
  let stat;
  try { stat = await fs.lstat(source); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  if (stat.isSymbolicLink()) throw new ValidationError({ message: "Fleet skills cannot contain symbolic links", path: source });
  if (stat.isDirectory()) {
    plannedDirs.add(destRelPosix);
    for (const child of (await fs.readdir(source)).sort()) {
      if (!isPortableRelativePath(child)) throw new ValidationError({ message: "Fleet skill contains a non-portable asset path", path: child });
      await stageTree(sourceRoot, path.join(source, child), destinationRoot, path.posix.join(destRelPosix, child), isPrivate, plannedDirs, plannedFiles);
    }
    return true;
  }
  if (!stat.isFile()) throw new ValidationError({ message: "Fleet skills contain an unsupported filesystem entry", path: source });
  const existing = plannedFiles.get(destRelPosix);
  if (!existing || isPrivate || !existing.private) {
    plannedFiles.set(destRelPosix, { bytes: await fs.readFile(source), mode: stat.mode & 0o777, private: isPrivate });
  }
  return true;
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
  const plannedDirs = new Set<string>();
  const plannedFiles = new Map<string, { bytes: Buffer; mode: number; private: boolean }>();
  const migratedDirs = new Set<string>();
  const stageNamedCopies = async (srcRoot: string, items: readonly { source: string; destination: string }[], isPrivate: boolean): Promise<void> => {
    for (const item of items) {
      const relPosix = path.relative(storeRoot.root, item.destination).split(path.sep).join("/");
      const staged = await stageTree(srcRoot, item.source, storeRoot.root, relPosix, isPrivate, plannedDirs, plannedFiles);
      if (staged) migratedDirs.add(item.destination);
    }
  };
  await stageNamedCopies(sourceRoot.root, await collectSkillCopies(sourceRoot.root, sharedSkillsSource, storeRoot.root, sharedSkillsDestination, skipped), false);
  await stageNamedCopies(sourceRoot.root, await collectSkillCopies(sourceRoot.root, machineSkillsSource, storeRoot.root, machineSkillsDestination, skipped), false);
  for (const [scopeRoot, prefix, manifest] of [[sharedBase, "shared", sharedConfig], [machineSource, `machines/${machineId}`, machineFleetConfig]] as const) {
    for (const [id, skill] of Object.entries(manifest.skills ?? {})) {
      if (!skill.path) continue;
      const relative = path.posix.relative(prefix, skill.path);
      if (relative === `skills/${id}`) continue;
      if (!isPortableRelativePath(relative)) throw new ValidationError({ message: "Fleet skill path is outside its scope", path: skill.path });
      const source = path.join(scopeRoot, ...relative.split("/"));
      const destination = path.join(storeRoot.root, ...skill.path.split("/"));
      const present = await preflightSkillCopy(sourceRoot.root, source, storeRoot.root, destination, false);
      if (present) {
        const staged = await stageTree(sourceRoot.root, source, storeRoot.root, skill.path, false, plannedDirs, plannedFiles);
        if (staged) migratedDirs.add(destination);
      }
    }
  }
  if (privateRoot) {
    await stageNamedCopies(privateRoot.root, await collectSkillCopies(privateRoot.root, path.join(privateRoot.root, "skills"), storeRoot.root, machineSkillsDestination, skipped), true);
  }
  if (privateRoot && privateConfig) for (const [id, skill] of Object.entries(privateConfig.skills ?? {})) {
    if (!skill.path) continue;
    const relative = path.posix.relative(`machines/${machineId}`, skill.path);
    if (relative === `skills/${id}`) continue;
    if (!isPortableRelativePath(relative)) throw new ValidationError({ message: "private Fleet skill path is outside its scope", path: skill.path });
    const source = path.join(privateRoot.root, ...relative.split("/"));
    const destination = path.join(storeRoot.root, ...skill.path.split("/"));
    const present = await preflightSkillCopy(privateRoot.root, source, storeRoot.root, destination, false);
    if (present) {
      const staged = await stageTree(privateRoot.root, source, storeRoot.root, skill.path, true, plannedDirs, plannedFiles);
      if (staged) migratedDirs.add(destination);
    }
  }

  // Build complete ancestor directory set and detect any file/directory, reserved-manifest, or case-insensitive collisions before writing.
  const reservedManifests = new Set<string>(["trousse.json", "shared/config.json", `machines/${machineId}/config.json`]);
  const allPlannedDirs = new Set<string>(plannedDirs);
  const addAncestors = (relPosix: string): void => {
    const parts = relPosix.split("/");
    for (let i = 1; i < parts.length; i += 1) allPlannedDirs.add(parts.slice(0, i).join("/"));
  };
  for (const dirRel of plannedDirs) addAncestors(dirRel);
  for (const fileRel of plannedFiles.keys()) addAncestors(fileRel);

  const fold = (relPosix: string): string => relPosix.normalize("NFC").toLocaleLowerCase("en-US");
  const foldedPaths = new Map<string, { kind: "file" | "dir"; rel: string; reserved?: boolean }>();
  for (const reserved of reservedManifests) {
    const parts = reserved.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join("/");
      foldedPaths.set(fold(parent), { kind: "dir", rel: parent, reserved: true });
    }
    foldedPaths.set(fold(reserved), { kind: "file", rel: reserved, reserved: true });
  }
  for (const dirRel of allPlannedDirs) {
    const folded = fold(dirRel);
    const prior = foldedPaths.get(folded);
    if (prior && (prior.kind !== "dir" || prior.rel !== dirRel)) {
      throw new ValidationError({ message: prior.reserved ? "Fleet skill path collides with a generated manifest" : prior.kind === "file" ? "file/directory collision in Fleet import" : "case-insensitive path collision in Fleet import", path: dirRel });
    }
    foldedPaths.set(folded, { kind: "dir", rel: dirRel });
  }
  for (const fileRel of plannedFiles.keys()) {
    const folded = fold(fileRel);
    const prior = foldedPaths.get(folded);
    if (prior) {
      throw new ValidationError({ message: prior.reserved ? "Fleet skill path collides with a generated manifest" : prior.kind === "dir" ? "file/directory collision in Fleet import" : "case-insensitive path collision in Fleet import", path: fileRel });
    }
    foldedPaths.set(folded, { kind: "file", rel: fileRel });
  }
  // Check staged files/dirs against existing entries in the target store for case-insensitive & type collisions.
  const checkedExistingParents = new Set<string>();
  const existingChildrenByParent = new Map<string, Map<string, Set<string>>>();
  const loadExistingChildren = async (parentRel: string): Promise<Map<string, Set<string>>> => {
    if (checkedExistingParents.has(parentRel)) return existingChildrenByParent.get(parentRel)!;
    checkedExistingParents.add(parentRel);
    const map = new Map<string, Set<string>>();
    const parentAbs = parentRel === "" ? storeRoot.root : path.join(storeRoot.root, ...parentRel.split("/"));
    try {
      const entries = await fs.readdir(parentAbs);
      for (const name of entries) {
        const key = fold(name);
        const set = map.get(key) ?? new Set<string>();
        set.add(name);
        map.set(key, set);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    existingChildrenByParent.set(parentRel, map);
    return map;
  };
  for (const rel of [...allPlannedDirs, ...plannedFiles.keys()]) {
    const parts = rel.split("/");
    for (let i = 0; i < parts.length; i += 1) {
      const parentRel = parts.slice(0, i).join("/");
      const segment = parts[i]!;
      const existing = await loadExistingChildren(parentRel);
      const existingNames = existing.get(fold(segment));
      if (existingNames) {
        for (const existingName of existingNames) {
          if (existingName !== segment) {
            throw new ValidationError({ message: "case-insensitive collision with existing store path", path: rel });
          }
        }
      }
    }
  }
  for (const dirRel of allPlannedDirs) {
    const target = path.join(storeRoot.root, ...dirRel.split("/"));
    await storeRoot.assertContained(target);
    try {
      const st = await fs.lstat(target);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new ValidationError({ message: "Fleet skill destination parent is not a directory", path: target });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  for (const fileRel of plannedFiles.keys()) {
    const target = path.join(storeRoot.root, ...fileRel.split("/"));
    await storeRoot.assertContained(target);
    try {
      const st = await fs.lstat(target);
      if (st.isSymbolicLink() || !st.isFile()) throw new ValidationError({ message: "Fleet skill destination has an incompatible filesystem type", path: target });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  const foldedPlannedFiles = new Map<string, { rel: string; file: { bytes: Buffer; mode: number; private: boolean } }>(
    [...plannedFiles.entries()].map(([rel, file]) => [fold(rel), { rel, file }]),
  );
  const existingDirectory = async (candidate: string): Promise<boolean> => {
    await storeRoot.assertContained(candidate);
    try { const info = await fs.lstat(candidate); return info.isDirectory() && !info.isSymbolicLink(); } catch { return false; }
  };
  const willBeDirectory = async (relPosix: string): Promise<string | undefined> => {
    const parts = relPosix.split("/");
    for (let i = 0; i < parts.length; i += 1) {
      const prefix = parts.slice(0, i + 1).join("/");
      const staged = foldedPaths.get(fold(prefix));
      if (staged) {
        if (staged.kind === "file") {
          return undefined;
        }
        if (staged.rel !== prefix) {
          throw new ValidationError({ message: "staged Fleet path collides case-insensitively with skill path", path: staged.rel });
        }
      }
    }
    if (allPlannedDirs.has(relPosix)) {
      const target = path.join(storeRoot.root, ...parts);
      await storeRoot.assertContained(target);
      return relPosix;
    }
    let existsOnDisk = true;
    for (let i = 0; i < parts.length; i += 1) {
      const parentRel = parts.slice(0, i).join("/");
      const segment = parts[i]!;
      const existingNames = (await loadExistingChildren(parentRel)).get(fold(segment));
      if (!existingNames) { existsOnDisk = false; break; }
      if (!existingNames.has(segment) || existingNames.size > 1) {
        throw new ValidationError({ message: "existing store path collides case-insensitively with skill path", path: relPosix });
      }
    }
    if (!existsOnDisk) return undefined;
    const target = path.join(storeRoot.root, ...parts);
    if (await existingDirectory(target)) return relPosix;
    return undefined;
  };
  const validateVirtualSkillMd = async (dirRelPosix: string): Promise<void> => {
    const skillFileRel = `${dirRelPosix}/SKILL.md`;
    const fullSkillFile = path.join(storeRoot.root, ...skillFileRel.split("/"));
    const foldedPlanned = foldedPlannedFiles.get(fold(skillFileRel));
    if (foldedPlanned) {
      if (foldedPlanned.rel !== skillFileRel) {
        throw new ValidationError({ message: "staged Fleet skill file collides case-insensitively with SKILL.md", path: foldedPlanned.rel });
      }
      await storeRoot.assertContained(fullSkillFile);
      validateSkillFrontmatter(foldedPlanned.file.bytes.toString("utf8"), fullSkillFile);
      return;
    }
    const existingSkillNames = (await loadExistingChildren(dirRelPosix)).get(fold("SKILL.md"));
    if (!existingSkillNames?.has("SKILL.md") || existingSkillNames.size > 1) {
      throw new ValidationError({ message: "enabled Fleet skill is missing SKILL.md", path: fullSkillFile });
    }
    await storeRoot.assertContained(fullSkillFile);
    let stat;
    try { stat = await fs.lstat(fullSkillFile); }
    catch { throw new ValidationError({ message: "enabled Fleet skill is missing SKILL.md", path: fullSkillFile }); }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new ValidationError({ message: "enabled Fleet skill SKILL.md must be a regular file", path: fullSkillFile });
    }
    validateSkillFrontmatter(await fs.readFile(fullSkillFile, "utf8"), fullSkillFile);
  };

  // Validate every effectively enabled skill against the exact virtual resulting store matching resolveScope.
  const allSkillIds = new Set([...Object.keys(sharedConfig.skills ?? {}), ...Object.keys(machineConfig.skills ?? {})]);
  for (const id of allSkillIds) {
    const sharedEntry = sharedConfig.skills?.[id];
    const machineEntry = machineConfig.skills?.[id];
    const effectiveEnabled = machineEntry?.enabled ?? sharedEntry?.enabled ?? true;
    if (!effectiveEnabled) continue;
    const explicitPath = machineEntry?.path ?? sharedEntry?.path;
    let selectedRel: string | undefined;
    if (explicitPath !== undefined) {
      selectedRel = await willBeDirectory(explicitPath);
    } else {
      const machineRel = `machines/${machineId}/skills/${id}`;
      const sharedRel = `shared/skills/${id}`;
      selectedRel = (await willBeDirectory(machineRel)) ?? (await willBeDirectory(sharedRel));
    }
    if (!selectedRel) {
      throw new ValidationError({ message: "enabled Fleet skill source is missing", path: explicitPath ?? id });
    }
    await validateVirtualSkillMd(selectedRel);
  }

  await fs.mkdir(sharedTarget, { recursive: true });
  await atomicWriteFile(path.join(sharedTarget, "config.json"), canonicalJsonString(sharedConfig), 0o600);
  await fs.mkdir(machineTarget, { recursive: true });
  await atomicWriteFile(path.join(machineTarget, "config.json"), canonicalJsonString(machineConfig), 0o600);
  for (const dirRel of [...allPlannedDirs].sort()) {
    await fs.mkdir(path.join(storeRoot.root, ...dirRel.split("/")), { recursive: true });
  }
  for (const [fileRel, file] of [...plannedFiles.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const target = path.join(storeRoot.root, ...fileRel.split("/"));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await atomicWriteFile(target, file.bytes, file.mode);
  }
  for (const dirPath of [...migratedDirs].sort()) migrated.push(dirPath);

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
