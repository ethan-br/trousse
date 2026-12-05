import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HubPeerClient, validateSnapshotPaths } from "../src/hub/peer-client";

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

describe("Hub snapshot installation", () => {
  for (const manifestPath of ["shared/config.json", "shared/Config.json"]) {
    test(`rejects a legacy MCP manifest at ${manifestPath} before writing it to the cache`, async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "trousse-peer-legacy-manifest-"));
      const manifest = Buffer.from(JSON.stringify({ skills: {}, mcps: { legacy: { headers: { authorization: "Bearer peer-secret" } } } })).toString("base64");
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ revision: "r1", files: { [manifestPath]: { bytes: manifest, mode: 0o600 } } }) });
      try {
        const client = new HubPeerClient({ hubUrl: `http://127.0.0.1:${server.port}`, machineId: "peer-a" as never, token: "peer-token", cachePath: path.join(root, "cache") });
        await expect(client.pullSnapshot()).rejects.toThrow();
        await expect(readFile(path.join(root, "cache", ...manifestPath.split("/")))).rejects.toThrow();
      } finally { server.stop(true); await rm(root, { recursive: true, force: true }); }
    });
  }
});
