import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { ADAPTER_REGISTRY } from "../src/adapters";
import { withTempDir, writeTextFile } from "./helpers";

describe("harness adapters", () => {
  test("registers all six adapter ids", () => {
    expect(Object.keys(ADAPTER_REGISTRY).sort()).toEqual(["antigravity", "claude-code", "codex", "cursor", "grok", "opencode"]);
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

  test("Grok Build patches mcp_servers while preserving unrelated TOML and redacting parse details", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "config.toml");
      await writeTextFile(file, '# Grok settings\nmodel = "grok-1"\n\n[mcp_servers.old]\ncommand = "node"\nargs = ["old.js"]\n\n[features]\nfast = true\n');
      const doc = await ADAPTER_REGISTRY.grok.readDocument(file);
      doc.setEntry("fresh", ADAPTER_REGISTRY.grok.encodeMcp("fresh", { command: "node", args: ["new.js"] }));
      expect(doc.render()).toContain("# Grok settings");
      expect(doc.render()).toContain('[features]\nfast = true');
      expect(doc.readEntries().map((entry) => entry.id)).toEqual(["fresh", "old"]);
      await writeTextFile(file, 'token = "PRIVATE_FIXTURE_VALUE"\ninvalid = [');
      try { await ADAPTER_REGISTRY.grok.readDocument(file); throw new Error("expected TOML parse failure"); }
      catch (error) {
        expect(String(error)).not.toContain("PRIVATE_FIXTURE_VALUE");
        expect((error as Error).message).toContain("invalid TOML config");
      }
    });
  });

  test("Grok Build encodes and decodes native stdio, HTTP, and SSE MCP entries", () => {
    const adapter = ADAPTER_REGISTRY.grok;
    expect(adapter.encodeMcp("local", { command: "node", args: ["server.js"], env: { MODE: "fixture" } })).toEqual({ command: "node", args: ["server.js"], env: { MODE: "fixture" }, enabled: true });
    expect(adapter.encodeMcp("remote", { url: "https://mcp.example/mcp", headers: { "x-mode": "fixture" } })).toEqual({ url: "https://mcp.example/mcp", headers: { "x-mode": "fixture" }, enabled: true });
    expect(adapter.encodeMcp("events", { transport: "sse", url: "https://mcp.example/events", headers: { "x-mode": "fixture" } })).toEqual({ type: "sse", url: "https://mcp.example/events", headers: { "x-mode": "fixture" }, enabled: true });
    expect(adapter.decodeMcp("events", { type: "sse", url: "https://mcp.example/events", headers: { "x-mode": "fixture" }, enabled: false })).toEqual({ transport: "sse", url: "https://mcp.example/events", headers: { "x-mode": "fixture" }, enabled: false });
  });

  test("Grok path identity treats a tilde config as the same file as its absolute path", async () => {
    await withTempDir(async (home) => {
      const { grokPathIdentity } = await import("../src/adapters/grok");
      const config = path.join(home, ".grok", "config.toml");
      await fs.mkdir(path.dirname(config), { recursive: true });
      await fs.writeFile(config, "model = \"fixture\"\n");
      const previousHome = process.env.HOME;
      const previousProfile = process.env.USERPROFILE;
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      try {
        expect(await grokPathIdentity("~/.grok/config.toml")).toBe(await grokPathIdentity(config));
      } finally {
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
        if (previousProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = previousProfile;
      }
    });
  });

  test("Grok Build defaults to GROK_HOME and resolves a binary outside PATH", async () => {
    await withTempDir(async (home) => {
      const { resolveGrokExecutable, resolveGrokHome } = await import("../src/adapters/grok");
      const grokHome = path.join(home, "custom-grok-home");
      const binary = path.join(grokHome, "bin", process.platform === "win32" ? "grok.exe" : "grok");
      await fs.mkdir(path.dirname(binary), { recursive: true });
      await fs.writeFile(binary, "fixture binary");
      if (process.platform !== "win32") await fs.chmod(binary, 0o755);
      expect(resolveGrokHome(home, { GROK_HOME: grokHome })).toBe(grokHome);
      expect((await resolveGrokExecutable(home, { HOME: home, GROK_HOME: grokHome }, async () => null))).toBe(await fs.realpath(binary));
    });
  });

  test("discovers Grok Build and standalone Cursor together using GROK_HOME", async () => {
    await withTempDir(async (home) => {
      const grokHome = path.join(home, "grok-data");
      const grokConfig = path.join(grokHome, "config.toml");
      const cursorConfig = path.join(home, ".cursor", "mcp.json");
      await writeTextFile(grokConfig, '[mcp_servers.native]\ncommand = "node"\nargs = ["fixture.js"]\n');
      await writeTextFile(cursorConfig, '{"mcpServers":{"cursor-native":{"command":"node"}}}\n');
      const { discoverTargets } = await import("../src/adapters/discover");
      const targets = await discoverTargets({ homeDir: home, env: { HOME: home, GROK_HOME: grokHome } });
      expect(targets.map((target) => target.adapter).sort()).toEqual(["cursor", "grok"]);
      expect(targets.find((target) => target.adapter === "grok")).toEqual({ id: expect.stringMatching(/^grok-/), adapter: "grok", config: grokConfig, skills: path.join(grokHome, "skills") });
    });
  });

  test("T3 Grok profiles use public settings and their configured executable outside PATH", async () => {
    await withTempDir(async (home) => {
      const t3Home = path.join(home, "t3-data");
      const grokHome = path.join(home, "grok-profile");
      const cursorHome = path.join(home, ".cursor");
      const otherHome = path.join(home, "other-profile");
      const binary = path.join(home, "managed-install", process.platform === "win32" ? "grok.exe" : "grok");
      const modernBinary = path.join(home, "modern-install", path.basename(binary));
      await writeTextFile(path.join(grokHome, "config.toml"), '[mcp_servers.native]\ncommand = "node"\n');
      await writeTextFile(path.join(cursorHome, "mcp.json"), "{}\n");
      await writeTextFile(path.join(otherHome, "config.toml"), "");
      await writeTextFile(binary, "fixture binary");
      await writeTextFile(modernBinary, "fixture binary");
      if (process.platform !== "win32") await Promise.all([fs.chmod(binary, 0o755), fs.chmod(modernBinary, 0o755)]);
      await writeTextFile(path.join(t3Home, "userdata", "settings.json"), JSON.stringify({
        providerInstances: {
          cursor: { driver: "cursor", displayName: "Grok Build", config: { binaryPath: binary }, environment: [{ name: "GROK_HOME", value: grokHome, sensitive: false }] },
          native: { driver: "grok", config: { binaryPath: modernBinary.replace(/\.exe$/, "") }, environment: [{ name: "GROK_HOME", value: grokHome }] },
          desktop: { driver: "cursor", displayName: "Cursor", environment: [{ name: "GROK_HOME", value: otherHome }] },
          private: { driver: "grok", config: { binaryPath: binary }, environment: [{ name: "GROK_HOME", value: otherHome, sensitive: true }] },
          disabled: { driver: "grok", enabled: false, environment: [{ name: "GROK_HOME", value: otherHome }] },
        },
      }));
      const { discoverTargets } = await import("../src/adapters/discover");
      const { resolveGrokExecutable } = await import("../src/adapters/grok");
      const env = { HOME: home, USERPROFILE: home, T3CODE_HOME: t3Home };
      const targets = await discoverTargets({ homeDir: home, env });
      expect(targets.map((target) => target.adapter).sort()).toEqual(["cursor", "grok"]);
      expect(targets.find((target) => target.adapter === "grok")).toEqual({
        id: expect.stringMatching(/^grok-/),
        adapter: "grok",
        config: path.join(grokHome, "config.toml"),
        skills: path.join(grokHome, "skills"),
      });
      const sameHome = await discoverTargets({ homeDir: home, env: { ...env, GROK_HOME: grokHome } });
      expect(sameHome).toEqual(targets);
      expect(await resolveGrokExecutable(home, env, async () => null, "~/grok-profile")).toBe(await fs.realpath(modernBinary));
      await fs.rm(modernBinary);
      expect(await resolveGrokExecutable(home, env, async () => null, grokHome)).toBe(await fs.realpath(binary));
      expect(await resolveGrokExecutable(home, env, async () => null)).toBeNull();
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

  test("discoverTargets requires config files to be files and skills paths to be directories", async () => {
    await withTempDir(async (home) => {
      await fs.mkdir(path.join(home, ".claude.json"), { recursive: true });
      await writeTextFile(path.join(home, ".claude", "skills"), "not a directory\n");
      await fs.mkdir(path.join(home, ".codex", "skills"), { recursive: true });
      const { discoverTargets } = await import("../src/adapters/discover");
      const targets = await discoverTargets({ homeDir: home, sourcesOnly: true });
      expect(targets.map((target) => target.id)).toEqual(["codex"]);
    });
  });

  test("identifies provider-default MCPs per adapter without matching user-added MCPs", async () => {
    const { detectShadowMcps, isProviderDefaultMcp } = await import("../src/adapters/discover");

    // Codex built-ins and bundled binaries
    expect(isProviderDefaultMcp("codex", { id: "node_repl", value: { command: "C:\\Users\\Ethan\\AppData\\Local\\OpenAI\\Codex\\bin\\abc123\\node_repl.exe", args: [] } })).toBe(true);
    expect(isProviderDefaultMcp("codex", { id: "node_repl", value: { enabled: false } })).toBe(true);
    expect(isProviderDefaultMcp("codex", { id: "codex_apps", value: { url: "https://example.test/apps" } })).toBe(true);
    expect(isProviderDefaultMcp("codex", { id: "codex_app", value: { command: "codex" } })).toBe(true);
    expect(isProviderDefaultMcp("codex", { id: "bundled_helper", value: { command: "/Applications/Codex.app/Contents/Resources/helper" } })).toBe(true);
    expect(isProviderDefaultMcp("codex", { id: "bundled_plugin", value: { command: "/home/user/.codex/plugins/cache/openai-bundled/browser/run" } })).toBe(true);
    expect(isProviderDefaultMcp("codex", { id: "github", value: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] } })).toBe(false);
    expect(isProviderDefaultMcp("codex", { id: "openaiDeveloperDocs", value: { url: "https://developers.openai.com/mcp" } })).toBe(false);

    // Claude Code reserved built-ins
    expect(isProviderDefaultMcp("claude-code", { id: "claude-in-chrome", value: { command: "claude" } })).toBe(true);
    expect(isProviderDefaultMcp("claude-code", { id: "computer-use", value: { command: "claude" } })).toBe(true);
    expect(isProviderDefaultMcp("claude-code", { id: "workspace", value: { command: "claude" } })).toBe(true);
    expect(isProviderDefaultMcp("claude-code", { id: "Claude Preview", value: { command: "claude" } })).toBe(true);
    expect(isProviderDefaultMcp("claude-code", { id: "Claude Browser", value: { command: "claude" } })).toBe(true);
    expect(isProviderDefaultMcp("claude-code", { id: "node_repl", value: { command: "node" } })).toBe(false);
    expect(isProviderDefaultMcp("claude-code", { id: "linear", value: { url: "https://mcp.linear.app/mcp" } })).toBe(false);

    // Cursor built-ins
    expect(isProviderDefaultMcp("cursor", { id: "cursor-ide-browser", value: { command: "cursor" } })).toBe(true);
    expect(isProviderDefaultMcp("cursor", { id: "cursor-browser-extension", value: { command: "cursor" } })).toBe(true);
    expect(isProviderDefaultMcp("cursor", { id: "playwright", value: { command: "npx", args: ["@playwright/mcp"] } })).toBe(false);

    // Antigravity / OpenCode
    const entry = { id: "t3-code", value: { command: "node" } };
    expect(isProviderDefaultMcp("antigravity", entry, "t3-antigravity-test")).toBe(true);
    expect(isProviderDefaultMcp("antigravity", entry, "antigravity")).toBe(false);
    expect(isProviderDefaultMcp("antigravity", { id: "github", value: { httpUrl: "https://api.githubcopilot.com/mcp/" } })).toBe(false);
    expect(isProviderDefaultMcp("opencode", { id: "node_repl", value: { type: "local", command: ["node"] } })).toBe(false);

    // Shadow MCP detection ignores provider defaults across targets while still flagging duplicate user MCPs
    const shadows = await detectShadowMcps(
      [
        { id: "t3-antigravity-a", adapter: "antigravity", config: "/tmp/a.json", skills: "/tmp/a-skills" },
        { id: "t3-antigravity-b", adapter: "antigravity", config: "/tmp/b.json", skills: "/tmp/b-skills" },
      ],
      {
        entriesByTarget: new Map([
          ["t3-antigravity-a", [{ id: "t3-code", value: { command: "node" } }, { id: "shared-user", value: { command: "node" } }]],
          ["t3-antigravity-b", [{ id: "t3-code", value: { command: "node" } }, { id: "shared-user", value: { command: "node" } }]],
        ]),
      },
    );
    expect(shadows.map((item) => item.mcpId)).toEqual(["shared-user", "shared-user"]);
  });
});
