import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { StorageError, ValidationError } from "./errors";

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

const isWithinCanonical = (root: string, target: string): boolean =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);

/**
 * Ensures `target` resolves inside `root`, rejecting `..` traversal and symlink
 * escapes. Both paths are canonicalized first, so existing symlinked parents
 * (macOS temporary directories, for example) are tolerated.
 */
export const assertWithinRoot = async (root: string, target: string): Promise<void> => {
  const canonicalRoot = await canonicalizePath(root);
  const canonicalTarget = await canonicalizePath(target);
  if (!isWithinCanonical(canonicalRoot, canonicalTarget)) {
    throw new StorageError({
      message: `path escapes managed root: ${target}`,
      path: target,
    });
  }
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
      await walkDirectory(root, entryRelative, files, dirs);
      continue;
    }
    if (entry.isFile()) {
      files[entryRelative] = await fileSnapshot(entryPath);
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
      const files: Record<string, FileSnapshot> = {};
      const dirs: string[] = [];
      await walkDirectory(targetPath, "", files, dirs);
      return { kind: "dir", files, dirs };
    }
    throw new StorageError({ message: "unsupported file type", path: targetPath });
  } catch (error) {
    throw error instanceof StorageError
      ? error
      : new StorageError({ message: "failed to snapshot path", path: targetPath, cause: error });
  }
};

const removeIfPresent = async (targetPath: string): Promise<void> => {
  try {
    await fs.rm(targetPath, { recursive: true, force: true });
  } catch (error) {
    throw new StorageError({ message: "failed to remove path", path: targetPath, cause: error });
  }
};

/**
 * Restores a snapshot. A `null` snapshot means "this path must not exist", so
 * any current file or directory at `targetPath` is removed.
 */
export const restoreSnapshot = async (targetPath: string, snapshot: PathSnapshot | null): Promise<void> => {
  if (snapshot === null) {
    await removeIfPresent(targetPath);
    return;
  }

  await removeIfPresent(targetPath);

  if (snapshot.kind === "file") {
    await atomicWriteFile(targetPath, Buffer.from(snapshot.bytes, "base64"), snapshot.mode);
    return;
  }

  try {
    await fs.mkdir(targetPath, { recursive: true });
    for (const dir of snapshot.dirs) {
      await fs.mkdir(path.join(targetPath, ...dir.split("/")), { recursive: true });
    }
    for (const [relative, file] of Object.entries(snapshot.files)) {
      await atomicWriteFile(
        path.join(targetPath, ...relative.split("/")),
        Buffer.from(file.bytes, "base64"),
        file.mode,
      );
    }
  } catch (error) {
    throw error instanceof StorageError
      ? error
      : new StorageError({ message: "failed to restore directory snapshot", path: targetPath, cause: error });
  }
};

/* -------------------------------------------------------------------------- */
/* Atomic writes                                                              */
/* -------------------------------------------------------------------------- */

const renameOverExisting = async (temporaryPath: string, targetPath: string): Promise<void> => {
  try {
    await fs.rename(temporaryPath, targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EEXIST" || code === "EPERM" || code === "EACCES")) {
      await fs.rm(targetPath, { force: true });
      await fs.rename(temporaryPath, targetPath);
      return;
    }
    throw error;
  }
};

/**
 * Writes through a sibling temporary file and renames into place, so readers
 * never observe a partially written file. POSIX modes are not applied on
 * Windows, where `chmod` has no meaningful equivalent.
 */
export const atomicWriteFile = async (
  targetPath: string,
  content: string | Uint8Array,
  mode = 0o644,
): Promise<void> => {
  const directory = path.dirname(targetPath);
  const temporaryPath = path.join(directory, `.${path.basename(targetPath)}.${randomUUID()}.tmp`);

  try {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(temporaryPath, content);
    if (process.platform !== "win32") {
      await fs.chmod(temporaryPath, mode);
    }
    await renameOverExisting(temporaryPath, targetPath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw new StorageError({ message: "failed to write file atomically", path: targetPath, cause: error });
  }
};

/* -------------------------------------------------------------------------- */
/* Store revisions and sync conflicts                                         */
/* -------------------------------------------------------------------------- */

const IGNORED_DIRECTORIES = new Set([".git", "node_modules"]);

const SYNC_CONFLICT_PATTERNS: readonly RegExp[] = [
  /\.sync-conflict-[^/]*$/i, // Syncthing
  /conflicted copy/i, // Dropbox
  /- copy(?: \(\d+\))?(?:\.[^./]+)?$/i, // OneDrive
  / \d+\.[^./]+$/, // iCloud duplicate
];

export const isSyncConflictName = (name: string): boolean =>
  SYNC_CONFLICT_PATTERNS.some((pattern) => pattern.test(name));

const collectFiles = async (
  root: string,
  options: { readonly skipConflicts: boolean },
): Promise<string[]> => {
  const files: string[] = [];

  const walk = async (directory: string, relative: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new StorageError({ message: "failed to read directory", path: directory, cause: error });
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

    for (const entry of entries) {
      if (IGNORED_DIRECTORIES.has(entry.name) || entry.isSymbolicLink()) continue;
      const entryRelative = relative === "" ? entry.name : `${relative}/${entry.name}`;
      const entryPath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        await walk(entryPath, entryRelative);
        continue;
      }
      if (!entry.isFile()) continue;
      if (options.skipConflicts && isSyncConflictName(entry.name)) continue;
      files.push(entryRelative);
    }
  };

  await walk(root, "");
  return files;
};

/**
 * Deterministic revision over the shared layer and, optionally, one machine
 * layer. Git metadata and sync conflict copies never influence the result.
 */
export const computeStoreRevision = async (storeRoot: string, machineId?: string): Promise<string> => {
  const scopes = machineId === undefined ? ["shared"] : ["shared", `machines/${machineId}`];
  const hash = createHash("sha256");

  for (const scope of scopes) {
    const scopeRoot = path.join(storeRoot, ...scope.split("/"));
    const files = await collectFiles(scopeRoot, { skipConflicts: true });
    for (const relative of files) {
      const absolute = path.join(scopeRoot, ...relative.split("/"));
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
 * Finds files created by Syncthing, Dropbox, iCloud or OneDrive when they could
 * not reconcile conflicting edits. `apply` refuses to run while these exist.
 */
export const detectSyncConflicts = async (storeRoot: string): Promise<readonly string[]> => {
  const files = await collectFiles(storeRoot, { skipConflicts: false });
  return files.filter((relative) => isSyncConflictName(path.basename(relative))).sort();
};
