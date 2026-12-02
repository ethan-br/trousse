import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { StorageError, ValidationError } from "./errors";
import { ID_PATTERN } from "./schema";

/* -------------------------------------------------------------------------- */
/* Path safety                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Resolves a path to its canonical form, including symlinked ancestors.
 *
 * Non-existent trailing segments are preserved: the nearest existing ancestor
 * is canonicalized and the remaining segments are appended. This is what makes
 * macOS `/var` -> `/private/var` and `/tmp` -> `/private/tmp` work: the caller
 * may pass either spelling and still get a stable answer.
 */
export const canonicalizePath = async (input: string): Promise<string> => {
  const resolved = path.resolve(input);
  const missing: string[] = [];
  let current = resolved;

  for (;;) {
    try {
      const real = await fs.realpath(current);
      return path.join(real, ...missing.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...missing.reverse());
      missing.push(path.basename(current));
      current = parent;
    }
  }
};

/**
 * A configured managed root plus its canonical spelling. The configured
 * spelling is used to build paths (so callers keep the macOS `/var` alias they
 * passed in) while the canonical root anchors every containment walk.
 */
export interface ContainedRoot {
  /** Absolute configured root, without resolving symlinked ancestors. */
  readonly root: string;
  /** Fully canonical root used to walk and validate descendants. */
  readonly canonicalRoot: string;
  readonly assertContained: (target: string) => Promise<void>;
}

const escapesRoot = (relative: string): boolean =>
  relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);

const linkError = (target: string, linkPath: string): StorageError =>
  new StorageError({
    message: `managed path contains a symbolic link or junction: ${linkPath}`,
    path: target,
  });

const splitAlternateRoot = async (
  canonicalRoot: string,
  resolvedTarget: string,
): Promise<string | null> => {
  const directCanonical = path.relative(canonicalRoot, resolvedTarget);
  if (!escapesRoot(directCanonical)) return directCanonical;

  // Walk prefixes top-down so we match the outermost alias of `canonicalRoot`
  // and keep all descendant segments raw for the `lstat` symlink check.
  const parsed = path.parse(resolvedTarget);
  const rest = resolvedTarget.slice(parsed.root.length);
  const segments = rest === "" ? [] : rest.split(path.sep).filter((segment) => segment !== "");

  let prefix = parsed.root;
  try {
    if ((await canonicalizePath(prefix)) === canonicalRoot) {
      return segments.join(path.sep);
    }
  } catch {
    // Continue checking deeper prefixes.
  }

  for (let index = 0; index < segments.length; index += 1) {
    prefix = path.join(prefix, segments[index]!);
    let canonicalPrefix: string;
    try {
      canonicalPrefix = await canonicalizePath(prefix);
    } catch {
      return null;
    }
    if (canonicalPrefix === canonicalRoot) {
      return segments.slice(index + 1).join(path.sep);
    }
  }

  return null;
};

/**
 * Walks every segment from the canonical root down to `target` with `lstat`,
 * rejecting symlinks and junctions (including dangling ones) before any caller
 * opens or walks the path. Symlinked ancestors *above* the configured root are
 * tolerated because the root itself was canonicalized first; this is what keeps
 * macOS `/var` -> `/private/var` working.
 */
const assertDescendant = async (
  canonicalRoot: string,
  configuredRoot: string,
  target: string,
): Promise<void> => {
  const resolvedTarget = path.resolve(target);
  let relative = path.relative(configuredRoot, resolvedTarget);
  if (escapesRoot(relative)) {
    // The target may be spelled through an alias of the root itself (macOS
    // `/var` -> `/private/var`). Resolve the alias only at the root boundary so
    // descendant links inside the store stay intact for the `lstat` walk below.
    const alternate = await splitAlternateRoot(canonicalRoot, resolvedTarget);
    if (alternate === null || escapesRoot(alternate)) {
      throw new StorageError({ message: `path escapes managed root: ${target}`, path: target });
    }
    relative = alternate;
  }

  if (relative === "") return;

  let current = canonicalRoot;
  for (const segment of relative.split(path.sep)) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new StorageError({ message: `path escapes managed root: ${target}`, path: target });
    }
    current = path.join(current, segment);

    let stats;
    try {
      stats = await fs.lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw new StorageError({ message: "failed to inspect managed path", path: current, cause: error });
    }

    if (stats.isSymbolicLink()) throw linkError(target, current);
  }
};

