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
  vaultRevision: Schema.optional(Schema.String),
  files: Schema.Record({ key: Schema.String.pipe(Schema.filter(isPortableRelativePath)), value: SnapshotFile }),
  vault: Schema.optional(Schema.String),
});
export type StoreBundleSnapshot = Schema.Schema.Type<typeof StoreBundleSnapshot>;

export const VaultEnvelope = Schema.Union(
  Schema.Struct({ version: Schema.Literal(1), ciphertext: Schema.String }),
  Schema.Struct({ version: Schema.Literal(1), vaultId: Schema.String, revision: Schema.Number, updatedAt: Schema.String, alg: Schema.Literal("AES-256-GCM"), iv: Schema.String, ciphertext: Schema.String }),
);
export type VaultEnvelope = Schema.Schema.Type<typeof VaultEnvelope>;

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
  readonly pushVaultBlob: (envelopeJson: string, options?: { expectedRevision?: string; oauthLease?: { mcpId: string; leaseToken: string } }) => Effect.Effect<string, Error>;
  readonly pullVaultBlob: () => Effect.Effect<string | null, Error>;
  readonly listMachines: () => Effect.Effect<readonly MachineId[], Error>;
}

export class SyncBackend extends Context.Tag("@trousse/sync/SyncBackend")<SyncBackend, SyncBackendShape>() {}

export const decodeSnapshot = (input: unknown): StoreBundleSnapshot =>
  Schema.decodeUnknownSync(StoreBundleSnapshot, { errors: "all", onExcessProperty: "error" })(input);

export const decodeVaultEnvelope = (input: unknown): VaultEnvelope =>
  Schema.decodeUnknownSync(VaultEnvelope, { errors: "all", onExcessProperty: "error" })(input);
