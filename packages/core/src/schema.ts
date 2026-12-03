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

/** Portable environment variable names (POSIX + Windows shell safe). */
export const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const idString = Schema.String.pipe(Schema.pattern(ID_PATTERN));

export const ItemId = idString;
export type ItemId = Schema.Schema.Type<typeof ItemId>;

export const MachineId = idString;
export type MachineId = Schema.Schema.Type<typeof MachineId>;

export const TARGET_ID_PATTERN = /^[a-zA-Z0-9_-]{1,96}$/;
export const TargetId = Schema.String.pipe(Schema.pattern(TARGET_ID_PATTERN));
export type TargetId = Schema.Schema.Type<typeof TargetId>;

export const EnvName = Schema.String.pipe(Schema.pattern(ENV_NAME_PATTERN));
export type EnvName = Schema.Schema.Type<typeof EnvName>;

/* -------------------------------------------------------------------------- */
/* Enums                                                                      */
/* -------------------------------------------------------------------------- */

export const ADAPTER_IDS = ["claude-code", "codex", "cursor", "grok", "opencode", "antigravity"] as const;

export const AdapterId = Schema.Literal(...ADAPTER_IDS);
export type AdapterId = Schema.Schema.Type<typeof AdapterId>;

export const AUTH_MODES = ["none", "secrets", "oauth", "auto"] as const;

export const AuthMode = Schema.Literal(...AUTH_MODES);
export type AuthMode = Schema.Schema.Type<typeof AuthMode>;

export const REMOTE_TRANSPORTS = ["streamable-http", "sse"] as const;

export const RemoteTransport = Schema.Literal(...REMOTE_TRANSPORTS);
export type RemoteTransport = Schema.Schema.Type<typeof RemoteTransport>;

export const TransportMode = Schema.Literal("stdio", ...REMOTE_TRANSPORTS);
export type TransportMode = Schema.Schema.Type<typeof TransportMode>;

/* -------------------------------------------------------------------------- */
/* Safe URLs                                                                  */
/* -------------------------------------------------------------------------- */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const UNSAFE_URL_CHARS = /[\u0000-\u0020\u007f]|\s/;
const URL_PREFIX = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;

/**
 * Accepts `https://` URLs and loopback `http://` URLs only.
 *
 * Loopback HTTP is required for desktop MCP servers such as Figma's local
 * endpoint. Embedded credentials, fragments, whitespace and control characters
 * are always rejected. Validation happens on the raw string before `URL` gets a
 * chance to repair slashless forms, drop empty fragments or accept empty
 * userinfo.
 */
export const isSafeUrl = (value: string): boolean => {
  if (value.length === 0 || UNSAFE_URL_CHARS.test(value)) return false;
  if (value.includes("#") || value.includes("\\")) return false;

  const prefix = URL_PREFIX.exec(value);
  if (prefix === null) return false;
  const scheme = prefix[1]!.toLowerCase();
  if (scheme !== "https" && scheme !== "http") return false;

  const authority = value.slice(prefix[0].length).split(/[/?]/, 1)[0] ?? "";
  if (authority === "" || authority.includes("@")) return false;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  if (url.username !== "" || url.password !== "" || url.hash !== "") return false;
  if (url.hostname === "") return false;
  if (url.protocol !== `${scheme}:`) return false;

  if (scheme === "https") return true;
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
};

export const SafeUrl = Schema.String.pipe(
  Schema.filter(isSafeUrl, {
    message: () => "must be an https URL or a loopback http URL",
  }),
);
export type SafeUrl = Schema.Schema.Type<typeof SafeUrl>;

/* -------------------------------------------------------------------------- */
/* Scope manifests                                                            */
/* -------------------------------------------------------------------------- */

export const SkillConfig = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  targets: Schema.optional(Schema.Array(AdapterId)),
  path: Schema.optional(Schema.String),
});
export type SkillConfig = Schema.Schema.Type<typeof SkillConfig>;

