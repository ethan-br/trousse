import { Context, Effect, Schema } from "effect";
import { MachineId, ScopeManifest } from "@trousse/core";
import { isPortableRelativePath } from "@trousse/core";

export const SnapshotFile = Schema.Struct({
  bytes: Schema.String,
  mode: Schema.Number.pipe(Schema.int(), Schema.between(0, 0o777)),
});
export type SnapshotFile = Schema.Schema.Type<typeof SnapshotFile>;

export const StoreBundleSnapshot = Schema.Struct({
  revision: Schema.String,
  files: Schema.Record({ key: Schema.String.pipe(Schema.filter(isPortableRelativePath)), value: SnapshotFile }),
});
export type StoreBundleSnapshot = Schema.Schema.Type<typeof StoreBundleSnapshot>;

export interface PullResult {
  readonly revision: string;
  readonly conflicts: readonly string[];
  readonly syncedAt: string;
}

export interface SyncBackendShape {
  readonly mode: "folder" | "hub";
  readonly getRevision: (machineId?: string) => Effect.Effect<string, Error>;
  readonly pullStore: (machineId: MachineId) => Effect.Effect<PullResult, Error>;
  readonly pushScopeManifest: (
    scope: "shared" | { readonly machine: MachineId },
    manifest: Schema.Schema.Type<typeof ScopeManifest>,
    expectedRevision?: string,
  ) => Effect.Effect<string, Error>;
  readonly listMachines: () => Effect.Effect<readonly MachineId[], Error>;
}

export class SyncBackend extends Context.Tag("@trousse/sync/SyncBackend")<SyncBackend, SyncBackendShape>() {}

export const decodeSnapshot = (input: unknown): StoreBundleSnapshot => {
  // Older Hubs still include the removed vault payload; ignore it so a mixed
  // version deployment keeps syncing skills.
  const value = input !== null && typeof input === "object" && !Array.isArray(input)
    ? { ...(input as Record<string, unknown>) }
    : input;
  if (value !== null && typeof value === "object") {
    delete (value as Record<string, unknown>)["vault"];
    delete (value as Record<string, unknown>)["vaultRevision"];
  }
  return Schema.decodeUnknownSync(StoreBundleSnapshot, { errors: "all", onExcessProperty: "error" })(value);
};
