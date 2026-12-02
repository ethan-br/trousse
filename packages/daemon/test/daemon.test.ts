import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateServiceManifest } from "../src/service";
import { TrousseDaemon } from "../src/daemon";
import { makeVaultService, generateVaultKey } from "@trousse/proxy";

describe("user service manifests", () => {
  test("quotes special command arguments in native service formats", () => {
    const args = ["two words", 'a"quote', "\\backslash", "%h", "$HOME", "&<>"];
    const launch = generateServiceManifest({ platform: "darwin", homeDir: "/home/test", command: ["/opt/a&<>/daemon", ...args] }).contents;
    expect(launch).toContain("/opt/a&amp;&lt;&gt;/daemon"); expect(launch).toContain("two words"); expect(launch).toContain("a&quot;quote");
    const systemd = generateServiceManifest({ platform: "linux", homeDir: "/home/test", command: ["/opt/trousse daemon", ...args] }).contents;
    expect(systemd).toContain('"two words"'); expect(systemd).toContain('a\\"quote'); expect(systemd).toContain("%%h"); expect(systemd).toContain("$$HOME");
    const task = generateServiceManifest({ platform: "win32", homeDir: "C:/Users/test", command: ["C:/Program Files/a&<>.exe", ...args] }).contents;
    expect(task).toContain('xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"'); expect(task).toContain("a&amp;&lt;&gt;.exe"); expect(task).toContain("&quot;two words&quot;"); expect(task).toContain("&amp;&lt;&gt;");
  });
  test("generates all supported platform manifests", () => {
    expect(generateServiceManifest({ platform: "darwin", homeDir: "/home/test", command: ["/bin/echo", "test"] }).contents).toContain("dev.trousse.daemon");
    expect(generateServiceManifest({ platform: "linux", homeDir: "/home/test", command: ["/bin/echo", "test"] }).path).toContain("systemd");
    expect(generateServiceManifest({ platform: "win32", homeDir: "C:/Users/test", command: ["echo.exe", "test"] }).contents).toContain("TrousseDaemon");
  });
});
describe("daemon lifecycle", () => {
  test("writes state, serves health and removes state on stop", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-")); const vault = makeVaultService(path.join(dir, "vault.json"), generateVaultKey()); const daemon = new TrousseDaemon({ stateDir: dir, mcps: {}, vault });
    try {
      const [handle, concurrent] = await Promise.all([daemon.start(), daemon.start()]); expect(concurrent).toBe(handle); const state = JSON.parse(await readFile(handle.statePath, "utf8")); expect(state.port).toBe(handle.port); expect(state.proxyToken).toBe(handle.proxyToken);
      const response = await fetch(`http://127.0.0.1:${handle.port}/health`); expect(await response.json()).toEqual({ status: "ok", mcps: [] });
      await handle.stop(); await expect(readFile(handle.statePath, "utf8")).rejects.toThrow();
    } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
  });
});