export const OAuthConfig = Schema.Struct({
  mode: Schema.optional(Schema.Literal("proxy", "native", "auto")),
  scopes: Schema.optional(Schema.Array(Schema.String)),
  resource: Schema.optional(Schema.String),
  client_id: Schema.optional(Schema.String),
  client_secret_env: Schema.optional(EnvName),
});
export type OAuthConfig = Schema.Schema.Type<typeof OAuthConfig>;

const mcpTransportFields = {
  transport: Schema.optional(TransportMode),
  command: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Array(Schema.String)),
  cwd: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.String })),
  env_refs: Schema.optional(Schema.Array(EnvName)),
  url: Schema.optional(SafeUrl),
  headers: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.String })),
  header_refs: Schema.optional(Schema.Record({ key: Schema.String, value: EnvName })),
  bearer_env: Schema.optional(EnvName),
  auth: Schema.optional(AuthMode),
  oauth: Schema.optional(OAuthConfig),
};

/**
 * Per-adapter overrides cannot carry `targets`: adapter selection belongs to
 * the base item, and a per-adapter target list would either be redundant or
 * silently ignored. Reject it at the decode boundary instead of accepting a
 * field that has no effect.
 */
export const McpAdapterOverride = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  ...mcpTransportFields,
});
export type McpAdapterOverride = Schema.Schema.Type<typeof McpAdapterOverride>;

/**
 * Per-adapter overrides. An absent adapter key means "inherit the base spec".
 * `Schema.Record` requires every literal key, so the struct is spelled out to
 * keep this a genuine `Partial<Record<AdapterId, McpAdapterOverride>>`.
 */
export const McpAdapterOverrides = Schema.Struct({
  "claude-code": Schema.optional(McpAdapterOverride),
  codex: Schema.optional(McpAdapterOverride),
  cursor: Schema.optional(McpAdapterOverride),
  grok: Schema.optional(McpAdapterOverride),
  opencode: Schema.optional(McpAdapterOverride),
  antigravity: Schema.optional(McpAdapterOverride),
});
export type McpAdapterOverrides = Partial<Record<AdapterId, McpAdapterOverride>>;

export const McpConfig = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  targets: Schema.optional(Schema.Array(AdapterId)),
  ...mcpTransportFields,
  overrides: Schema.optional(McpAdapterOverrides),
});
export type McpConfig = Schema.Schema.Type<typeof McpConfig>;

export const ScopeManifest = Schema.Struct({
  skills: Schema.optional(Schema.Record({ key: Schema.String, value: SkillConfig })),
  mcps: Schema.optional(Schema.Record({ key: Schema.String, value: McpConfig })),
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
  proxyPort: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.between(1, 65535))),
});
export type MachineLocalConfig = Schema.Schema.Type<typeof MachineLocalConfig>;

/* -------------------------------------------------------------------------- */
/* Ownership and backups                                                      */
/* -------------------------------------------------------------------------- */

export const OwnershipEntry = Schema.Struct({
  id: Schema.String,
  targetId: Schema.optional(TargetId),
  kind: Schema.Literal("skill", "mcp", "mcp-config"),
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
 * config boundary uses these options so a typo such as
 * `overrides.cdoex.enabled` fails loudly instead of silently applying the
 * base configuration.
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

export const decodeScopeManifest = (input: unknown): ScopeManifest => decodeStrict(ScopeManifest, input, "scope manifest");

export const decodeMachineLocalConfig = (input: unknown): MachineLocalConfig =>
  decodeStrict(MachineLocalConfig, input, "machine config");

export const decodeStoreMeta = (input: unknown): StoreMeta => decodeStrict(StoreMeta, input, "store metadata");

export const decodeOwnershipState = (input: unknown): OwnershipState =>
  decodeStrict(OwnershipState, input, "ownership state");

export const decodeBackupJournal = (input: unknown): BackupJournal =>
  decodeStrict(BackupJournal, input, "backup journal");
