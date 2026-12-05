import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { ADAPTER_REGISTRY } from "../src/adapters";
import { withTempDir, writeTextFile } from "./helpers";

describe("harness adapters", () => {
  test("registers all six adapter ids", () => {
    expect(Object.keys(ADAPTER_REGISTRY).sort()).toEqual(["antigravity", "claude-code", "codex", "cursor", "grok", "opencode"]);
  });

  test("every adapter exposes its id, display name and default paths", () => {
    const home = path.resolve("home", "tester");
    for (const id of Object.keys(ADAPTER_REGISTRY) as (keyof typeof ADAPTER_REGISTRY)[]) {
      const adapter = ADAPTER_REGISTRY[id];
      expect(adapter.id).toBe(id);
      expect(adapter.displayName.length).toBeGreaterThan(0);
    }
    expect(ADAPTER_REGISTRY["claude-code"].defaultPaths(home)).toEqual({ id: "claude-code", config: path.join(home, ".claude.json"), skills: path.join(home, ".claude", "skills") });
    expect(ADAPTER_REGISTRY.codex.defaultPaths(home)).toEqual({ id: "codex", config: path.join(home, ".codex", "config.toml"), skills: path.join(home, ".codex", "skills") });
    expect(ADAPTER_REGISTRY.cursor.defaultPaths(home)).toEqual({ id: "cursor", config: path.join(home, ".cursor", "mcp.json"), skills: path.join(home, ".cursor", "skills") });
    expect(ADAPTER_REGISTRY.opencode.defaultPaths(home)).toEqual({ id: "opencode", config: path.join(home, ".config", "opencode", "opencode.json"), skills: path.join(home, ".config", "opencode", "skills") });
    expect(ADAPTER_REGISTRY.antigravity.defaultPaths(home)).toEqual({ id: "antigravity", config: path.join(home, ".gemini", "config", "mcp_config.json"), skills: path.join(home, ".gemini", "skills") });
    expect(ADAPTER_REGISTRY.grok.defaultPaths(home, {})).toEqual({ id: "grok", adapter: "grok", config: path.join(home, ".grok", "config.toml"), skills: path.join(home, ".grok", "skills") });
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

  test("Grok Build defaults to GROK_HOME", async () => {
    await withTempDir(async (home) => {
      const { resolveGrokHome } = await import("../src/adapters/grok");
      const grokHome = path.join(home, "custom-grok-home");
      const binary = path.join(grokHome, "bin", process.platform === "win32" ? "grok.exe" : "grok");
      await fs.mkdir(path.dirname(binary), { recursive: true });
      await fs.writeFile(binary, "fixture binary");
      if (process.platform !== "win32") await fs.chmod(binary, 0o755);
      expect(resolveGrokHome(home, { GROK_HOME: grokHome })).toBe(grokHome);
    });
  });

  test("discovers Grok Build and standalone Cursor together using GROK_HOME", async () => {
    await withTempDir(async (home) => {
      const grokHome = path.join(home, "grok-data");
      const grokConfig = path.join(grokHome, "config.toml");
      const cursorConfig = path.join(home, ".cursor", "mcp.json");
      await writeTextFile(grokConfig, 'model = "grok-1"\n');
      await writeTextFile(cursorConfig, "{}\n");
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
      await writeTextFile(path.join(grokHome, "config.toml"), 'model = "grok-1"\n');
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
    });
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

  test("discovers a T3 Antigravity provider that has skills but no MCP config", async () => {
    await withTempDir(async (home) => {
      const provider = path.join(home, ".t3", "userdata", "providers", "antigravity", "hash-skills");
      await fs.mkdir(path.join(provider, "config", "skills"), { recursive: true });
      const { findT3AntigravityTargets } = await import("../src/adapters/antigravity");
      const targets = await findT3AntigravityTargets(home);
      expect(targets.map((target) => target.id)).toContain("t3-antigravity-hash-skills");
      expect(targets.find((target) => target.id === "t3-antigravity-hash-skills")?.config).toBe(path.join(provider, "config", "mcp_config.json"));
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
      await writeTextFile(standalone, "{}\n");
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
});