/**
 * Canonicalizes a configured root once. Public entry points reuse the returned
 * guard for every descendant check instead of canonicalizing each path again.
 */
export const containRoot = async (root: string): Promise<ContainedRoot> => {
  const configuredRoot = path.resolve(root);
  const canonicalRoot = await canonicalizePath(configuredRoot);
  return {
    root: configuredRoot,
    canonicalRoot,
    assertContained: (target: string) => assertDescendant(canonicalRoot, configuredRoot, target),
  };
};

/**
 * Ensures `target` resolves inside `root`, rejecting `..` traversal, symlink
 * escapes and links at any intermediate segment. Existing symlinked parents
 * above the root (macOS temporary directories, for example) are tolerated.
 */
export const assertWithinRoot = async (root: string, target: string): Promise<void> => {
  const guard = await containRoot(root);
  await guard.assertContained(target);
};

/* -------------------------------------------------------------------------- */
/* Canonical JSON and hashing                                                 */
/* -------------------------------------------------------------------------- */

const canonicalize = (value: unknown): string => {
  if (value === null) return "null";

  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new ValidationError({ message: "cannot canonicalize a non-finite number" });
      }
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((entry) => canonicalize(entry)).join(",")}]`;
      }
      const record = value as Readonly<Record<string, unknown>>;
      const fields = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort();
      return `{${fields
        .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`)
        .join(",")}}`;
    }
    default:
      throw new ValidationError({ message: `cannot canonicalize a ${typeof value} value` });
  }
};

/**
 * Deterministic JSON: recursively sorted object keys, stable separators and a
 * trailing newline. Suitable for content addressing.
 */
export const canonicalJsonString = (value: unknown): string => {
  if (value === undefined) {
    throw new ValidationError({ message: "cannot canonicalize undefined" });
  }
  return `${canonicalize(value)}\n`;
};

export const canonicalJsonBytes = (value: unknown): Uint8Array =>
  new TextEncoder().encode(canonicalJsonString(value));

export const sha256Hex = (input: string | Uint8Array): string =>
  createHash("sha256").update(input).digest("hex");

/* -------------------------------------------------------------------------- */
/* Snapshots                                                                  */
/* -------------------------------------------------------------------------- */

export interface FileSnapshot {
  readonly sha256: string;
  readonly mode: number;
  readonly bytes: string;
}

export type PathSnapshot =
  | ({ readonly kind: "file" } & FileSnapshot)
  | {
      readonly kind: "dir";
      readonly files: Readonly<Record<string, FileSnapshot>>;
      readonly dirs: readonly string[];
      readonly mode?: number;
      readonly dirModes?: Readonly<Record<string, number>>;
    };

const fileSnapshot = async (filePath: string): Promise<FileSnapshot> => {
  const stats = await fs.lstat(filePath);
  if (stats.isSymbolicLink()) {
    throw new StorageError({ message: "symbolic links are not allowed in managed trees", path: filePath });
  }
  if (!stats.isFile()) {
    throw new StorageError({ message: "not a regular file", path: filePath });
  }
  const bytes = await fs.readFile(filePath);
  return {
    sha256: sha256Hex(bytes),
    mode: stats.mode & 0o777,
    bytes: Buffer.from(bytes).toString("base64"),
  };
};

