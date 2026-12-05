import { Schema } from "effect";
import { ValidationError } from "./errors";

/* -------------------------------------------------------------------------- */
/* Patterns                                                                   */
/* -------------------------------------------------------------------------- */

/** Lowercase item and machine identifiers. */
export const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const normalizeMachineDisplayName = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const name = value.trim();
  return name.length > 0 && name.length <= 128 && !/[\u0000-\u001f\u007f]/.test(name) ? name : undefined;
};

const idString = Schema.String.pipe(Schema.pattern(ID_PATTERN));

export const ItemId = idString;
export type ItemId = Schema.Schema.Type<typeof ItemId>;

export const MachineId = idString;
export type MachineId = Schema.Schema.Type<typeof MachineId>;

export const TARGET_ID_PATTERN = /^[a-zA-Z0-9_-]{1,96}$/;
export const TargetId = Schema.String.pipe(Schema.pattern(TARGET_ID_PATTERN));
export type TargetId = Schema.Schema.Type<typeof TargetId>;

/* -------------------------------------------------------------------------- */
/* Enums                                                                      */
/* -------------------------------------------------------------------------- */

export const ADAPTER_IDS = ["claude-code", "codex", "cursor", "grok", "opencode", "antigravity"] as const;

export const AdapterId = Schema.Literal(...ADAPTER_IDS);
export type AdapterId = Schema.Schema.Type<typeof AdapterId>;

/* -------------------------------------------------------------------------- */
/* Scope manifests                                                            */
/* -------------------------------------------------------------------------- */

export const SkillConfig = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  targets: Schema.optional(Schema.Array(AdapterId)),
  path: Schema.optional(Schema.String),
});
export type SkillConfig = Schema.Schema.Type<typeof SkillConfig>;

export const ScopeManifest = Schema.Struct({
  skills: Schema.optional(Schema.Record({ key: Schema.String, value: SkillConfig })),
});
export type ScopeManifest = Schema.Schema.Type<typeof ScopeManifest>;

/* -------------------------------------------------------------------------- */
/* Store metadata                                                             */
/* -------------------------------------------------------------------------- */

export const StoreMeta = Schema.Struct({
  version: Schema.Literal(1),
  storeId: Schema.String,
  createdAt: Schema.String,
});
export type StoreMeta = Schema.Schema.Type<typeof StoreMeta>;

/* -------------------------------------------------------------------------- */
/* Machine-local state                                                        */
/* -------------------------------------------------------------------------- */

export const TargetMapping = Schema.Struct({
  adapter: AdapterId,
  config: Schema.String,
  skills: Schema.String,
  label: Schema.optional(Schema.String),
});
export type TargetMapping = Schema.Schema.Type<typeof TargetMapping>;

export const FolderSyncConfig = Schema.Struct({
  mode: Schema.Literal("folder"),
  storePath: Schema.String,
});
export type FolderSyncConfig = Schema.Schema.Type<typeof FolderSyncConfig>;

export const HubSyncConfig = Schema.Struct({
  mode: Schema.Literal("hub"),
  hubUrl: Schema.String,
  allowInsecureRemote: Schema.optional(Schema.Boolean),
  pairingId: Schema.optional(Schema.String),
  machineToken: Schema.optional(Schema.String),
  cachePath: Schema.String,
  /** Last Folder store path, retained locally so switching back is reversible. */
  folderPath: Schema.optional(Schema.String),
  folderMachineId: Schema.optional(MachineId),
});
export type HubSyncConfig = Schema.Schema.Type<typeof HubSyncConfig>;

export const SyncModeConfig = Schema.Union(FolderSyncConfig, HubSyncConfig);
export type SyncModeConfig = Schema.Schema.Type<typeof SyncModeConfig>;

export const MachineLocalConfig = Schema.Struct({
  machine: MachineId,
  sync: SyncModeConfig,
  targets: Schema.Record({ key: Schema.String, value: TargetMapping }),
});
export type MachineLocalConfig = Schema.Schema.Type<typeof MachineLocalConfig>;

