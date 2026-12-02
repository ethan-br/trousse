import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { McpConfig, ScopeManifest } from "@trousse/core";
import { resolveScope } from "../../core/src/resolver";
import { api, setCsrfToken } from "../src/api";
import { clearGuidedTransportBuffers, clearMcpTransportFields, initialSkillEnabled, seedMcpDraft } from "../src/lib/editor-state";
import { generateServiceWorker } from "../src/lib/service-worker";
import { canApplyWriteSnapshot } from "../src/lib/scope-snapshot";
import { mergeScopeEntry } from "../src/lib/scope-resolution";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; setCsrfToken(undefined); });

describe("round three review contracts", () => {
  test("machine MCP drafts contain only the machine fragment and skill false overrides inherited true", () => {
    const inherited = { transport: "stdio", command: "shared", targets: ["codex"] } as McpConfig;
    expect(seedMcpDraft(undefined, inherited, true)).toEqual({});
    expect(seedMcpDraft({ command: "machine" } as McpConfig, inherited, true)).toEqual({ command: "machine" });
    expect(seedMcpDraft(undefined, inherited, false)).toMatchObject({ transport: "stdio", command: "" });
    expect(initialSkillEnabled(false, true)).toBe(false);
    expect(initialSkillEnabled(true, false)).toBe(true);
  });

  test("transport switches clear incompatible draft fields and guided buffers", () => {
    const stdio = clearMcpTransportFields({ command: "node", args: ["x"], env: { A: "b" }, env_refs: ["A"], cwd: "/tmp", url: "https://old", headers: { X: "y" }, oauth: true } as unknown as McpConfig, "streamable-http");
    expect(stdio).not.toHaveProperty("command");
    expect(stdio).not.toHaveProperty("env");
    expect(stdio).toMatchObject({ url: "https://old", headers: { X: "y" } });
    const remote = clearMcpTransportFields({ url: "https://old", headers: { X: "y" }, header_refs: { X: "SECRET" }, bearer_env: "TOKEN", command: "node" } as McpConfig, "stdio");
    expect(remote).not.toHaveProperty("url");
    expect(remote).not.toHaveProperty("headers");
    expect(clearGuidedTransportBuffers({ env: "A=b", headers: "X=y", header_refs: "X=TOKEN" }, "streamable-http")).toEqual({ env: "", headers: "X=y", header_refs: "X=TOKEN" });
    expect(clearGuidedTransportBuffers({ env: "A=b", headers: "X=y", header_refs: "X=TOKEN" }, "stdio")).toEqual({ env: "A=b", headers: "", header_refs: "" });
  });

  test("per-harness override merge matches core resolveScope with implicit transport inference", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "trousse-web-resolver-"));
    try {
      await mkdir(path.join(root, "shared"), { recursive: true });
      await mkdir(path.join(root, "machines", "m1"), { recursive: true });
      const shared: ScopeManifest = { mcps: { server: { targets: ["codex"], overrides: { codex: { url: "https://shared", headers: { Authorization: "Bearer secret" } } } } } };
      const machine: ScopeManifest = { mcps: { server: { overrides: { codex: { command: "node" } } } } };
      await writeFile(path.join(root, "shared", "config.json"), JSON.stringify(shared));
      await writeFile(path.join(root, "machines", "m1", "config.json"), JSON.stringify(machine));
      const web = mergeScopeEntry(shared.mcps?.server as Record<string, unknown>, machine.mcps?.server as Record<string, unknown>);
      const resolved = await resolveScope(root, "m1");
      const coreSpec = resolved.mcps.server?.specs.codex;
      expect(coreSpec).toMatchObject({ transport: "stdio", command: "node" });
      expect(coreSpec).not.toHaveProperty("url");
      expect(coreSpec).not.toHaveProperty("headers");
      expect((web.overrides as Record<string, Record<string, unknown>>).codex).toMatchObject({ command: "node", transport: "stdio" });
      expect((web.overrides as Record<string, Record<string, unknown>>).codex).not.toHaveProperty("url");
      expect((web.overrides as Record<string, Record<string, unknown>>).codex).not.toHaveProperty("headers");
      const sharedStdio: ScopeManifest = { mcps: { server: { targets: ["codex"], overrides: { codex: { command: "shared-node", args: ["x"] } } } } };
      const machineRemote: ScopeManifest = { mcps: { server: { overrides: { codex: { url: "https://machine" } } } } };
      await writeFile(path.join(root, "shared", "config.json"), JSON.stringify(sharedStdio));
      await writeFile(path.join(root, "machines", "m1", "config.json"), JSON.stringify(machineRemote));
      const reverseWeb = mergeScopeEntry(sharedStdio.mcps?.server as Record<string, unknown>, machineRemote.mcps?.server as Record<string, unknown>);
      const reverseCore = await resolveScope(root, "m1");
      expect(reverseCore.mcps.server?.specs.codex).toMatchObject({ transport: "streamable-http", url: "https://machine" });
      expect(reverseCore.mcps.server?.specs.codex).not.toHaveProperty("command");
      expect((reverseWeb.overrides as Record<string, Record<string, unknown>>).codex).toMatchObject({ transport: "streamable-http", url: "https://machine" });
      expect((reverseWeb.overrides as Record<string, Record<string, unknown>>).codex).not.toHaveProperty("command");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("a newer inventory generation rejects a delayed write snapshot", () => {
    expect(canApplyWriteSnapshot(4, 4)).toBe(true);
    expect(canApplyWriteSnapshot(4, 5)).toBe(false);
  });

  test("service worker generator precaches emitted assets and bypasses API URLs", () => {
    const sw = generateServiceWorker(["app-abc.js", "app-def.css"], "trousse-web-test");
    expect(sw).toContain("./assets/app-abc.js");
    expect(sw).toContain("./assets/app-def.css");
    expect(sw).toContain('url.pathname.startsWith("/api/")');
    expect(sw).toContain("url.pathname.includes(\"/api/\")");
  });

  test("bundle export uses shared 401 session expiry handling", async () => {
    let expired = false;
    const listener = () => { expired = true; };
    globalThis.addEventListener("trousse:auth-expired", listener);
    setCsrfToken("csrf-token");
    globalThis.fetch = (async () => new Response(JSON.stringify({ message: "expired" }), { status: 401 })) as unknown as typeof fetch;
    try { await expect(api.exportBundle()).rejects.toMatchObject({ status: 401 }); }
    finally { globalThis.removeEventListener("trousse:auth-expired", listener); }
    expect(expired).toBe(true);
  });
});
