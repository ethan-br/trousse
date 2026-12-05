import { describe, expect, test } from "bun:test";
import { decodeSnapshot } from "../src/backend";
import { validateSnapshotPaths } from "../src/hub/peer-client";
import { decodeHubMessage } from "../src/hub/protocol";

describe("Hub snapshot path validation", () => {
  test("accepts only portable files in shared and paired machine scopes", () => {
    expect(() => validateSnapshotPaths(["shared/config.json", "machines/machine-a/skills/demo/SKILL.md"], "machine-a")).not.toThrow();
    expect(() => validateSnapshotPaths(["machines/machine-b/config.json"], "machine-a")).toThrow("unsafe snapshot path");
    expect(() => validateSnapshotPaths(["other/file"], "machine-a")).toThrow("unsafe snapshot path");
    expect(() => validateSnapshotPaths(["shared/../outside"], "machine-a")).toThrow("unsafe snapshot path");
  });

  test("rejects case-insensitive collisions and file-directory prefixes", () => {
    expect(() => validateSnapshotPaths(["shared/Skill.md", "shared/skill.md"], "machine-a")).toThrow("case-insensitive");
    expect(() => validateSnapshotPaths(["shared/asset", "shared/asset/icon.png"], "machine-a")).toThrow("file/directory");
  });
});

describe("legacy Hub payloads", () => {
  test("ignores vault fields from older Hubs instead of rejecting the message", () => {
    expect(decodeHubMessage({ type: "welcome", revision: "r1", machineId: "m1", vaultRevision: "v1" })).toEqual({ type: "welcome", revision: "r1", machineId: "m1" });
    expect(decodeHubMessage({ type: "store_updated", revision: "r2", vaultRevision: "v2" })).toEqual({ type: "store_updated", revision: "r2" });
    expect(decodeSnapshot({ revision: "r1", files: {}, vault: "{\"revision\":1}", vaultRevision: "v1" })).toEqual({ revision: "r1", files: {} });
  });
});
