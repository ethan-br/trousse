import { describe, expect, test } from "bun:test";
import {
  AdapterParseError,
  ConflictError,
  LockError,
  StorageError,
  SyncConflictError,
  ValidationError,
} from "../src/errors";

describe("domain errors", () => {
  test("carry a stable tag and their fields", () => {
    const validation = new ValidationError({ message: "bad manifest", path: "shared/config.json" });
    expect(validation._tag).toBe("ValidationError");
    expect(validation.message).toBe("bad manifest");
    expect(validation.path).toBe("shared/config.json");

    const storage = new StorageError({ message: "write failed", path: "/tmp/x", cause: new Error("EPERM") });
    expect(storage._tag).toBe("StorageError");
    expect(storage.cause).toBeInstanceOf(Error);

    const conflict = new ConflictError({ message: "duplicate", conflicts: ["a", "b"], code: "plan_conflict" });
    expect(conflict._tag).toBe("ConflictError");
    expect(conflict.conflicts).toEqual(["a", "b"]);
    expect(conflict.code).toBe("plan_conflict");

    const adapter = new AdapterParseError({ adapter: "codex", path: "~/.codex/config.toml", message: "boom" });
    expect(adapter.adapter).toBe("codex");

    expect(new SyncConflictError({ message: "conflicts", files: ["x.sync-conflict-1"] }).files).toEqual([
      "x.sync-conflict-1",
    ]);

    expect(new LockError({ message: "held", lockPath: "/tmp/lock" }).lockPath).toBe("/tmp/lock");
  });
});
