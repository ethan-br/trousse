import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { StorageError, ValidationError } from "../src/errors";
import type { FileSnapshot, PathSnapshot } from "../src/storage";
import {
  assertWithinRoot,
  atomicWriteFile,
  canonicalJsonBytes,
  canonicalJsonString,
  computeStoreRevision,
  detectSyncConflicts,
  isPortableRelativePath,
  isSyncConflictName,
  restoreSnapshot,
  sha256Hex,
  snapshotPath,
} from "../src/storage";
import { canCreateSymlinks, createDirectoryLink, withTempDir, writeTextFile } from "./helpers";

const symlinks = await canCreateSymlinks();

describe("canonical JSON", () => {
  test("sorts keys recursively and keeps array order", () => {
    const value = { b: 1, a: { d: 2, c: [1, { z: 1, y: 2 }] } };
    expect(canonicalJsonString(value)).toBe('{"a":{"c":[1,{"y":2,"z":1}],"d":2},"b":1}\n');
  });

  test("is stable across key insertion order", () => {
    const left = canonicalJsonBytes({ alpha: 1, beta: { gamma: true, delta: null } });
    const right = canonicalJsonBytes({ beta: { delta: null, gamma: true }, alpha: 1 });
    expect(sha256Hex(left)).toBe(sha256Hex(right));
  });

  test("drops undefined object fields and rejects unsupported values", () => {
    expect(canonicalJsonString({ a: 1, b: undefined })).toBe('{"a":1}\n');
    expect(() => canonicalJsonString(undefined)).toThrow();
    expect(() => canonicalJsonString({ a: Number.NaN })).toThrow();
    expect(() => canonicalJsonString({ a: 1n })).toThrow();
  });

  test("hashes with sha256", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("atomic writes", () => {
  test("creates parents, replaces content and leaves no temporary files", async () => {
    await withTempDir(async (directory) => {
      const target = path.join(directory, "nested", "deep", "config.json");
      await atomicWriteFile(target, "first", 0o600);
      expect(await fs.readFile(target, "utf8")).toBe("first");

      if (process.platform !== "win32") {
        expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
      }

      await atomicWriteFile(target, "second");
      expect(await fs.readFile(target, "utf8")).toBe("second");

      const siblings = await fs.readdir(path.dirname(target));
      expect(siblings.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    });
  });

  test.skipIf(process.platform === "win32")("creates the temporary file with private permissions", async () => {
    await withTempDir(async (directory) => {
      const target = path.join(directory, "secret.json");
      const previousUmask = process.umask(0);
      let temporaryMode = -1;

      try {
        await atomicWriteFile(target, "secret", 0o600, {
          rename: async (temporaryPath, targetPath) => {
            temporaryMode = (await fs.stat(temporaryPath)).mode & 0o777;
            await fs.rename(temporaryPath, targetPath);
          },
        });
      } finally {
        process.umask(previousUmask);
      }

      expect(temporaryMode).toBe(0o600);
      expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
    });
  });

  test.skipIf(process.platform === "win32")("enforces 0600 final mode even under a restrictive umask", async () => {
    await withTempDir(async (directory) => {
      const target = path.join(directory, "strict.json");
      const previousUmask = process.umask(0o200);
      try {
        await atomicWriteFile(target, "secret", 0o600);
      } finally {
        process.umask(previousUmask);
      }
      expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
    });
  });

  test("keeps the original bytes when replacement fails", async () => {
    await withTempDir(async (directory) => {
      const target = path.join(directory, "locked.json");
      await atomicWriteFile(target, "original", 0o600);

      const rename = async (): Promise<void> => {
        const error = new Error("replacement blocked") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      };

      await expect(
        atomicWriteFile(target, "replacement", 0o644, { rename, retryDelaysMs: [] }),
      ).rejects.toBeInstanceOf(StorageError);

      expect(await fs.readFile(target, "utf8")).toBe("original");
      const siblings = await fs.readdir(directory);
      expect(siblings.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    });
  });

  test("retries transient replacement errors without unlinking the destination", async () => {
    await withTempDir(async (directory) => {
      const target = path.join(directory, "retry.json");
      await atomicWriteFile(target, "old", 0o600);

      let attempts = 0;
      const observed: string[] = [];
      const rename = async (temporaryPath: string, targetPath: string): Promise<void> => {
        attempts += 1;
        observed.push(await fs.readFile(targetPath, "utf8"));
        if (attempts < 3) {
          const error = new Error("busy") as NodeJS.ErrnoException;
          error.code = "EBUSY";
          throw error;
        }
        await fs.rename(temporaryPath, targetPath);
      };

      await atomicWriteFile(target, "new", 0o600, { rename, retryDelaysMs: [0, 0, 0] });
      expect(attempts).toBe(3);
      expect(observed).toEqual(["old", "old", "old"]);
      expect(await fs.readFile(target, "utf8")).toBe("new");
    });
  });
});

describe("snapshots", () => {
  test("returns null for a missing path and restore removes an existing path", async () => {
    await withTempDir(async (directory) => {
      const target = path.join(directory, "missing.json");
      expect(await snapshotPath(target)).toBeNull();

      await atomicWriteFile(target, "present");
      await restoreSnapshot(target, null);
      expect(await snapshotPath(target)).toBeNull();
    });
  });

  test("restores a single file including its mode", async () => {
    await withTempDir(async (directory) => {
      const target = path.join(directory, "skill.md");
      await atomicWriteFile(target, "version one", 0o640);
      const snapshot = await snapshotPath(target);

      await atomicWriteFile(target, "version two", 0o644);
      await restoreSnapshot(target, snapshot);

      expect(await fs.readFile(target, "utf8")).toBe("version one");
      if (process.platform !== "win32") {
        expect((await fs.stat(target)).mode & 0o777).toBe(0o640);
      }
    });
  });

  test("restores nested trees, binary files and empty directories", async () => {
    await withTempDir(async (directory) => {
      const target = path.join(directory, "skills", "writing");
      const bytes = Uint8Array.from([0, 1, 2, 250, 251, 252]);

      await fs.mkdir(path.join(target, "templates"), { recursive: true });
      await fs.mkdir(path.join(target, "empty"), { recursive: true });
      await writeTextFile(path.join(target, "SKILL.md"), "---\nname: writing\ndescription: prose\n---\n");
      await writeTextFile(path.join(target, "templates", "post.md"), "# Post\n");
      await fs.writeFile(path.join(target, "logo.bin"), bytes);

      const snapshot = await snapshotPath(target);
      expect(snapshot?.kind).toBe("dir");

      await fs.rm(target, { recursive: true, force: true });
      await restoreSnapshot(target, snapshot);

      expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toContain("name: writing");
      expect(await fs.readFile(path.join(target, "templates", "post.md"), "utf8")).toBe("# Post\n");
      expect(new Uint8Array(await fs.readFile(path.join(target, "logo.bin")))).toEqual(bytes);
      expect((await fs.stat(path.join(target, "empty"))).isDirectory()).toBe(true);
    });
  });

  test("restores directory modes after the tree is populated", async () => {
    if (process.platform === "win32") return;
    await withTempDir(async (directory) => {
      const target = path.join(directory, "skill");
      const child = path.join(target, "child");
      await fs.mkdir(child, { recursive: true });
      await writeTextFile(path.join(target, "SKILL.md"), "kept\n");
      await fs.chmod(target, 0o700);
      await fs.chmod(child, 0o750);
      const snapshot = await snapshotPath(target);
      expect(snapshot?.kind).toBe("dir");
      if (snapshot?.kind === "dir") {
        expect(snapshot.mode).toBe(0o700);
        expect(snapshot.dirModes?.child).toBe(0o750);
      }
      await fs.chmod(target, 0o500);
      const restrictive = await snapshotPath(target);
      await fs.chmod(target, 0o755);
      await fs.chmod(child, 0o755);
      await fs.writeFile(path.join(target, "SKILL.md"), "changed\n");
      await restoreSnapshot(target, restrictive);
      expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toBe("kept\n");
      expect((await fs.stat(target)).mode & 0o777).toBe(0o500);
      expect((await fs.stat(child)).mode & 0o777).toBe(0o750);
      await fs.chmod(target, 0o755);
      await restoreSnapshot(target, snapshot);
      expect((await fs.stat(target)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(child)).mode & 0o777).toBe(0o750);
    });
  });

  test.skipIf(process.platform === "win32")("restores, replaces, and removes populated read-only (0o555) directory trees", async () => {
    await withTempDir(async (directory) => {
      const source = path.join(directory, "source");
      const target = path.join(directory, "target");
      const child = path.join(source, "nested");
      await writeTextFile(path.join(source, "SKILL.md"), "---\nname: ro\ndescription: Read-only\n---\n");
      await writeTextFile(path.join(child, "note.txt"), "hello\n");
      await fs.chmod(child, 0o555);
      await fs.chmod(source, 0o555);
      try {
        const snapshot = await snapshotPath(source);
        expect(snapshot?.kind).toBe("dir");
        if (snapshot?.kind === "dir") {
          expect(snapshot.mode).toBe(0o555);
          expect(snapshot.dirModes?.nested).toBe(0o555);
        }

        await restoreSnapshot(target, snapshot);
        expect((await fs.lstat(target)).mode & 0o777).toBe(0o555);
        expect((await fs.lstat(path.join(target, "nested"))).mode & 0o777).toBe(0o555);
        expect(await fs.readFile(path.join(target, "nested", "note.txt"), "utf8")).toBe("hello\n");

        // Replacing an existing populated 0o555 tree succeeds without EACCES.
        const replacement: PathSnapshot = {
          kind: "dir",
          dirs: [],
          files: {
            "SKILL.md": {
              bytes: Buffer.from("# replaced\n").toString("base64"),
              sha256: sha256Hex("# replaced\n"),
              mode: 0o644,
            },
          },
          mode: 0o555,
          dirModes: {},
        };
        await restoreSnapshot(target, replacement);
        expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toBe("# replaced\n");

        // Removing a populated 0o555 tree via null snapshot succeeds without EACCES.
        await restoreSnapshot(target, null);
        await expect(fs.lstat(target)).rejects.toThrow();
      } finally {
        await fs.chmod(source, 0o755).catch(() => undefined);
        await fs.chmod(child, 0o755).catch(() => undefined);
        await fs.chmod(target, 0o755).catch(() => undefined);
      }
    });
  });

  test("validates every key before deleting the destination", async () => {
    await withTempDir(async (directory) => {
      const destination = path.join(directory, "skill");
      const neighbour = path.join(directory, "neighbour.txt");
      await writeTextFile(path.join(destination, "SKILL.md"), "current\n");
      await writeTextFile(neighbour, "neighbour\n");

      const file: FileSnapshot = { sha256: sha256Hex("x"), mode: 0o644, bytes: "eA==" };
      const malformed: readonly PathSnapshot[] = [
        { kind: "dir", files: { "../escape.txt": file }, dirs: [] },
        { kind: "dir", files: { "nested/../../escape.txt": file }, dirs: [] },
        { kind: "dir", files: { "/absolute.txt": file }, dirs: [] },
        { kind: "dir", files: { "a\\b.txt": file }, dirs: [] },
        { kind: "dir", files: { "C:/evil.txt": file }, dirs: [] },
        { kind: "dir", files: {}, dirs: ["bad:name"] },
        { kind: "dir", files: {}, dirs: ["a//b"] },
        { kind: "dir", files: { "a/b.txt": file, "A/B.txt": file }, dirs: [] },
        { kind: "dir", files: { "a/b.txt": file }, dirs: ["A/b.txt"] },
        { kind: "dir", files: { a: file, "a/b.txt": file }, dirs: [] },
        { kind: "dir", files: {}, dirs: ["bad?name"] },
        { kind: "dir", files: { "NUL.txt": file }, dirs: [] },
        { kind: "dir", files: { "COM\u00b9.txt": file }, dirs: [] },
        { kind: "dir", files: {}, dirs: ["nested/LPT\u00b2"] },
        { kind: "dir", files: { "trailing.": file }, dirs: [] },
        { kind: "dir", files: { "trailing ": file }, dirs: [] },
        { kind: "dir", files: {}, dirs: [], dirModes: { ghost: 0o700 } },
        { kind: "dir", files: {}, dirs: ["ok"], dirModes: { "../escape": 0o700 } },
      ];

      for (const snapshot of malformed) {
        await expect(restoreSnapshot(destination, snapshot)).rejects.toBeInstanceOf(StorageError);
        expect(await fs.readFile(path.join(destination, "SKILL.md"), "utf8")).toBe("current\n");
        expect(await fs.readFile(neighbour, "utf8")).toBe("neighbour\n");
      }

      expect((await fs.readdir(directory)).sort()).toEqual(["neighbour.txt", "skill"]);
    });
  });

  test("preserves files named __proto__ across snapshot round trips", async () => {
    await withTempDir(async (directory) => {
      const target = path.join(directory, "proto-skill");
      await writeTextFile(path.join(target, "__proto__"), "own entry\n");

      const captured = await snapshotPath(target);
      expect(captured?.kind).toBe("dir");
      if (captured?.kind === "dir") {
        expect(Object.keys(captured.files)).toEqual(["__proto__"]);
      }

      const restored = path.join(directory, "proto-restored");
      await restoreSnapshot(restored, captured);
      expect(await fs.readFile(path.join(restored, "__proto__"), "utf8")).toBe("own entry\n");
    });
  });

  test("portable relative path rules reject Windows and escaping syntax", () => {
    for (const key of ["a", "a/b", "chapter 2.md", "nested/file.sync-conflict-20260101-120000-X.md"]) {
      expect(isPortableRelativePath(key)).toBe(true);
    }
    const nul = String.fromCharCode(0);
    for (const key of [
      "",
      "/a",
      "a/",
      "a//b",
      ".",
      "..",
      "a/../b",
      "a\\b",
      "C:/a",
      "foo:bar",
      "bad?name",
      "bad*name",
      "a<b",
      "NUL",
      "NUL.txt",
      "COM1.md",
      "COM\u00b9.txt",
      "nested/LPT\u00b2",
      "LPT\u00b3",
      "dir/LPT9",
      "trailing.",
      "trailing ",
      `a${nul}b`,
    ]) {
      expect(isPortableRelativePath(key)).toBe(false);
    }
  });

  test.skipIf(!symlinks)("rejects symlinks inside a tree", async () => {
    await withTempDir(async (directory) => {
      const target = path.join(directory, "skill");
      const outside = path.join(directory, "outside");
      await fs.mkdir(target, { recursive: true });
      await fs.mkdir(outside, { recursive: true });
      await writeTextFile(path.join(target, "SKILL.md"), "# skill\n");
      await fs.symlink(outside, path.join(target, "escape"), "dir");

      await expect(snapshotPath(target)).rejects.toBeInstanceOf(StorageError);
    });
  });
});

describe("path safety", () => {
  test("rejects .. traversal", async () => {
    await withTempDir(async (directory) => {
      const root = path.join(directory, "store");
      await fs.mkdir(root, { recursive: true });
      await expect(assertWithinRoot(root, path.join(root, "..", "outside", "file"))).rejects.toBeInstanceOf(
        StorageError,
      );
    });
  });

  test.skipIf(!symlinks)("rejects symlink escapes", async () => {
    await withTempDir(async (directory) => {
      const root = path.join(directory, "store");
      const outside = path.join(directory, "outside");
      await fs.mkdir(root, { recursive: true });
      await fs.mkdir(outside, { recursive: true });
      await fs.symlink(outside, path.join(root, "escape"), "dir");

      await expect(
        assertWithinRoot(root, path.join(root, "escape", "secret.txt")),
      ).rejects.toBeInstanceOf(StorageError);
    });
  });

  test.skipIf(!symlinks)("tolerates symlinked parents such as macOS /var while rejecting interior links via both spellings", async () => {
    await withTempDir(async (directory) => {
      const real = path.join(directory, "real");
      const link = path.join(directory, "link");
      await fs.mkdir(path.join(real, "shared"), { recursive: true });
      await fs.symlink(real, link, "dir");

      await expect(assertWithinRoot(real, path.join(link, "nested", "file.txt"))).resolves.toBeUndefined();
      await expect(assertWithinRoot(link, path.join(real, "nested", "file.txt"))).resolves.toBeUndefined();

      // Interior symlink pointing elsewhere inside the same root must be rejected
      // regardless of whether the caller spells the target through `real` or `link`.
      await fs.mkdir(path.join(real, "other"), { recursive: true });
      await fs.symlink(path.join(real, "other"), path.join(real, "shared", "alias"), "dir");

      await expect(
        assertWithinRoot(real, path.join(real, "shared", "alias", "file.txt")),
      ).rejects.toBeInstanceOf(StorageError);
      await expect(
        assertWithinRoot(real, path.join(link, "shared", "alias", "file.txt")),
      ).rejects.toBeInstanceOf(StorageError);
      await expect(
        assertWithinRoot(link, path.join(real, "shared", "alias", "file.txt")),
      ).rejects.toBeInstanceOf(StorageError);
    });
  });

  test("rejects a link at an intermediate directory (junction on Windows)", async () => {
    await withTempDir(async (directory) => {
      const root = path.join(directory, "store");
      const outside = path.join(directory, "outside");
      await fs.mkdir(root, { recursive: true });
      await fs.mkdir(outside, { recursive: true });

      try {
        await createDirectoryLink(outside, path.join(root, "shared"));
      } catch {
        return;
      }
      await expect(assertWithinRoot(root, path.join(root, "shared", "config.json"))).rejects.toBeInstanceOf(
        StorageError,
      );
    });
  });

  test.skipIf(process.platform !== "win32")("rejects a Windows junction at a managed path", async () => {
    await withTempDir(async (directory) => {
      const root = path.join(directory, "store");
      const outside = path.join(directory, "outside");
      await fs.mkdir(root, { recursive: true });
      await fs.mkdir(outside, { recursive: true });
      await fs.symlink(outside, path.join(root, "machines"), "junction");

      await expect(assertWithinRoot(root, path.join(root, "machines", "m1", "config.json"))).rejects.toBeInstanceOf(
        StorageError,
      );
    });
  });

  test.skipIf(!symlinks)("rejects a dangling link", async () => {
    await withTempDir(async (directory) => {
      const root = path.join(directory, "store");
      await fs.mkdir(root, { recursive: true });
      await fs.symlink(path.join(directory, "missing"), path.join(root, "shared"), "dir");

      await expect(assertWithinRoot(root, path.join(root, "shared", "config.json"))).rejects.toBeInstanceOf(
        StorageError,
      );
    });
  });

  test.skipIf(process.platform !== "win32")("rejects another drive root and accepts case variants", async () => {
    await withTempDir(async (directory) => {
      await fs.mkdir(path.join(directory, "store"), { recursive: true });

      await expect(assertWithinRoot("C:\\trousse-store", "D:\\outside\\config.json")).rejects.toBeInstanceOf(
        StorageError,
      );
      await expect(
        assertWithinRoot(path.join(directory, "Store"), path.join(directory, "store", "nested", "file.txt")),
      ).resolves.toBeUndefined();
    });
  });
});

describe("store revision", () => {
  const seedStore = async (storeRoot: string): Promise<void> => {
    await writeTextFile(path.join(storeRoot, "shared", "config.json"), '{"skills":{}}\n');
    await writeTextFile(path.join(storeRoot, "shared", "skills", "writing", "SKILL.md"), "# writing\n");
    await writeTextFile(path.join(storeRoot, "machines", "m1", "config.json"), '{"machine":"m1"}\n');
    await writeTextFile(path.join(storeRoot, "machines", "m2", "config.json"), '{"machine":"m2"}\n');
  };

  test("is deterministic and independent of write order", async () => {
    await withTempDir(async (directory) => {
      const first = path.join(directory, "first");
      const second = path.join(directory, "second");
      await seedStore(first);
      await seedStore(second);

      expect(await computeStoreRevision(first, "m1")).toBe(await computeStoreRevision(second, "m1"));
    });
  });

  test("changes with content and includes all configured machines in the global revision", async () => {
    await withTempDir(async (directory) => {
      const storeRoot = path.join(directory, "store");
      await seedStore(storeRoot);

      const globalRevision = await computeStoreRevision(storeRoot);
      const machineOne = await computeStoreRevision(storeRoot, "m1");
      expect(globalRevision).not.toBe(machineOne);

      await writeTextFile(path.join(storeRoot, "machines", "m2", "config.json"), '{"machine":"m2","note":"changed"}\n');
      expect(await computeStoreRevision(storeRoot, "m1")).toBe(machineOne);
      expect(await computeStoreRevision(storeRoot)).not.toBe(globalRevision);

      await writeTextFile(path.join(storeRoot, "shared", "skills", "writing", "SKILL.md"), "# writing v2\n");
      expect(await computeStoreRevision(storeRoot, "m1")).not.toBe(machineOne);
    });
  });

  test("ignores git metadata and sync conflict copies", async () => {
    await withTempDir(async (directory) => {
      const storeRoot = path.join(directory, "store");
      await seedStore(storeRoot);
      const before = await computeStoreRevision(storeRoot, "m1");

      await writeTextFile(path.join(storeRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
      await writeTextFile(path.join(storeRoot, "shared", "notes.sync-conflict-20260101-120000-ABCDEF.md"), "x");
      await writeTextFile(path.join(storeRoot, "shared", "report (conflicted copy).md"), "x");

      expect(await computeStoreRevision(storeRoot, "m1")).toBe(before);
    });
  });

  test("keeps ordinary numbered assets in the revision", async () => {
    await withTempDir(async (directory) => {
      const storeRoot = path.join(directory, "store");
      await seedStore(storeRoot);
      const asset = path.join(storeRoot, "shared", "skills", "writing", "chapter 2.md");

      await writeTextFile(asset, "first draft\n");
      expect(isSyncConflictName("chapter 2.md")).toBe(false);
      const before = await computeStoreRevision(storeRoot, "m1");
      expect(await detectSyncConflicts(storeRoot)).toEqual([]);

      await writeTextFile(asset, "second draft\n");
      expect(await computeStoreRevision(storeRoot, "m1")).not.toBe(before);
    });
  });

  test("rejects an invalid machine id before touching the filesystem", async () => {
    await withTempDir(async (directory) => {
      const storeRoot = path.join(directory, "store");
      await seedStore(storeRoot);
      await expect(computeStoreRevision(storeRoot, "../outside")).rejects.toBeInstanceOf(ValidationError);
    });
  });

  test("rejects links at the scope root", async () => {
    await withTempDir(async (directory) => {
      const storeRoot = path.join(directory, "store");
      const outside = path.join(directory, "outside");
      await seedStore(storeRoot);
      await fs.mkdir(outside, { recursive: true });
      await fs.rm(path.join(storeRoot, "shared"), { recursive: true, force: true });

      try {
        await createDirectoryLink(outside, path.join(storeRoot, "shared"));
      } catch {
        return;
      }

      await expect(computeStoreRevision(storeRoot)).rejects.toBeInstanceOf(StorageError);
    });
  });
});

describe("sync conflicts", () => {
  test("recognises only unambiguous conflict file names", () => {
    const conflicts = [
      "notes.sync-conflict-20260101-120000-ABCDEF.md",
      "report (conflicted copy 2026-01-01).md",
      "report (Alice's conflicted copy 2026-01-01).md",
      "Copy of notes.md",
      "notes-conflict-20260101.md",
    ];

    for (const name of conflicts) {
      expect(isSyncConflictName(name)).toBe(true);
    }
    for (const name of [
      "notes.md",
      "config.json",
      "copy.md",
      "plan.md",
      "chapter 2.md",
      "plan 2.md",
      "plan - Copy.md",
      "plan - Copy (2).md",
      "chapter (1).md",
    ]) {
      expect(isSyncConflictName(name)).toBe(false);
    }
  });

  test("lists conflicts relative to the store, detects foreign OneDrive device copies consistently, and ignores git", async () => {
    await withTempDir(async (directory) => {
      const storeRoot = path.join(directory, "store");
      await writeTextFile(path.join(storeRoot, "shared", "notes.md"), "base\n");
      await writeTextFile(path.join(storeRoot, "shared", "notes-draft.md"), "draft\n");
      await writeTextFile(path.join(storeRoot, "shared", "skills", "writing", "SKILL.md"), "# writing\n");
      await writeTextFile(path.join(storeRoot, "shared", "skills", "writing", "SKILL-FAQ.md"), "# faq v1\n");
      await writeTextFile(path.join(storeRoot, "machines", "m1", "config.json"), '{"skills":{}}\n');
      const before = await computeStoreRevision(storeRoot, "m1");

      await writeTextFile(path.join(storeRoot, "shared", "notes-DESKTOP-1A2B3C.md"), "foreign onedrive\n");
      await writeTextFile(path.join(storeRoot, "shared", "notes-m1.md"), "configured machine onedrive\n");
      await writeTextFile(path.join(storeRoot, "shared", "notes.sync-conflict-20260101-120000-ABCDEF.md"), "x");
      await writeTextFile(path.join(storeRoot, "shared", "report (conflicted copy).md"), "x");
      await writeTextFile(path.join(storeRoot, "machines", "m1", "Copy of plan.md"), "x");
      await writeTextFile(path.join(storeRoot, "machines", "m1", "chapter 2.md"), "x");
      await writeTextFile(path.join(storeRoot, ".git", "ignored.sync-conflict-x.md"), "ignored");

      expect(await detectSyncConflicts(storeRoot)).toEqual([
        "machines/m1/Copy of plan.md",
        "shared/notes-DESKTOP-1A2B3C.md",
        "shared/notes-m1.md",
        "shared/notes.sync-conflict-20260101-120000-ABCDEF.md",
        "shared/report (conflicted copy).md",
      ]);

      // Adding foreign OneDrive copies must not alter the revision, while
      // ordinary assets (`chapter 2.md`, `SKILL-FAQ.md`) DO affect it.
      const withChapter = await computeStoreRevision(storeRoot, "m1");
      expect(withChapter).not.toBe(before);
      await writeTextFile(path.join(storeRoot, "shared", "notes-DESKTOP-1A2B3C.md"), "changed conflict\n");
      expect(await computeStoreRevision(storeRoot, "m1")).toBe(withChapter);
      await writeTextFile(path.join(storeRoot, "shared", "skills", "writing", "SKILL-FAQ.md"), "# faq v2\n");
      expect(await computeStoreRevision(storeRoot, "m1")).not.toBe(withChapter);
    });
  });
});