const walkDirectory = async (
  root: string,
  relative: string,
  files: Record<string, FileSnapshot>,
  dirs: string[],
  dirModes: Record<string, number>,
): Promise<void> => {
  const current = relative === "" ? root : path.join(root, ...relative.split("/"));
  const entries = await fs.readdir(current, { withFileTypes: true });
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  for (const entry of entries) {
    const entryRelative = relative === "" ? entry.name : `${relative}/${entry.name}`;
    const entryPath = path.join(current, entry.name);

    if (entry.isSymbolicLink()) {
      throw new StorageError({ message: "symbolic links are not allowed in managed trees", path: entryPath });
    }
    if (entry.isDirectory()) {
      dirs.push(entryRelative);
      Object.defineProperty(dirModes, entryRelative, {
        value: (await fs.lstat(entryPath)).mode & 0o777,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      await walkDirectory(root, entryRelative, files, dirs, dirModes);
      continue;
    }
    if (entry.isFile()) {
      Object.defineProperty(files, entryRelative, {
        value: await fileSnapshot(entryPath),
        enumerable: true,
        writable: true,
        configurable: true,
      });
      continue;
    }
    throw new StorageError({ message: "unsupported file type in managed tree", path: entryPath });
  }
};

/**
 * Captures a file or directory tree. Returns `null` when the path is absent.
 * Symlinks anywhere in a tree are rejected rather than followed.
 */
export const snapshotPath = async (targetPath: string): Promise<PathSnapshot | null> => {
  let stats;
  try {
    stats = await fs.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new StorageError({ message: "failed to inspect path", path: targetPath, cause: error });
  }

  try {
    if (stats.isSymbolicLink()) {
      throw new StorageError({ message: "symbolic links are not allowed in managed trees", path: targetPath });
    }
    if (stats.isFile()) {
      return { kind: "file", ...(await fileSnapshot(targetPath)) };
    }
    if (stats.isDirectory()) {
      const files = Object.create(null) as Record<string, FileSnapshot>;
      const dirs: string[] = [];
      const dirModes = Object.create(null) as Record<string, number>;
      await walkDirectory(targetPath, "", files, dirs, dirModes);
      return { kind: "dir", files, dirs, mode: stats.mode & 0o777, dirModes };
    }
    throw new StorageError({ message: "unsupported file type", path: targetPath });
  } catch (error) {
    throw error instanceof StorageError
      ? error
      : new StorageError({ message: "failed to snapshot path", path: targetPath, cause: error });
  }
};

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WINDOWS_RESERVED_CHARS = /[<>:"/\\|?*]/;
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i;

/**
 * Snapshot keys must be portable relative paths: forward slashes only, no empty
 * or dot segments, no Windows reserved characters/device names/trailing dots or
 * spaces, and no control characters. This is deliberately stricter than either
 * POSIX or Windows so a snapshot created on one platform cannot escape or fail
 * after destination deletion on another.
 */
export const isPortableRelativePath = (value: string): boolean => {
  if (value.length === 0) return false;
  if (value.includes("\\") || value.includes(":") || CONTROL_CHARS.test(value)) return false;
  if (value.startsWith("/") || value.endsWith("/")) return false;
  for (const segment of value.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return false;
    if (WINDOWS_RESERVED_CHARS.test(segment)) return false;
    if (segment.endsWith(".") || segment.endsWith(" ")) return false;
    if (WINDOWS_RESERVED_NAME.test(segment)) return false;
  }
  return true;
};

const validateSnapshotEntry = (key: string, kind: string): void => {
  if (!isPortableRelativePath(key)) {
    throw new StorageError({ message: `unsafe ${kind} path in snapshot: ${key}`, path: key });
  }
};

/**
 * Validates every snapshot key (case-insensitively, so Windows and macOS
 * aliases cannot collide) before the destination is touched.
 */
const validateSnapshotTree = (snapshot: Extract<PathSnapshot, { kind: "dir" }>): void => {
  const seen = new Map<string, { readonly kind: "dir" | "file"; readonly key: string }>();

  const register = (key: string, kind: "dir" | "file"): void => {
    validateSnapshotEntry(key, kind);
    const normalized = key.toLowerCase();
    const previous = seen.get(normalized);
    if (previous !== undefined) {
      throw new StorageError({
        message: `snapshot ${kind} path collides with ${previous.kind} ${previous.key}: ${key}`,
        path: key,
      });
    }
    seen.set(normalized, { kind, key });
  };

  for (const dir of snapshot.dirs) register(dir, "dir");
  for (const file of Object.keys(snapshot.files)) register(file, "file");
  if (snapshot.dirModes !== undefined) {
    for (const key of Object.keys(snapshot.dirModes)) {
      const mode = snapshot.dirModes[key];
      if (!isPortableRelativePath(key) || !snapshot.dirs.includes(key) || typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777) {
        throw new StorageError({ message: `unsafe directory mode path in snapshot: ${key}`, path: key });
      }
    }
  }

  // A file cannot also be an ancestor directory of another entry.
  for (const [normalized, entry] of seen) {
    const segments = normalized.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      const parent = seen.get(segments.slice(0, index).join("/"));
      if (parent?.kind === "file") {
        throw new StorageError({
          message: `snapshot ${entry.kind} path ${entry.key} is nested under file ${parent.key}`,
          path: entry.key,
        });
      }
    }
  }
};

const makeWritableForRemoval = async (targetPath: string): Promise<void> => {
  if (process.platform === "win32") return;
  let stats;
  try {
    stats = await fs.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) return;
  const currentMode = stats.mode & 0o777;
  if ((currentMode & 0o700) !== 0o700) {
    await fs.chmod(targetPath, currentMode | 0o700);
  }
  const entries = await fs.readdir(targetPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await makeWritableForRemoval(path.join(targetPath, entry.name));
    }
  }
};

const removeIfPresent = async (targetPath: string): Promise<void> => {
  try {
    await makeWritableForRemoval(targetPath);
    await fs.rm(targetPath, { recursive: true, force: true });
  } catch (error) {
    throw new StorageError({ message: "failed to remove path", path: targetPath, cause: error });
  }
};

/**
 * Restores a snapshot. A `null` snapshot means "this path must not exist", so
 * any current file or directory at `targetPath` is removed. Directory
 * snapshots are validated in full before the destination is modified.
 */
export const restoreSnapshot = async (targetPath: string, snapshot: PathSnapshot | null): Promise<void> => {
  if (snapshot === null) {
    await removeIfPresent(targetPath);
    return;
  }

  if (snapshot.kind === "file") {
    let currentIsDirectory = false;
    try { currentIsDirectory = (await fs.lstat(targetPath)).isDirectory(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (currentIsDirectory) await removeIfPresent(targetPath);
    await atomicWriteFile(targetPath, Buffer.from(snapshot.bytes, "base64"), snapshot.mode);
    return;
  }

  validateSnapshotTree(snapshot);
  const parent = path.dirname(targetPath);
  const staged = path.join(parent, `.${path.basename(targetPath)}-${randomUUID()}.restore`);
  const displaced = path.join(parent, `.${path.basename(targetPath)}-${randomUUID()}.old`);

  try {
    await fs.mkdir(staged, { recursive: true });
    for (const dir of snapshot.dirs) {
      await fs.mkdir(path.join(staged, ...dir.split("/")), { recursive: true });
    }
    for (const [relative, file] of Object.entries(snapshot.files)) {
      await atomicWriteFile(
        path.join(staged, ...relative.split("/")),
        Buffer.from(file.bytes, "base64"),
        file.mode,
      );
    }
    if (process.platform !== "win32") {
      const directories = [...snapshot.dirs].sort((left, right) => right.split("/").length - left.split("/").length);
      for (const dir of directories) {
        const mode = snapshot.dirModes?.[dir];
        if (typeof mode === "number") await fs.chmod(path.join(staged, ...dir.split("/")), mode);
      }
      if (typeof snapshot.mode === "number") await fs.chmod(staged, snapshot.mode);
    }
    try { await fs.rename(targetPath, displaced); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    try { await fs.rename(staged, targetPath); }
    catch (error) {
      try { await fs.rename(displaced, targetPath); } catch { /* Preserve the staged recovery data for manual retry. */ }
      throw error;
    }
    await removeIfPresent(displaced);
  } catch (error) {
    await removeIfPresent(staged).catch(() => undefined);
    throw error instanceof StorageError
      ? error
      : new StorageError({ message: "failed to restore directory snapshot", path: targetPath, cause: error });
  }
};

/* -------------------------------------------------------------------------- */
/* Atomic writes                                                              */
/* -------------------------------------------------------------------------- */

const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const DEFAULT_RENAME_DELAYS_MS: readonly number[] = [10, 25, 50];

export interface AtomicWriteOptions {
  /** Injectable rename for tests and fault injection. */
  readonly rename?: (temporaryPath: string, targetPath: string) => Promise<void>;
  /** Backoff between transient rename retries. Empty disables retrying. */
  readonly retryDelaysMs?: readonly number[];
}

const renameWithRetry = async (
  temporaryPath: string,
  targetPath: string,
  rename: (from: string, to: string) => Promise<void>,
  delays: readonly number[],
): Promise<void> => {
  let attempt = 0;
  for (;;) {
    try {
      await rename(temporaryPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!TRANSIENT_RENAME_CODES.has(code) || attempt >= delays.length) throw error;
      const delay = delays[attempt]!;
      attempt += 1;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
};

/**
 * Writes through a sibling temporary file and renames into place, so readers
 * never observe a partially written file. The temporary file is created
 * exclusively with `0600` before any bytes are written, then widened to the
 * requested mode just before the rename. Replacement never unlinks the
 * destination: if the rename cannot complete, the old bytes remain in place.
 * POSIX modes are not applied on Windows, where `chmod` has no meaningful
 * equivalent.
 */
export const atomicWriteFile = async (
  targetPath: string,
  content: string | Uint8Array,
  mode = 0o644,
  options: AtomicWriteOptions = {},
): Promise<void> => {
  const directory = path.dirname(targetPath);
  const temporaryPath = path.join(directory, `.${path.basename(targetPath)}.${randomUUID()}.tmp`);

  try {
    await fs.mkdir(directory, { recursive: true });
    const handle = await fs.open(
      temporaryPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    try {
      await handle.writeFile(content);
      await handle.sync();
      if (process.platform !== "win32") {
        await handle.chmod(mode);
      }
    } finally {
      await handle.close();
    }

    await renameWithRetry(
      temporaryPath,
      targetPath,
      options.rename ?? fs.rename,
      options.retryDelaysMs ?? DEFAULT_RENAME_DELAYS_MS,
    );
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw new StorageError({ message: "failed to write file atomically", path: targetPath, cause: error });
  }
};

/* -------------------------------------------------------------------------- */
/* Store revisions and sync conflicts                                         */
/* -------------------------------------------------------------------------- */

const IGNORED_DIRECTORIES = new Set([".git", "node_modules"]);

/**
 * Only unambiguous sync-engine markers that are 100% host-independent.
 * Ordinary assets such as `chapter 2.md` or `plan - Copy.md` stay in the
 * revision; device-suffixed OneDrive duplicates (e.g. `notes-OFFICE-LAPTOP.md`)
 * are corroborated against sibling files and store-configured machine names.
 */
const SYNC_CONFLICT_PATTERNS: readonly RegExp[] = [
  /\.sync-conflict-\d{8}-\d{6}[^/]*$/i, // Syncthing
  /\([^)]*conflicted copy[^)]*\)/i, // Dropbox / Nextcloud / ownCloud
  /\(conflicted copy \d{4}-\d{2}-\d{2}/i, // Nextcloud / ownCloud
  /^copy of /i, // OneDrive "Copy of ..." duplicate
  /-conflict-/i, // OneDrive conflict marker
];

const ONEDRIVE_DEFAULT_HOST_SUFFIX = /^(?:DESKTOP|LAPTOP|WIN)-[A-Z0-9]{4,}$/i;

export const isSyncConflictName = (name: string): boolean =>
  SYNC_CONFLICT_PATTERNS.some((pattern) => pattern.test(name));

const isOneDriveSiblingConflict = (
  name: string,
  siblingNamesLower: ReadonlySet<string>,
  configuredMachinesLower: ReadonlySet<string>,
): boolean => {
  const ext = path.extname(name);
  const stem = ext === "" ? name : name.slice(0, -ext.length);
  const extLower = ext.toLowerCase();

  for (let dash = stem.indexOf("-"); dash !== -1; dash = stem.indexOf("-", dash + 1)) {
    const baseStem = stem.slice(0, dash);
    const suffix = stem.slice(dash + 1);
    if (baseStem === "" || suffix === "") continue;
    if (!siblingNamesLower.has(`${baseStem.toLowerCase()}${extLower}`)) {
      continue;
    }

    if (configuredMachinesLower.has(suffix.toLowerCase())) {
      return true;
    }

    // Standard Windows default hostnames appended by OneDrive (`DESKTOP-XXXX`,
    // `LAPTOP-XXXX`, `WIN-XXXX`). Narrow enough that ordinary uppercase assets
    // like `SKILL-FAQ.md` beside `SKILL.md` are never excluded from revisions.
    if (ONEDRIVE_DEFAULT_HOST_SUFFIX.test(suffix)) {
      return true;
    }
  }

  return false;
};

const listConfiguredMachines = async (guard: ContainedRoot): Promise<ReadonlySet<string>> => {
  const machinesDir = path.join(guard.root, "machines");
  const result = new Set<string>();
  try {
    await guard.assertContained(machinesDir);
    const entries = await fs.readdir(machinesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && ID_PATTERN.test(entry.name)) {
        result.add(entry.name.toLowerCase());
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw error;
  }
  return result;
};

const collectFiles = async (
  guard: ContainedRoot,
  root: string,
  options: { readonly skipConflicts: boolean; readonly configuredMachinesLower: ReadonlySet<string> },
): Promise<{ readonly files: string[]; readonly conflicts: string[] }> => {
  const files: string[] = [];
  const conflicts: string[] = [];
  await guard.assertContained(root);

  const walk = async (directory: string, relative: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new StorageError({ message: "failed to read directory", path: directory, cause: error });
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

    const siblingFilesLower = new Set(
      entries.filter((entry) => entry.isFile()).map((entry) => entry.name.toLowerCase()),
    );

    for (const entry of entries) {
      if (IGNORED_DIRECTORIES.has(entry.name)) continue;
      const entryRelative = relative === "" ? entry.name : `${relative}/${entry.name}`;
      const entryPath = path.join(directory, entry.name);
      await guard.assertContained(entryPath);

      if (entry.isDirectory()) {
        await walk(entryPath, entryRelative);
        continue;
      }
      if (!entry.isFile()) continue;

      const conflict =
        isSyncConflictName(entry.name) ||
        isOneDriveSiblingConflict(entry.name, siblingFilesLower, options.configuredMachinesLower);
      if (conflict) {
        conflicts.push(entryRelative);
        if (options.skipConflicts) continue;
      }
      files.push(entryRelative);
    }
  };

  await walk(root, "");
  return { files, conflicts };
};

/**
 * Deterministic revision over the shared layer and either every configured
 * machine layer or one selected machine layer. Git metadata and sync conflict
 * copies never influence the result.
 */
export const computeStoreRevision = async (storeRoot: string, machineId?: string): Promise<string> => {
  if (machineId !== undefined && !ID_PATTERN.test(machineId)) {
    throw new ValidationError({ message: `invalid machine id: ${machineId}` });
  }

  const guard = await containRoot(storeRoot);
  const configuredMachinesLower = await listConfiguredMachines(guard);
  const scopes = machineId === undefined ? ["shared", ...[...configuredMachinesLower].sort().map((id) => `machines/${id}`)] : ["shared", `machines/${machineId}`];
  const hash = createHash("sha256");

  for (const scope of scopes) {
    const scopeRoot = path.join(guard.root, ...scope.split("/"));
    const { files } = await collectFiles(guard, scopeRoot, {
      skipConflicts: true,
      configuredMachinesLower,
    });
    for (const relative of files) {
      const absolute = path.join(scopeRoot, ...relative.split("/"));
      await guard.assertContained(absolute);
      let bytes: Uint8Array;
      try {
        bytes = await fs.readFile(absolute);
      } catch (error) {
        throw new StorageError({ message: "failed to read file for revision", path: absolute, cause: error });
      }
      hash.update(scope);
      hash.update("\0");
      hash.update(relative);
      hash.update("\0");
      hash.update(sha256Hex(bytes));
      hash.update("\n");
    }
    hash.update(`scope:${scope}\0`);
  }

  return hash.digest("hex");
};

/**
 * Finds files created by Syncthing, Dropbox or OneDrive when they could not
 * reconcile conflicting edits. `apply` refuses to run while these exist.
 */
export const detectSyncConflicts = async (storeRoot: string): Promise<readonly string[]> => {
  const guard = await containRoot(storeRoot);
  const configuredMachinesLower = await listConfiguredMachines(guard);
  const { conflicts } = await collectFiles(guard, guard.root, {
    skipConflicts: false,
    configuredMachinesLower,
  });
  return conflicts.sort();
};
