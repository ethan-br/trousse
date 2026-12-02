import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { makeFolderSyncBackend } from "../src/folder";

const temporaryStore = async (): Promise<string> => mkdtemp(path.join(os.tmpdir(), "trousse-sync-"));

describe("FolderSyncBackend", () => {
  test("reads revisions and writes a scope manifest", async () => {
    const root = await temporaryStore();
    try {
      const backend = makeFolderSyncBackend(root);
      const before = await Effect.runPromise(backend.getRevision());
      const after = await Effect.runPromise(backend.pushScopeManifest("shared", { skills: { notes: { enabled: true } } }, before));
      expect(after).not.toBe(before);
      expect(JSON.parse(await readFile(path.join(root, "shared/config.json"), "utf8"))).toEqual({ skills: { notes: { enabled: true } } });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("rejects an optimistic write after another writer changes the store", async () => {
    const root = await temporaryStore();
    try {
      const backend = makeFolderSyncBackend(root);
      const before = await Effect.runPromise(backend.getRevision());
      await mkdir(path.join(root, "shared"), { recursive: true });
      await writeFile(path.join(root, "shared/notes.md"), "changed elsewhere");
      await expect(Effect.runPromise(backend.pushScopeManifest("shared", {}, before))).rejects.toThrow("store revision changed");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("refuses pulls while conflict copies exist", async () => {
    const root = await temporaryStore();
    try {
      await mkdir(path.join(root, "shared"), { recursive: true });
      await writeFile(path.join(root, "shared/config.sync-conflict-20260101-120000-ABC.json"), "{}");
      await expect(Effect.runPromise(makeFolderSyncBackend(root).pullStore("machine-a"))).rejects.toThrow("resolve sync conflict copies");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
