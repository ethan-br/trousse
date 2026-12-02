import { describe, expect, test } from "bun:test";
import { validateSnapshotPaths } from "../src/hub/peer-client";

describe("Hub snapshot path validation", () => {
  test("accepts only portable files in shared and paired machine scopes", () => {
    expect(() => validateSnapshotPaths(["shared/config.json", "machines/machine-a/skills/demo/SKILL.md"], "machine-a")).not.toThrow();
    expect(() => validateSnapshotPaths(["machines/machine-b/config.json"], "machine-a")).toThrow("unsafe snapshot path");
    expect(() => validateSnapshotPaths(["vault/vault.enc.json"], "machine-a")).toThrow("unsafe snapshot path");
    expect(() => validateSnapshotPaths(["shared/../outside"], "machine-a")).toThrow("unsafe snapshot path");
  });

  test("rejects case-insensitive collisions and file-directory prefixes", () => {
    expect(() => validateSnapshotPaths(["shared/Skill.md", "shared/skill.md"], "machine-a")).toThrow("case-insensitive");
    expect(() => validateSnapshotPaths(["shared/asset", "shared/asset/icon.png"], "machine-a")).toThrow("file/directory");
  });
});
