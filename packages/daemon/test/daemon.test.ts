import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateServiceManifest } from "../src/service";
import { TrousseDaemon } from "../src/daemon";
import { makeVaultService, generateVaultKey } from "@trousse/proxy";

describe("user service manifests", () => {
  test("generates all supported platform manifests", () => {
    expect(generateServiceManifest({ platform: "darwin", homeDir: "/home/test" }).contents).toContain("dev.trousse.daemon");
    expect(generateServiceManifest({ platform: "linux", homeDir: "/home/test" }).path).toContain("systemd");
    expect(generateServiceManifest({ platform: "win32", homeDir: "C:/Users/test" }).contents).toContain("TrousseDaemon");
  });
});
describe("daemon lifecycle", () => {
  test("writes state, serves health and removes state on stop", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-")); const vault = makeVaultService(path.join(dir, "vault.json"), generateVaultKey()); const daemon = new TrousseDaemon({ stateDir: dir, mcps: {}, vault });
    try {
      const handle = await daemon.start(); const state = JSON.parse(await readFile(handle.statePath, "utf8")); expect(state.port).toBe(handle.port); expect(state.proxyToken).toBe(handle.proxyToken);
      const response = await fetch(`http://127.0.0.1:${handle.port}/health`); expect(await response.json()).toEqual({ status: "ok", mcps: [] });
      await handle.stop(); await expect(readFile(handle.statePath, "utf8")).rejects.toThrow();
    } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
  });
});
