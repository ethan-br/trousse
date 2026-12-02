import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { ADAPTER_REGISTRY } from "../src/adapters";
import { withTempDir, writeTextFile } from "./helpers";

describe("harness adapters", () => {
  test("registers all five adapter ids", () => {
    expect(Object.keys(ADAPTER_REGISTRY).sort()).toEqual(["antigravity", "claude-code", "codex", "cursor", "opencode"]);
  });

  test("Codex patches one nested table and preserves comments and unrelated settings", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "config.toml");
      const original = '# keep this comment\nmodel = "gpt-5"\n\n[mcp_servers.old]\ncommand = "old"\n\n[features]\nfast = true\n';
      await writeTextFile(file, original);
      const doc = await ADAPTER_REGISTRY.codex.readDocument(file);
      doc.setEntry("fresh", { command: "node", args: ["server.js"], env: { TOKEN: "hidden" } });
      const output = doc.render();
      expect(output).toContain("# keep this comment");
      expect(output).toContain("[features]");
      expect(output).toContain("[mcp_servers.fresh]");
      expect(doc.readEntries().map((entry) => entry.id)).toEqual(["fresh", "old"]);
    });
  });

  test("Cursor JSONC preserves comments and trailing commas", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "mcp.json");
      await writeTextFile(file, '{\n  // existing note\n  "mcpServers": { "old": { "command": "x", }, },\n}\n');
      const doc = await ADAPTER_REGISTRY.cursor.readDocument(file);
      doc.setEntry("new", { command: "node", args: [] });
      expect(doc.render()).toContain("// existing note");
      expect(doc.readEntries().map((entry) => entry.id)).toEqual(["new", "old"]);
    });
  });

  test("OpenCode writes top level mcp and reports legacy servers", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "opencode.json");
      await writeTextFile(file, '{"mcp":{"servers":{"legacy":{"command":"x"}}}}\n');
      const doc = await ADAPTER_REGISTRY.opencode.readDocument(file);
      expect(doc.legacyEntries).toEqual(["legacy"]);
      doc.setEntry("new", { type: "local", command: ["node"] });
      expect(doc.readEntries().map((entry) => entry.id)).toEqual(["new"]);
      expect(doc.render()).toContain('"servers"');
    });
  });


  test("Codex updates and removes nested server tables while preserving next-section comments", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "config.toml");
      await writeTextFile(file, '[mcp_servers.demo]\ncommand = "old"\n\n[mcp_servers.demo.env]\nTOKEN = "old"\n\n[mcp_servers.demo.http_headers]\nAuthorization = "old"\n\n# keep feature comment\n[features]\nfast = true\n');
      const doc = await ADAPTER_REGISTRY.codex.readDocument(file);
      doc.setEntry("demo", { command: "new", env: { NEW: "yes" } });
      expect(doc.render()).not.toContain("http_headers");
      expect(doc.render()).toContain("# keep feature comment");
      expect(doc.render()).toContain("[features]");
      doc.removeEntry("demo");
      expect(doc.readEntries()).toEqual([]);
      expect(doc.render()).toContain("# keep feature comment");
      expect(doc.render()).toContain("[features]");
    });
  });

  test("Codex parse diagnostics redact offending source", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "config.toml");
      await writeTextFile(file, 'token = "TOP_SECRET_VALUE"\ninvalid = [');
      try { await ADAPTER_REGISTRY.codex.readDocument(file); throw new Error("expected parse failure"); }
      catch (error) {
        expect(String(error)).not.toContain("TOP_SECRET_VALUE");
        expect((error as Error).message).toContain("invalid TOML config");
      }
    });
  });

  test("JSONC removes the sole property from a trailing-comma object cleanly", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "mcp.json");
      await writeTextFile(file, '{"mcpServers":{"demo":{"command":"node"},}}');
      const doc = await ADAPTER_REGISTRY.cursor.readDocument(file);
      doc.removeEntry("demo");
      expect(doc.readEntries()).toEqual([]);
      expect(() => JSON.parse(doc.render())).not.toThrow();
    });
  });

  test("OpenCode keeps a top-level MCP named servers visible", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "opencode.json");
      await writeTextFile(file, '{"mcp":{"servers":{"type":"local","command":["node"]}}}');
      const doc = await ADAPTER_REGISTRY.opencode.readDocument(file);
      expect(doc.legacyEntries).toEqual([]);
      expect(doc.readEntries().map((entry) => entry.id)).toEqual(["servers"]);
    });
  });

  test("Antigravity has no native OAuth or env interpolation", () => {
    const adapter = ADAPTER_REGISTRY.antigravity;
    expect(adapter.capabilities.supportsRemoteOAuth).toBe(false);
    expect(adapter.capabilities.supportsEnvInterpolation).toBe(false);
  });

  test("T3 provider discovery resolves provider scoped config and skill paths", async () => {
    await withTempDir(async (home) => {
      const provider = path.join(home, ".t3", "userdata", "providers", "antigravity", "hash123");
      await fs.mkdir(path.join(provider, "config"), { recursive: true });
      await fs.writeFile(path.join(provider, "config", "mcp_config.json"), "{}\n");
      const { findT3AntigravityTargets } = await import("../src/adapters/antigravity");
      const targets = await findT3AntigravityTargets(home);
      expect(targets[0]?.config).toBe(path.join(provider, "config", "mcp_config.json"));
      expect(targets[0]?.skills).toBe(path.join(provider, "config", "skills"));
    });
  });
});
