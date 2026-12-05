import { Data } from "effect";

/**
 * A manifest, config or path failed validation.
 */
export class ValidationError extends Data.TaggedError("ValidationError")<{
  readonly message: string;
  readonly path?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}> {}

/**
 * A filesystem operation failed. `path` points at the file or directory
 * involved, `cause` keeps the original platform error.
 */
export class StorageError extends Data.TaggedError("StorageError")<{
  readonly message: string;
  readonly path?: string;
  readonly cause?: unknown;
}> {}

/**
 * Two or more sources disagree about the identity of the same item.
 */
export class ConflictError extends Data.TaggedError("ConflictError")<{
  readonly message: string;
  readonly conflicts: readonly string[];
  readonly code?: "interrupted_application" | "plan_digest_mismatch" | "plan_conflict" | "destination_changed" | "target_mapping_changed";
}> {}

/**
 * A target adapter config could not be read or written.
 */
export class AdapterParseError extends Data.TaggedError("AdapterParseError")<{
  readonly adapter: string;
  readonly path: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * The store contains sync conflict copies that must be resolved by hand.
 */
export class SyncConflictError extends Data.TaggedError("SyncConflictError")<{
  readonly message: string;
  readonly files: readonly string[];
}> {}

/**
 * The machine lock is held by another process.
 */
export class LockError extends Data.TaggedError("LockError")<{
  readonly message: string;
  readonly lockPath: string;
}> {}