/* -------------------------------------------------------------------------- */
/* Ownership and backups                                                      */
/* -------------------------------------------------------------------------- */

export const OwnershipEntry = Schema.Struct({
  id: Schema.String,
  targetId: Schema.optional(TargetId),
  kind: Schema.Literal("skill"),
  adapter: AdapterId,
  path: Schema.String,
  sha256: Schema.optional(Schema.String),
  installedAt: Schema.String,
});
export type OwnershipEntry = Schema.Schema.Type<typeof OwnershipEntry>;

export const OwnershipState = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Array(OwnershipEntry),
});
export type OwnershipState = Schema.Schema.Type<typeof OwnershipState>;

export const BackupEntry = Schema.Struct({
  originalPath: Schema.String,
  backupPath: Schema.String,
  createdAt: Schema.String,
  reason: Schema.optional(Schema.String),
  before: Schema.optional(Schema.Unknown),
  after: Schema.optional(Schema.Unknown),
  afterHash: Schema.optional(Schema.NullOr(Schema.String)),
});
export type BackupEntry = Schema.Schema.Type<typeof BackupEntry>;

export const BackupJournal = Schema.Struct({
  version: Schema.Literal(1),
  applicationId: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Literal("prepared", "applied", "rolling-back", "rolled-back")),
  createdAt: Schema.optional(Schema.String),
  roots: Schema.optional(Schema.Array(Schema.String)),
  entries: Schema.Array(BackupEntry),
});
export type BackupJournal = Schema.Schema.Type<typeof BackupJournal>;

/* -------------------------------------------------------------------------- */
/* Persisted-config decoding                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Effect v3 strips unknown properties unless told otherwise. Every persisted
 * config boundary uses these options so a typo such as `targets.cdoex` fails
 * loudly instead of being silently ignored.
 */
const STRICT_DECODE_OPTIONS = {
  errors: "all",
  onExcessProperty: "error",
} as const;

const decodeStrict = <A, I>(schema: Schema.Schema<A, I>, input: unknown, label: string): A => {
  try {
    return Schema.decodeUnknownSync(schema, STRICT_DECODE_OPTIONS)(input);
  } catch (error) {
    throw new ValidationError({
      message: `invalid ${label}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
};

/**
 * Workspaces written before MCP support was removed still carry MCP fields in
 * their manifests, machine config and ownership state. Drop those legacy fields
 * at the read boundary so an upgrade keeps all skill data working; the next
 * write persists the cleaned shape. Malformed values still fail strict decoding.
 */
const legacyObject = (input: unknown): unknown =>
  input !== null && typeof input === "object" && !Array.isArray(input)
    ? { ...(input as Record<string, unknown>) }
    : input;

export const decodeScopeManifest = (input: unknown): ScopeManifest => {
  const value = legacyObject(input);
  if (value !== null && typeof value === "object") delete (value as Record<string, unknown>)["mcps"];
  return decodeStrict(ScopeManifest, value, "scope manifest");
};

export const decodeMachineLocalConfig = (input: unknown): MachineLocalConfig => {
  const value = legacyObject(input);
  if (value !== null && typeof value === "object") delete (value as Record<string, unknown>)["proxyPort"];
  return decodeStrict(MachineLocalConfig, value, "machine config");
};

export const decodeStoreMeta = (input: unknown): StoreMeta => decodeStrict(StoreMeta, input, "store metadata");

export const decodeOwnershipState = (input: unknown): OwnershipState => {
  const value = legacyObject(input);
  if (value !== null && typeof value === "object" && Array.isArray((value as Record<string, unknown>)["entries"])) {
    (value as Record<string, unknown>)["entries"] = ((value as Record<string, unknown>)["entries"] as unknown[])
      .filter((entry) => {
        const kind = entry !== null && typeof entry === "object" ? (entry as Record<string, unknown>)["kind"] : undefined;
        return kind !== "mcp" && kind !== "mcp-config";
      });
  }
  return decodeStrict(OwnershipState, value, "ownership state");
};

export const decodeBackupJournal = (input: unknown): BackupJournal =>
  decodeStrict(BackupJournal, input, "backup journal");
