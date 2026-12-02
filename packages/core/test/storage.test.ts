import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { StorageError } from "../src/errors";
import {
  assertWithinRoot,
  atomicWriteFile,
  canonicalJsonBytes,
  canonicalJsonString,
  computeStoreRevision,
  detectSyncConflicts,
  isSyncConflictName,
  restoreSnapshot,
  sha256Hex,
  snapshotPath,
} from "../src/storage";
import { canCreateSymlinks, withTempDir, writeTextFile } from "./helpers";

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

  test.skipIf(!symlinks)("tolerates symlinked parents such as macOS /var", async () => {
    await withTempDir(async (directory) => {
      const real = path.join(directory, "real");
      const link = path.join(directory, "link");
      await fs.mkdir(real, { recursive: true });
      await fs.symlink(real, link, "dir");

      await expect(assertWithinRoot(real, path.join(link, "nested", "file.txt"))).resolves.toBeUndefined();
      await expect(assertWithinRoot(link, path.join(real, "nested", "file.txt"))).resolves.toBeUndefined();
    });
  });
});

describe("store revision", () => {
  const seedStore = async (storeRoot: string): Promise<void> => {
    await writeTextFile(path.join(storeRoot, "shared", "config.json"), '{"mcps":{}}\n');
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

  test("changes with content and respects the machine scope", async () => {
    await withTempDir(async (directory) => {
      const storeRoot = path.join(directory, "store");
      await seedStore(storeRoot);

      const sharedOnly = await computeStoreRevision(storeRoot);
      const machineOne = await computeStoreRevision(storeRoot, "m1");
      expect(sharedOnly).not.toBe(machineOne);

      await writeTextFile(path.join(storeRoot, "machines", "m2", "config.json"), '{"machine":"m2","proxyPort":1}\n');
      expect(await computeStoreRevision(storeRoot, "m1")).toBe(machineOne);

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
});

describe("sync conflicts", () => {
  test("recognises conflict file names", () => {
    for (const name of [
      "notes.sync-conflict-20260101-120000-ABCDEF.md",
      "report (conflicted copy 2026-01-01).md",
      "plan - Copy.md",
      "plan - Copy (2).md",
      "plan 2.md",
    ]) {
      expect(isSyncConflictName(name)).toBe(true);
    }
    for (const name of ["notes.md", "config.json", "copy.md", "plan.md"]) {
      expect(isSyncConflictName(name)).toBe(false);
    }
  });

  test("lists conflicts relative to the store, ignoring git", async () => {
    await withTempDir(async (directory) => {
      const storeRoot = path.join(directory, "store");
      await writeTextFile(path.join(storeRoot, "shared", "notes.sync-conflict-20260101-120000-ABCDEF.md"), "x");
      await writeTextFile(path.join(storeRoot, "shared", "report (conflicted copy).md"), "x");
      await writeTextFile(path.join(storeRoot, "machines", "m1", "plan - Copy.md"), "x");
      await writeTextFile(path.join(storeRoot, "machines", "m1", "plan 2.md"), "x");
      await writeTextFile(path.join(storeRoot, "shared", "readme.md"), "ok");
      await writeTextFile(path.join(storeRoot, ".git", "ignored.sync-conflict-x.md"), "ignored");

      expect(await detectSyncConflicts(storeRoot)).toEqual([
        "machines/m1/plan - Copy.md",
        "machines/m1/plan 2.md",
        "shared/notes.sync-conflict-20260101-120000-ABCDEF.md",
        "shared/report (conflicted copy).md",
      ]);
    });
  });
});
