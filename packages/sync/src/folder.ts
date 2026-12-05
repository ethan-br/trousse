import { promises as fs } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import {
  atomicWriteFile,
  canonicalJsonString,
  computeStoreRevision,
  containRoot,
  detectSyncConflicts,
  decodeScopeManifest,
  MachineId,
  ScopeManifest,
  SyncConflictError,
} from "@trousse/core";
import { type SyncBackendShape } from "./backend";

const revisionMismatch = (): Error => new Error("store revision changed; retry the sync operation");
class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();
  async run<A>(fn: () => Promise<A>): Promise<A> { let release!: () => void; const next = new Promise<void>((resolve) => { release = resolve; }); const previous = this.tail; this.tail = previous.then(() => next); await previous; try { return await fn(); } finally { release(); } }
}
const storeLocks = new Map<string, AsyncMutex>();
const lockFor = (root: string): AsyncMutex => { const key = path.resolve(root); let lock = storeLocks.get(key); if (!lock) { lock = new AsyncMutex(); storeLocks.set(key, lock); } return lock; };

export const makeFolderSyncBackend = (storeRoot: string): SyncBackendShape => ({
  mode: "folder",
  getRevision: (machineId?: string) => Effect.tryPromise({ try: () => computeStoreRevision(storeRoot, machineId), catch: (e) => e as Error }),
  pullStore: (machineId: MachineId) =>
    Effect.tryPromise({
      try: async () => {
        const conflicts = await detectSyncConflicts(storeRoot);
        if (conflicts.length > 0) throw new SyncConflictError({ message: "resolve sync conflict copies before syncing", files: conflicts });
        return { revision: await computeStoreRevision(storeRoot, machineId), conflicts, syncedAt: new Date().toISOString() };
      },
      catch: (e) => e as Error,
    }),
  pushScopeManifest: (scope: "shared" | { readonly machine: MachineId }, manifest: ScopeManifest, expectedRevision?: string) =>
    Effect.tryPromise({
      try: async () => {
        return lockFor(storeRoot).run(async () => {
        const validatedManifest = decodeScopeManifest(manifest);
        const conflicts = await detectSyncConflicts(storeRoot);
        if (conflicts.length > 0) throw new SyncConflictError({ message: "resolve sync conflict copies before syncing", files: conflicts });
        const actual = await computeStoreRevision(storeRoot, typeof scope === "string" ? undefined : scope.machine);
        if (expectedRevision !== undefined && actual !== expectedRevision) throw revisionMismatch();
        const guard = await containRoot(storeRoot);
        const relative = typeof scope === "string" ? "shared/config.json" : `machines/${scope.machine}/config.json`;
        const target = path.join(guard.root, ...relative.split("/"));
        await guard.assertContained(target);
        await atomicWriteFile(target, canonicalJsonString(validatedManifest));
        return await computeStoreRevision(storeRoot, typeof scope === "string" ? undefined : scope.machine);
        });
      },
      catch: (e) => e as Error,
    }),
  listMachines: () => Effect.tryPromise({ try: async () => {
    const guard = await containRoot(storeRoot);
    const root = path.join(guard.root, "machines");
    await guard.assertContained(root);
    try {
      const names = await fs.readdir(root, { withFileTypes: true });
      return names.filter((entry) => entry.isDirectory() && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(entry.name)).map((entry) => entry.name as MachineId).sort();
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  }, catch: (e) => e as Error }),
});
