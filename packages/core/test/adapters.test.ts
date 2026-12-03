import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { ADAPTER_REGISTRY } from "../src/adapters";
import { withTempDir, writeTextFile } from "./helpers";

describe("harness adapters", () => {
  test("registers all five adapter ids", () => {
    expect(Object.keys(ADAPTER_REGISTRY).sort()).toEqual(["antigravity", "claude-code", "codex", "cursor", "opencode"]);
  });

  test("discovers an installed CLI even when it has no user config or skills directory", async () => {
    if (process.platform === "win32") return;
    await withTempDir(async (machineHome) => {
      const daemonHome = path.join(machineHome, "service-home");
      const bin = path.join(machineHome, "bin");
      await fs.mkdir(bin, { recursive: true });
      const codex = path.join(bin, "codex");
      await fs.writeFile(codex, "placeholder");
      await fs.chmod(codex, 0o755);
      const { discoverTargets } = await import("../src/adapters/discover");
      const targets = await discoverTargets({ homeDir: machineHome, env: { HOME: daemonHome, PATH: bin } });
      expect(targets).toContainEqual({
        id: "codex",
        adapter: "codex",
        config: path.join(machineHome, ".codex", "config.toml"),
        skills: path.join(machineHome, ".codex", "skills"),
      });
    });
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

  test("OpenCode refuses legacy layout writes without changing existing servers", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "opencode.json");
      await writeTextFile(file, '{"mcp":{"servers":{"legacy":{"command":"x"}}}}\n');
      const doc = await ADAPTER_REGISTRY.opencode.readDocument(file);
      expect(doc.legacyEntries).toEqual(["legacy"]);
      expect(() => doc.setEntry("new", { type: "local", command: ["node"] })).toThrow("migrate entries");
      expect(doc.render()).toContain('"legacy"');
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

  test("Codex does not mistake multiline string contents for TOML tables", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "config.toml");
      await writeTextFile(file, '[mcp_servers.demo.env]\nPROMPT = """first line\n[not_a_table]\nlast line"""\n\n[other]\nvalue = true\n');
      const doc = await ADAPTER_REGISTRY.codex.readDocument(file);
      doc.setEntry("fresh", { command: "new" });
      expect(doc.render()).toContain("[not_a_table]");
      expect(doc.render()).toContain("[other]");
    });
  });

  test("Codex updates and removes server tables before commented table and array headers", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "config.toml");
      await writeTextFile(file, '[mcp_servers.demo]\ncommand = "old"\n\n[features] # user settings\nfast = true\n\n[[items]] # comment\nname = "kept"\n');
      const doc = await ADAPTER_REGISTRY.codex.readDocument(file);
      doc.setEntry("demo", { command: "new" });
      expect(doc.render()).toContain("[features] # user settings");
      expect(doc.render()).toContain("[[items]] # comment");
      expect(doc.render()).toContain('command = "new"');
      doc.removeEntry("demo");
      expect(doc.render()).not.toContain("[mcp_servers.demo]");
      expect(doc.render()).toContain("[features] # user settings");
      expect(doc.render()).toContain("[[items]] # comment");
    });
  });

  test("OpenCode refuses to mix a new MCP into an empty nested servers container", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "opencode.json");
      await writeTextFile(file, '{"mcp":{"servers":{}}}\n');
      const doc = await ADAPTER_REGISTRY.opencode.readDocument(file);
      expect(() => doc.setEntry("demo", { type: "local", command: ["node"] })).toThrow("migrate entries");
      const parsed = JSON.parse(doc.render()) as { mcp: Record<string, unknown> };
      expect(parsed.mcp).toHaveProperty("servers", {});
      expect(parsed.mcp).not.toHaveProperty("demo");
    });
  });

  test("JSONC trailing comma repair preserves UTF-16 offsets after an emoji comment", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "mcp.json");
      await writeTextFile(file, '{\n  // 😀 note\n  "mcpServers": {\n    "demo": { "command": "node" },\n  },\n}\n');
      const doc = await ADAPTER_REGISTRY.cursor.readDocument(file);
      doc.removeEntry("demo");
      expect(doc.render()).toContain("😀 note");
      await writeTextFile(file, doc.render());
      expect((await ADAPTER_REGISTRY.cursor.readDocument(file)).readEntries()).toEqual([]);
    });
  });

  test("strict JSON documents remain strict after editing", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "claude.json");
      await writeTextFile(file, '{"mcpServers":{"old":{"command":"node"}}}');
      const doc = await ADAPTER_REGISTRY["claude-code"].readDocument(file);
      doc.setEntry("new", { command: "next" });
      await writeTextFile(file, doc.render());
      expect((await ADAPTER_REGISTRY["claude-code"].readDocument(file)).readEntries().map((entry) => entry.id)).toEqual(["new", "old"]);
    });
  });

  test("OpenCode legacy servers cannot be clobbered by an MCP named servers", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "opencode.json");
      await writeTextFile(file, '{"mcp":{"servers":{"legacy":{"command":"keep"}}}}');
      const doc = await ADAPTER_REGISTRY.opencode.readDocument(file);
      expect(() => doc.setEntry("servers", { command: ["replace"] })).toThrow("migrate entries");
      expect(doc.render()).toContain('"legacy"');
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

  test("Antigravity encodes a remote MCP as httpUrl and preserves headers", () => {
    const encoded = ADAPTER_REGISTRY.antigravity.encodeMcp("demo", { url: "http://127.0.0.1:9/mcp/antigravity/demo", headers: { "x-trousse-proxy-token": "a".repeat(24) } });
    expect(encoded).toEqual({ httpUrl: "http://127.0.0.1:9/mcp/antigravity/demo", headers: { "x-trousse-proxy-token": "a".repeat(24) } });
    expect(encoded).not.toHaveProperty("serverUrl");
  });

  test("OpenCode disables native OAuth when the remote MCP is proxied", () => {
    const proxied = ADAPTER_REGISTRY.opencode.encodeMcp("demo", { url: "http://127.0.0.1:9/mcp/opencode/demo", headers: { "x-trousse-proxy-token": "a".repeat(24) } });
    expect(proxied).toMatchObject({ type: "remote", oauth: false });
    expect(ADAPTER_REGISTRY.opencode.encodeMcp("demo", { url: "https://mcp.example/mcp" })).not.toHaveProperty("oauth");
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

  test("invalid Antigravity provider config directory does not suppress standalone Gemini", async () => {
    await withTempDir(async (home) => {
      const providerConfig = path.join(home, ".t3", "userdata", "providers", "antigravity", "hash-dir", "config", "mcp_config.json");
      await fs.mkdir(providerConfig, { recursive: true });
      await writeTextFile(path.join(home, ".gemini", "config", "mcp_config.json"), "{}\n");
      const { discoverTargets } = await import("../src/adapters/discover");
      const targets = await discoverTargets({ homeDir: home });
      expect(targets.some((target) => target.id === "antigravity")).toBe(true);
      expect(targets.some((target) => target.id.startsWith("t3-antigravity-"))).toBe(false);
    });
  });

  test("a provider config symlink does not suppress standalone Antigravity discovery", async () => {
    await withTempDir(async (home) => {
      const standalone = path.join(home, ".gemini", "config", "mcp_config.json");
      await writeTextFile(standalone, '{"mcpServers":{}}');
      const provider = path.join(home, ".t3", "userdata", "providers", "antigravity", "hash-link");
      await fs.mkdir(path.join(provider, "config", "skills"), { recursive: true });
      await fs.symlink(standalone, path.join(provider, "config", "mcp_config.json"));
      const { discoverTargets } = await import("../src/adapters/discover");
      const targets = await discoverTargets({ homeDir: home });
      expect(targets.some((target) => target.id === "antigravity")).toBe(true);
      expect(targets.some((target) => target.id === "t3-antigravity-hash-link")).toBe(false);
    });
  });
});
