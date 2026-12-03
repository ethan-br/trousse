import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { ADAPTER_REGISTRY } from "../src/adapters";
import { acquireStateLock, adoptItems, applyPlan, listAdoptionTargets, planMachine, remapTarget, rollbackApplication, runDoctor, runVerify, type EngineContext } from "../src/engine";
import { canonicalJsonString, sha256Hex } from "../src/storage";
import { createStore, skillMarkdown, withTempDir, writeTextFile } from "./helpers";

describe("plan/apply/rollback", () => {
  test("applies a native MCP config, is idempotent, and rolls back", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const state = path.join(directory, "state");
      const config = path.join(directory, "codex", "config.toml");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "node", args: ["server.js"], enabled: true } } } });
      const ctx: EngineContext = { storeRoot: store, stateDir: state, machineId, targets: [{ id: "codex", adapter: "codex", config, skills: path.join(directory, "codex", "skills") }] };
      const plan = await planMachine(ctx);
      expect(plan.actions.some((item) => item.id === "demo" && item.action === "create")).toBe(true);
      const applied = await applyPlan(ctx, { expectedPlanDigest: plan.planDigest });
      expect(await fs.readFile(config, "utf8")).toContain("[mcp_servers.demo]");
      expect((await planMachine(ctx)).actions.some((item) => item.action === "create")).toBe(false);
      await rollbackApplication(ctx, applied.applicationId);
      await expect(fs.access(config)).rejects.toThrow();
    });
  });

  test("binds apply to planned destination snapshots", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const config = path.join(directory, "codex", "config.toml");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "node" } } } });
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [{ id: "codex", adapter: "codex", config, skills: path.join(directory, "codex", "skills") }] };
      const plan = await planMachine(ctx);
      await writeTextFile(config, "# changed after review\n");
      await expect(applyPlan(ctx, { expectedPlanDigest: plan.planDigest })).rejects.toThrow("plan changed since confirmation");
      expect(await fs.readFile(config, "utf8")).toBe("# changed after review\n");
    });
  });

  test("loads machine targets under the engine lock when a machine config path is supplied", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "node" } } } });
      const configuredTarget = { id: "codex", adapter: "codex", config: path.join(directory, "configured.toml"), skills: path.join(directory, "configured-skills") };
      const staleTarget = { id: "codex", adapter: "codex" as const, config: path.join(directory, "stale.toml"), skills: path.join(directory, "stale-skills") };
      const machineConfigPath = path.join(stateDir, "machine.json");
      await writeTextFile(machineConfigPath, JSON.stringify({ machine: machineId, sync: { mode: "folder", storePath: store }, targets: { codex: { adapter: "codex", config: configuredTarget.config, skills: configuredTarget.skills } } }));
      const plan = await planMachine({ storeRoot: store, stateDir, machineId, targets: [staleTarget], machineConfigPath });
      const realDir = await fs.realpath(directory);
      expect(plan.actions.some((action) => action.path === path.join(realDir, "configured.toml"))).toBe(true);
      expect(plan.actions.some((action) => action.path === path.join(realDir, "stale.toml"))).toBe(false);
    });
  });

  test("preflights interrupted rollback against intervening edits", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const config = path.join(directory, "codex", "config.toml");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "node" } } } });
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [{ id: "codex", adapter: "codex", config, skills: path.join(directory, "codex", "skills") }] };
      const applied = await applyPlan(ctx);
      const journalPath = path.join(stateDir, "backups", `${applied.applicationId}.json`);
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8")) as { status: string };
      journal.status = "prepared";
      await fs.writeFile(journalPath, JSON.stringify(journal));
      await fs.appendFile(config, "# intervening edit\n");
      await expect(rollbackApplication(ctx, applied.applicationId)).rejects.toThrow("changed after apply");
    });
  });

  test("retries an interrupted rollback after a file replacement left the path missing", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const config = path.join(directory, "codex", "config.toml");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "new" } } } });
      await writeTextFile(config, '[mcp_servers.demo]\ncommand = "old"\n');
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [{ id: "codex", adapter: "codex", config, skills: path.join(directory, "skills") }] };
      const applied = await applyPlan(ctx, { force: true });
      const journalPath = path.join(stateDir, "backups", `${applied.applicationId}.json`);
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8")) as { status: string };
      journal.status = "rolling-back";
      await fs.writeFile(journalPath, JSON.stringify(journal));
      await fs.rm(config);
      await rollbackApplication(ctx, applied.applicationId);
      expect(await fs.readFile(config, "utf8")).toContain('command = "old"');
    });
  });

  test("reclaims a dead lock and an abandoned stale-reclaimer guard", async () => {
    await withTempDir(async (directory) => {
      const state = path.join(directory, "state");
      await fs.mkdir(state, { recursive: true });
      const raw = JSON.stringify({ pid: 2_147_483_647, token: "dead-owner", createdAt: 0 });
      const lockPath = path.join(state, ".lock");
      await fs.writeFile(lockPath, raw);
      const guardPath = `${lockPath}.r0-${sha256Hex(raw).slice(0, 16)}`;
      await fs.writeFile(guardPath, raw);
      const release = await acquireStateLock(state);
      await release();
      expect(await fs.readdir(state)).toEqual([]);
    });
  });

  test("adopt and remap both block while an earlier journal is interrupted", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const config = path.join(directory, "config.toml");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "node" } } } });
      const target = { id: "codex", adapter: "codex" as const, config, skills: path.join(directory, "skills") };
      await fs.mkdir(stateDir, { recursive: true });
      await writeTextFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: machineId, sync: { mode: "folder", storePath: store }, targets: { codex: { adapter: "codex", config, skills: target.skills } } }));
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [target] };
      const applied = await applyPlan(ctx);
      const journalPath = path.join(stateDir, "backups", `${applied.applicationId}.json`);
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8")) as { status: string };
      journal.status = "prepared";
      await fs.writeFile(journalPath, JSON.stringify(journal));
      await expect(adoptItems(ctx)).rejects.toThrow("interrupted prepared journal");
      await expect(remapTarget(ctx, "codex", { config: path.join(directory, "next.toml") })).rejects.toThrow("interrupted prepared journal");
    });
  });

  test("preserves a user skill that occupies a remap destination", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const sourceSkills = path.join(directory, "codex-skills");
      const destinationSkills = path.join(directory, "next-skills");
      const config = path.join(directory, "config.toml");
      const machineId = await createStore(store, { shared: { skills: { demo: {} } }, sharedSkills: { demo: "---\nname: demo\ndescription: Demo\n---\n" } });
      const target = { id: "codex", adapter: "codex" as const, config, skills: sourceSkills };
      await fs.mkdir(stateDir, { recursive: true });
      await writeTextFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: machineId, sync: { mode: "folder", storePath: store }, targets: { codex: { adapter: "codex", config, skills: sourceSkills } } }));
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [target] };
      await applyPlan(ctx);
      await writeTextFile(path.join(destinationSkills, "demo", "SKILL.md"), "user-owned");
      await expect(remapTarget(ctx, "codex", { skills: destinationSkills })).rejects.toThrow("remap destination already exists");
      expect(await fs.readFile(path.join(destinationSkills, "demo", "SKILL.md"), "utf8")).toBe("user-owned");
    });
  });

  test("blocks sync conflict files", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, {});
      await writeTextFile(path.join(store, "shared", "plan.sync-conflict-20260101-123456.json"), "{}");
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [] };
      await expect(planMachine(ctx)).rejects.toThrow();
    });
  });

  test("refuses rollback after an external edit", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const config = path.join(directory, "codex", "config.toml");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "node" } } } });
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [{ id: "codex", adapter: "codex", config, skills: path.join(directory, "codex", "skills") }] };
      const applied = await applyPlan(ctx);
      await fs.appendFile(config, "# user edit\n");
      await expect(rollbackApplication(ctx, applied.applicationId)).rejects.toThrow("changed after apply");
    });
  });

  test("keeps strict POSIX mode checks for rollback drift", async () => {
    if (process.platform === "win32") return;
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const config = path.join(directory, "codex", "config.toml");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "node" } } } });
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [{ id: "codex", adapter: "codex", config, skills: path.join(directory, "skills") }] };
      const applied = await applyPlan(ctx);
      await fs.chmod(config, 0o644);
      await expect(rollbackApplication(ctx, applied.applicationId)).rejects.toThrow("changed after apply");
    });
  });

  test("rolls back existing native config and ownership files", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const config = path.join(directory, "codex", "config.toml");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "new" } } } });
      await writeTextFile(config, '[mcp_servers.demo]\ncommand = "old"\n');
      await writeTextFile(path.join(stateDir, "ownership.json"), JSON.stringify({ version: 1, entries: [{ id: "demo", targetId: "codex", kind: "mcp", adapter: "codex", path: config, sha256: "0".repeat(64), installedAt: "2026-01-01T00:00:00.000Z" }] }));
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [{ id: "codex", adapter: "codex", config, skills: path.join(directory, "skills") }] };
      const applied = await applyPlan(ctx, { force: true });
      await rollbackApplication(ctx, applied.applicationId);
      expect(await fs.readFile(config, "utf8")).toContain('command = "old"');
      expect(JSON.parse(await fs.readFile(path.join(stateDir, "ownership.json"), "utf8")).entries).toHaveLength(1);
    });
  });

  test("applied rollback requires every installed skill asset to remain unchanged", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const skillSource = path.join(store, "shared", "skills", "demo");
      const machineId = await createStore(store, { shared: { skills: { demo: {} } }, sharedSkills: { demo: "---\nname: demo\ndescription: Demo\n---\n" } });
      await writeTextFile(path.join(skillSource, "asset.txt"), "asset");
      const destination = path.join(directory, "codex", "skills");
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: destination }] };
      const applied = await applyPlan(ctx);
      await fs.rm(path.join(destination, "demo", "asset.txt"));
      await expect(rollbackApplication(ctx, applied.applicationId)).rejects.toThrow("changed after apply");
    });
  });

  test("adopts a native MCP and remaps its owned config", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const config = path.join(directory, "codex", "config.toml");
      await createStore(store, {});
      await writeTextFile(config, "[mcp_servers.legacy]\ncommand = \"node\"\nargs = []\nenv = {}\n");
      await writeTextFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: "m1", sync: { mode: "folder", storePath: store }, targets: { codex: { adapter: "codex", config, skills: path.join(directory, "codex", "skills") } } }));
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId: "m1", targets: [{ id: "codex", adapter: "codex", config, skills: path.join(directory, "codex", "skills") }] };
      const result = await adoptItems(ctx);
      expect(result.adopted).toContain("codex/legacy");
      expect((await planMachine(ctx)).conflicts).toEqual([]);
      await fs.appendFile(config, "\n[mcp_servers.manual]\ncommand = \"manual\"\n");
      const nextConfig = path.join(directory, "codex-next", "config.toml");
      await remapTarget(ctx, "codex", { config: nextConfig });
      expect(await fs.readFile(nextConfig, "utf8")).toContain("[mcp_servers.legacy]");
      const oldConfig = await fs.readFile(config, "utf8");
      expect(oldConfig).not.toContain("[mcp_servers.legacy]");
      expect(oldConfig).toContain("[mcp_servers.manual]");
      const journals = (await fs.readdir(path.join(stateDir, "backups"))).filter((name) => name.endsWith(".json"));
      const remapJournal = await Promise.all(journals.map(async (name) => ({ name, raw: JSON.parse(await fs.readFile(path.join(stateDir, "backups", name), "utf8")) as { entries?: { originalPath: string }[] } })));
      const remapFile = remapJournal.find((item) => item.raw.entries?.some((entry) => entry.originalPath === path.join(stateDir, "machine.json")))?.name;
      expect(remapFile).toBeDefined();
      await rollbackApplication(ctx, path.basename(remapFile!, ".json"));
      expect(await fs.readFile(config, "utf8")).toContain("[mcp_servers.legacy]");
      await expect(fs.access(nextConfig)).rejects.toThrow();
    });
  });

  test("rolls back earlier skills, manifests, and ownership if a later adoption commit fails", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store"); const stateDir = path.join(directory, "state"); const config = path.join(directory, "config", ".cursor", "mcp.json"); const skills = path.join(directory, "config", ".cursor", "skills");
      await createStore(store, { machineId: "test" });
      await writeTextFile(config, JSON.stringify({ mcpServers: { fixture: { command: "node", args: ["fixture"] } } }));
      await writeTextFile(path.join(skills, "fixture-skill", "SKILL.md"), skillMarkdown("fixture-skill", "Fixture skill."));
      const machineManifest = path.join(store, "machines", "test", "config.json"); const machineBefore = await fs.readFile(machineManifest, "utf8");
      const sharedManifest = path.join(store, "shared", "config.json");
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId: "test", targets: [{ id: "cursor", adapter: "cursor", config, skills }] };
      await expect(adoptItems(ctx, {
        groups: [
          { ids: ["fixture-skill"], scope: "machine", targets: ["cursor"], kind: "skill" },
          { ids: ["fixture"], scope: "shared", targets: ["cursor"], kind: "mcp" },
        ],
        validateManifest: async manifest => {
          if (manifest.mcps?.fixture) {
            await fs.rm(sharedManifest);
            await fs.mkdir(sharedManifest);
          }
        },
      })).rejects.toThrow("manifest changed during adoption");
      expect(await fs.readFile(machineManifest, "utf8")).toBe(machineBefore);
      expect(await Bun.file(path.join(store, "machines", "test", "skills", "fixture-skill", "SKILL.md")).exists()).toBe(false);
      expect(await Bun.file(path.join(stateDir, "ownership.json")).exists()).toBe(false);
      expect((await fs.stat(sharedManifest)).isDirectory()).toBe(true);
      expect(JSON.parse(await fs.readFile(config, "utf8"))).toMatchObject({ mcpServers: { fixture: { command: "node" } } });
    });
  });

  test("applies one physical skills root shared through a symlink and remaps one owner safely", async () => {
    if (process.platform === "win32") return;
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const sharedSkills = path.join(directory, "shared-skills");
      const linkedSkills = path.join(directory, "linked-skills");
      const machineId = await createStore(store, { shared: { skills: { demo: {} } }, sharedSkills: { demo: "---\nname: demo\ndescription: Demo\n---\n" } });
      await fs.mkdir(sharedSkills, { recursive: true });
      await fs.symlink(sharedSkills, linkedSkills, "dir");
      const targets = [
        { id: "codex-one", adapter: "codex" as const, config: path.join(directory, "one.toml"), skills: sharedSkills },
        { id: "codex-two", adapter: "codex" as const, config: path.join(directory, "two.toml"), skills: linkedSkills },
      ];
      await fs.mkdir(stateDir, { recursive: true });
      await writeTextFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: machineId, sync: { mode: "folder", storePath: store }, targets: Object.fromEntries(targets.map((target) => [target.id, { adapter: target.adapter, config: target.config, skills: target.skills }])) }));
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets };
      await applyPlan(ctx);
      expect(await fs.readFile(path.join(sharedSkills, "demo", "SKILL.md"), "utf8")).toContain("Demo");
      await remapTarget(ctx, "codex-one", { skills: path.join(directory, "next-skills") });
      expect(await fs.readFile(path.join(sharedSkills, "demo", "SKILL.md"), "utf8")).toContain("Demo");
      expect(await fs.readFile(path.join(directory, "next-skills", "demo", "SKILL.md"), "utf8")).toContain("Demo");
    });
  });


  test("applies resolved per-adapter MCP specs", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "base", args: ["base.js"], overrides: { codex: { command: "codex-specific" }, cursor: { enabled: false } } } } } });
      const codexConfig = path.join(directory, "codex", "config.toml");
      const cursorConfig = path.join(directory, "cursor", "mcp.json");
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [
        { id: "codex", adapter: "codex", config: codexConfig, skills: path.join(directory, "codex", "skills") },
        { id: "cursor", adapter: "cursor", config: cursorConfig, skills: path.join(directory, "cursor", "skills") },
      ] };
      await applyPlan(ctx);
      expect(await fs.readFile(codexConfig, "utf8")).toContain('command = "codex-specific"');
      await expect(fs.access(cursorConfig)).rejects.toThrow();
    });
  });

  test("removes an owned MCP when its target adapter is dropped", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "node", targets: ["codex", "cursor"] } } } });
      const codexConfig = path.join(directory, "codex.toml");
      const cursorConfig = path.join(directory, "cursor.json");
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [
        { id: "codex", adapter: "codex", config: codexConfig, skills: path.join(directory, "codex-skills") },
        { id: "cursor", adapter: "cursor", config: cursorConfig, skills: path.join(directory, "cursor-skills") },
      ] };
      await applyPlan(ctx);
      await writeTextFile(path.join(store, "shared", "config.json"), JSON.stringify({ mcps: { demo: { command: "node", targets: ["codex"] } } }));
      expect((await planMachine(ctx)).actions).toContainEqual(expect.objectContaining({ id: "demo", targetId: "cursor", action: "remove" }));
      await applyPlan(ctx);
      expect((await fs.readFile(codexConfig, "utf8"))).toContain("[mcp_servers.demo]");
      expect((await fs.readFile(cursorConfig, "utf8"))).not.toContain("demo");
    });
  });

  test("supports repeated targets for one adapter without false remap conflicts", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "node" } } } });
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [
        { id: "cursor-one", adapter: "cursor", config: path.join(directory, "one.json"), skills: path.join(directory, "one-skills") },
        { id: "cursor-two", adapter: "cursor", config: path.join(directory, "two.json"), skills: path.join(directory, "two-skills") },
      ] };
      await applyPlan(ctx);
      expect((await planMachine(ctx)).conflicts).toEqual([]);
      await applyPlan(ctx);
    });
  });

  test("installs managed skill trees and rejects an unmanaged collision", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const targetSkills = path.join(directory, "codex", "skills");
      const machineId = await createStore(store, { shared: { skills: { greet: { enabled: true } } }, sharedSkills: { greet: "---\nname: greet\ndescription: hello\n---\n" } });
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: targetSkills }] };
      await applyPlan(ctx);
      expect(await fs.readFile(path.join(targetSkills, "greet", "SKILL.md"), "utf8")).toContain("description: hello");
      await writeTextFile(path.join(targetSkills, "manual", "SKILL.md"), "manual");
      const occupied = { ...ctx, targets: [{ ...ctx.targets![0]!, skills: path.join(directory, "occupied") }] };
      await fs.mkdir(path.join(directory, "occupied", "greet"), { recursive: true });
      await expect(applyPlan(occupied)).rejects.toThrow();
    });
  });

  test("manages Grok Build and standalone Cursor side by side", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const cursorConfig = path.join(directory, ".cursor", "mcp.json");
      const grokConfig = path.join(directory, ".grok", "config.toml");
      const cursorSkills = path.join(directory, ".cursor", "skills");
      const grokSkills = path.join(directory, ".grok", "skills");
      await writeTextFile(cursorConfig, '{"mcpServers":{"cursor-existing":{"command":"node"}}}\n');
      await writeTextFile(grokConfig, 'model = "grok-test"\n\n[features]\nfast = true\n');
      const machineId = await createStore(store, {
        shared: {
          skills: { shared_guide: { enabled: true } },
          mcps: { local_tool: { command: "node", args: ["server.js"], env: { MODE: "fixture" }, targets: ["cursor", "grok"] } },
        },
        sharedSkills: { shared_guide: "---\nname: shared_guide\ndescription: Shared fixture.\n---\n# Shared\n" },
      });
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [
        { id: "cursor", adapter: "cursor", config: cursorConfig, skills: cursorSkills },
        { id: "grok", adapter: "grok", config: grokConfig, skills: grokSkills },
      ] };
      await applyPlan(ctx);
      expect(JSON.parse(await fs.readFile(cursorConfig, "utf8"))).toMatchObject({ mcpServers: { "cursor-existing": { command: "node" }, local_tool: { command: "node", args: ["server.js"] } } });
      const grokDoc = await ADAPTER_REGISTRY.grok.readDocument(grokConfig);
      expect(grokDoc.readEntries().map((entry) => entry.id)).toEqual(["local_tool"]);
      expect(grokDoc.render()).toContain('model = "grok-test"');
      expect(grokDoc.render()).toContain("[features]\nfast = true");
      expect(grokDoc.render()).toContain('enabled = true');
      expect(await fs.readFile(path.join(cursorSkills, "shared_guide", "SKILL.md"), "utf8")).toContain("Shared fixture");
      expect(await fs.readFile(path.join(grokSkills, "shared_guide", "SKILL.md"), "utf8")).toContain("Shared fixture");
    });
  });

  test("verify finds the Grok CLI in its home when it is missing from PATH", async () => {
    await withTempDir(async (directory) => {
      const grokHome = path.join(directory, ".grok");
      const executable = path.join(grokHome, "bin", process.platform === "win32" ? "grok.exe" : "grok");
      await fs.mkdir(path.dirname(executable), { recursive: true });
      await fs.writeFile(executable, "fixture executable");
      if (process.platform !== "win32") await fs.chmod(executable, 0o755);
      const target = { id: "grok", adapter: "grok" as const, config: path.join(grokHome, "config.toml"), skills: path.join(grokHome, "skills") };
      const ctx: EngineContext = { storeRoot: path.join(directory, "store"), stateDir: path.join(directory, "state"), machineId: "m1", targets: [target] };
      let observedCommand: readonly string[] = [];
      let observedHome: string | undefined;
      const results = await runVerify(ctx, {
        resolveExecutable: async () => null,
        run: async (command, _timeout, env) => { observedCommand = command; observedHome = env?.["GROK_HOME"]; return { code: 0, output: "" }; },
      });
      expect(results).toEqual([{ targetId: "grok", status: "verified", message: "native CLI responded" }]);
      expect(observedCommand[0]).toBe(await fs.realpath(executable));
      expect(observedCommand.slice(1)).toEqual(["mcp", "list"]);
      expect(observedHome).toBe(grokHome);
    });
  });

  test("doctor and verify stay bounded when installed tools respond", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, {});
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, homeDir: directory, env: { PATH: "" }, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "config.toml"), skills: path.join(directory, "skills") }] };
      expect((await runDoctor(ctx)).ok).toBe(true);
      const verified = await runVerify(ctx, { resolveExecutable: async (name) => name === "codex" ? path.join(directory, "codex") : null, run: async (command, _timeout, env) => ({ code: command[0] === path.join(directory, "codex") && env?.["CODEX_HOME"] === path.dirname(path.join(directory, "config.toml")) ? 0 : 1, output: "ok" }) });
      expect(verified[0]?.status).toBe("verified");
      const cursor = { ...ctx, targets: [{ id: "cursor", adapter: "cursor" as const, config: path.join(directory, "cursor.json"), skills: path.join(directory, "skills") }] };
      const cursorVerify = await runVerify(cursor, { resolveExecutable: async (name) => name === "agent" ? path.join(directory, "Cursor", "agent") : null, run: async (command) => command[1] === "--version" ? ({ code: 0, output: "Grok agent 1.0" }) : ({ code: 0, output: "should not run" }) });
      expect(cursorVerify).toEqual([]);
    });
  });

  test("keeps saved Antigravity targets and includes other discovered profiles", async () => {
    await withTempDir(async (directory) => {
      const providers = path.join(directory, ".t3", "userdata", "providers", "antigravity");
      const config = (name: string) => path.join(providers, name, "config", "mcp_config.json");
      const saved = (id: string, name: string) => ({
        id, adapter: "antigravity" as const, config: config(name), skills: path.join(path.dirname(config(name)), "skills"),
      });
      await writeTextFile(config("fresh"), "{}");
      await writeTextFile(config("existing"), "{}");
      const ctx: EngineContext = {
        storeRoot: path.join(directory, "store"), stateDir: path.join(directory, "state"),
        machineId: "test", homeDir: directory, env: { PATH: "" },
        targets: [saved("t3-antigravity-retired", "retired"), saved("mapped-existing", "existing")],
      };
      expect((await listAdoptionTargets(ctx)).map(target => target.id)).toEqual([
        "t3-antigravity-retired", "mapped-existing", "t3-antigravity-fresh",
      ]);
    });
  });

  test("doctor hides stale adapter paths when its CLI is absent, but keeps errors for an installed custom target", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, {});
      const target = { id: "codex-custom", adapter: "codex" as const, config: path.join(directory, "missing", "config.toml"), skills: path.join(directory, "missing", "skills") };
      const stale = await runDoctor({ storeRoot: store, stateDir: path.join(directory, "state"), machineId, homeDir: path.join(directory, "machine-home"), env: { PATH: "" }, targets: [target] });
      expect(stale.findings).toEqual([]);

      await fs.mkdir(path.dirname(target.config), { recursive: true });
      await fs.writeFile(target.config, "invalid = [\n");
      const installed = await runDoctor({ storeRoot: store, stateDir: path.join(directory, "state"), machineId, homeDir: path.join(directory, "machine-home"), env: { PATH: "" }, targets: [target] }, {
        resolveExecutable: async (name) => name === "codex" ? "/tools/codex" : null,
      });
      expect(installed.findings.some((finding) => finding.message.includes("target skills directory is missing: codex-custom"))).toBe(true);
      expect(installed.findings.some((finding) => finding.level === "error" && finding.message.includes("cannot read target config for codex-custom"))).toBe(true);
    });
  });

  test("doctor gates native login instructions on whether the configured harness CLI is installed", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, { shared: { mcps: { demo: { url: "https://example.test/mcp", oauth: { mode: "native" }, targets: ["codex"] } } } });
      const target = { id: "codex-custom", adapter: "codex" as const, config: path.join(directory, "custom", "config.toml"), skills: path.join(directory, "custom", "skills") };
      await fs.mkdir(path.dirname(target.config), { recursive: true });
      await fs.mkdir(target.skills, { recursive: true });
      await fs.writeFile(target.config, "\n");
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, env: { PATH: "" }, targets: [target] };
      const absent = await runDoctor(ctx);
      expect(absent.findings.some((finding) => finding.message.includes("codex mcp login"))).toBe(false);
      const installed = await runDoctor(ctx, { resolveExecutable: async (name) => name === "codex" ? "/tools/codex" : null });
      expect(installed.findings.some((finding) => finding.message.includes("codex mcp login"))).toBe(true);
    });
  });

  test("doctor resolves a T3 target's machine home instead of the daemon HOME", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, {});
      const machineHome = path.join(directory, "machine-home");
      const provider = path.join(machineHome, ".t3", "userdata", "providers", "antigravity", "hash", "config");
      const config = path.join(provider, "mcp_config.json");
      const skills = path.join(provider, "skills");
      await fs.mkdir(skills, { recursive: true });
      await fs.writeFile(config, "{}\n");
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, env: { HOME: path.join(directory, "daemon-home"), PATH: "" }, targets: [{ id: "t3-antigravity-hash", adapter: "antigravity", config, skills }] };
      const doctor = await runDoctor(ctx);
      expect(doctor.findings.some((finding) => finding.message.includes("T3 provider home"))).toBe(false);
    });
  });

  test("doctor and verify inspect installed agents with no existing config using machine home", async () => {
    if (process.platform === "win32") return;
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, {});
      const machineHome = path.join(directory, "machine-home");
      const bin = path.join(directory, "bin");
      const stateDir = path.join(directory, "state");
      await fs.mkdir(bin, { recursive: true });
      await fs.mkdir(stateDir, { recursive: true });
      const codex = path.join(bin, "codex");
      await fs.writeFile(codex, "#!/bin/sh\nexit 0\n");
      await fs.chmod(codex, 0o755);
      await fs.writeFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: machineId, sync: { mode: "folder", storePath: store }, targets: { codex: { adapter: "codex", config: path.join(machineHome, ".codex", "config.toml"), skills: path.join(machineHome, ".codex", "skills") } } }));
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, env: { HOME: path.join(directory, "daemon-home"), PATH: bin } };
      const doctor = await runDoctor(ctx);
      expect(doctor.findings.some((finding) => finding.message.includes("target config directory is missing: codex"))).toBe(true);
      expect(doctor.findings.some((finding) => finding.message.includes("target skills directory is missing: codex"))).toBe(true);
      const verify = await runVerify(ctx, { run: async (command, _timeout, env) => {
        expect(command[0]).toBe(await fs.realpath(codex));
        expect(env?.HOME).toBe(machineHome);
        return { code: 0, output: "ok" };
      } });
      expect(verify).toEqual([{ targetId: "codex", status: "verified", message: "native CLI responded" }]);
    });
  });

  test("verify discovers a new CLI through its resolver and looks up its executable once", async () => {
    await withTempDir(async (directory) => {
      const ctx: EngineContext = { storeRoot: path.join(directory, "store"), stateDir: path.join(directory, "state"), machineId: "m1", homeDir: directory, env: { PATH: "" } };
      const lookups: string[] = [];
      const results = await runVerify(ctx, {
        resolveExecutable: async (name) => {
          lookups.push(name);
          return name === "codex" ? "/tools/codex" : null;
        },
        run: async (command, _timeout, env) => {
          expect(command[0]).toBe("/tools/codex");
          expect(env?.CODEX_HOME).toBe(path.join(directory, ".codex"));
          return { code: 0, output: "ok" };
        },
      });
      expect(results).toEqual([{ targetId: "codex", status: "verified", message: "native CLI responded" }]);
      expect(lookups.filter((name) => name === "codex")).toHaveLength(1);
    });
  });

  test("verify stays quiet for a configured adapter whose CLI is not installed", async () => {
    await withTempDir(async (directory) => {
      const ctx: EngineContext = { storeRoot: path.join(directory, "store"), stateDir: path.join(directory, "state"), machineId: "m1", homeDir: directory, env: { PATH: "" }, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, ".codex", "config.toml"), skills: path.join(directory, ".codex", "skills") }] };
      expect(await runVerify(ctx)).toEqual([]);
    });
  });

  test("status plan reports harness capability warnings only when the target is installed", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "example", env: { TOKEN: "${EXAMPLE_TOKEN}" }, targets: ["antigravity"] } } } });
      const config = path.join(directory, "antigravity", "mcp_config.json");
      const target = { id: "antigravity", config, skills: path.join(directory, "antigravity", "skills") };
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, env: { PATH: "" }, targets: [target] };
      expect((await planMachine(ctx)).warnings).toEqual([]);
      await fs.mkdir(path.dirname(config), { recursive: true });
      await fs.writeFile(config, "{}\n");
      expect((await planMachine(ctx)).warnings).toContain("Antigravity does not interpolate environment variables for demo; use proxy-managed auth or literal values.");
    });
  });

  test("verify skips adapter targets whose CLIs cannot read the configured paths", async () => {
    await withTempDir(async (directory) => {
      const ctx: EngineContext = { storeRoot: path.join(directory, "store"), stateDir: path.join(directory, "state"), machineId: "m1", env: { PATH: "" }, targets: [
        { id: "codex-custom", adapter: "codex", config: path.join(directory, "custom.toml"), skills: path.join(directory, "skills") },
        { id: "opencode-custom", adapter: "opencode", config: path.join(directory, "opencode.json"), skills: path.join(directory, "skills") },
        { id: "cursor-custom", adapter: "cursor", config: path.join(directory, "mcp.json"), skills: path.join(directory, "skills") },
        { id: "antigravity", adapter: "antigravity", config: path.join(directory, "mcp_config.json"), skills: path.join(directory, "skills") },
      ] };
      const result = await runVerify(ctx, { resolveExecutable: async (name) => ["codex", "opencode", "cursor-agent", "agy"].includes(name) ? "/bin/tool" : null, run: async () => ({ code: 0, output: "ok" }) });
      expect(result.map((item) => item.status)).toEqual(["skipped", "skipped", "skipped", "skipped"]);
    });
  });

  test("verify skips custom Claude files and isolates OpenCode from project config shadowing", async () => {
    await withTempDir(async (directory) => {
      const customClaude = { id: "claude-custom", adapter: "claude-code" as const, config: path.join(directory, "custom.json"), skills: path.join(directory, "skills") };
      const opencodeConfig = path.join(directory, ".config", "opencode", "opencode.json");
      const ctx: EngineContext = { storeRoot: path.join(directory, "store"), stateDir: path.join(directory, "state"), machineId: "m1", env: { PATH: "" }, targets: [
        customClaude,
        { id: "opencode", adapter: "opencode", config: opencodeConfig, skills: path.join(directory, "opencode-skills") },
      ] };
      let openCodeCwd = "";
      const result = await runVerify(ctx, { resolveExecutable: async (name) => ["claude", "opencode"].includes(name) ? "/bin/tool" : null, run: async (_command, _timeout, _env, cwd) => {
        openCodeCwd = cwd ?? "";
        expect(cwd).toBeTruthy();
        expect(await fs.readdir(cwd!)).toEqual([]);
        return { code: 0, output: "ok" };
      } });
      expect(result[0]).toMatchObject({ status: "skipped", message: expect.stringContaining("Claude Code") });
      expect(result[1]?.status).toBe("verified");
      expect(openCodeCwd).not.toBe(directory);
      await expect(fs.access(openCodeCwd)).rejects.toThrow();
    });
  });

  test("canonicalizes symlinked parent roots for skill apply and rollback", async () => {
    if (process.platform === "win32") return;
    await withTempDir(async (directory) => {
      const realBase = path.join(directory, "real-base");
      const aliasBase = path.join(directory, "alias-base");
      await fs.mkdir(realBase, { recursive: true });
      await fs.symlink(realBase, aliasBase);
      const store = path.join(aliasBase, "store");
      const stateDir = path.join(aliasBase, "state");
      const skillSource = path.join(store, "shared", "skills", "demo");
      const machineId = await createStore(store, { shared: { skills: { demo: {} } }, sharedSkills: { demo: "---\nname: demo\ndescription: Demo\n---\n" } });
      await writeTextFile(path.join(skillSource, "asset.txt"), "asset");
      const destination = path.join(aliasBase, "codex", "skills");
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(aliasBase, "codex", "config.toml"), skills: destination }] };
      const applied = await applyPlan(ctx);
      await fs.rm(path.join(destination, "demo", "asset.txt"));
      await expect(rollbackApplication(ctx, applied.applicationId)).rejects.toThrow("changed after apply");
    });
  });

  test("prefers live stateDir machine.json over stale context targets and preserves native skill edits during remap", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const machineId = await createStore(store, { shared: { skills: { demo: {} } }, sharedSkills: { demo: "---\nname: demo\ndescription: Demo\n---\noriginal\n" } });
      const liveConfig = path.join(directory, "live", "config.toml");
      const liveSkills = path.join(directory, "live", "skills");
      const nextSkills = path.join(directory, "remapped", "skills");
      const staleTarget = { id: "codex", adapter: "codex" as const, config: path.join(directory, "stale", "config.toml"), skills: path.join(directory, "stale", "skills") };
      await writeTextFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: machineId, sync: { mode: "folder", storePath: store }, targets: { codex: { adapter: "codex", config: liveConfig, skills: liveSkills } } }));
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [staleTarget] };
      await applyPlan(ctx);
      await writeTextFile(path.join(liveSkills, "demo", "local-note.txt"), "user-edit");
      await remapTarget(ctx, "codex", { skills: nextSkills });
      expect(await fs.readFile(path.join(nextSkills, "demo", "local-note.txt"), "utf8")).toBe("user-edit");
      await expect(fs.access(path.join(liveSkills, "demo"))).rejects.toThrow();
    });
  });

  test("rolls back across symlinked stateDir spellings, explicit machineConfigPath, and aliased config remaps", async () => {
    if (process.platform === "win32") return;
    await withTempDir(async (directory) => {
      const realBase = path.join(directory, "real-base");
      const aliasBase = path.join(directory, "alias-base");
      await fs.mkdir(realBase, { recursive: true });
      await fs.symlink(realBase, aliasBase);
      const store = path.join(realBase, "store");
      const aliasState = path.join(aliasBase, "state");
      const realState = path.join(realBase, "state");
      const explicitMachinePath = path.join(realBase, "local", "machine.json");
      const realConfig = path.join(realBase, "codex", "config.toml");
      const aliasConfig = path.join(aliasBase, "codex", "config.toml");
      const skills = path.join(realBase, "codex", "skills");
      const machineId = await createStore(store, { shared: { mcps: { demo: { command: "node" } } } });
      await writeTextFile(explicitMachinePath, JSON.stringify({ machine: machineId, sync: { mode: "folder", storePath: store }, targets: { codex: { adapter: "codex", config: realConfig, skills } } }));
      const applyCtx: EngineContext = { storeRoot: store, stateDir: aliasState, machineId, machineConfigPath: explicitMachinePath };
      const applied = await applyPlan(applyCtx);
      // Roll back via the physical stateDir spelling after applying through the symlinked alias.
      await rollbackApplication({ storeRoot: store, stateDir: realState, machineId, machineConfigPath: explicitMachinePath }, applied.applicationId);
      await applyPlan(applyCtx);
      // Remapping to an alternate symlink spelling of the same config file succeeds and can be rolled back.
      await remapTarget(applyCtx, "codex", { config: aliasConfig });
      const backupFiles = (await fs.readdir(path.join(realState, "backups"))).filter((f) => f.endsWith(".json"));
      const parsedBackups = await Promise.all(backupFiles.map(async (f) => ({ id: f.replace(/\.json$/, ""), raw: JSON.parse(await fs.readFile(path.join(realState, "backups", f), "utf8")) as { entries?: { originalPath: string }[] } })));
      const remapId = parsedBackups.find((b) => b.raw.entries?.some((e) => e.originalPath === explicitMachinePath))!.id;
      await rollbackApplication({ storeRoot: store, stateDir: realState, machineId, machineConfigPath: explicitMachinePath }, remapId);
      const restoredMachine = JSON.parse(await fs.readFile(explicitMachinePath, "utf8")) as { targets: { codex: { config: string } } };
      expect(restoredMachine.targets.codex.config).toBe(realConfig);

      // Applying across two sibling targets that alias the same physical config succeeds cleanly.
      const dualCtx: EngineContext = { storeRoot: store, stateDir: path.join(realBase, "dual-state"), machineId, targets: [
        { id: "codex-a", adapter: "codex", config: realConfig, skills: path.join(realBase, "s1") },
        { id: "codex-b", adapter: "codex", config: aliasConfig, skills: path.join(realBase, "s2") },
      ] };
      const dualApplied = await applyPlan(dualCtx, { force: true });
      // Replacing a backup snapshot file inside backups/ with a symlink (even pointing inside stateDir) is rejected as a symlink.
      const backupFile = path.join(realBase, "dual-state", "backups", dualApplied.applicationId, "0.json");
      const decoy = path.join(realBase, "dual-state", "decoy.json");
      await fs.copyFile(backupFile, decoy);
      await fs.rm(backupFile);
      await fs.symlink(decoy, backupFile);
      await expect(rollbackApplication(dualCtx, dualApplied.applicationId)).rejects.toThrow(/symbolic link|symlink/i);

      // Incompatible adapters targeting aliases of the same physical config are rejected during planning.
      const sharedJson = path.join(realBase, "shared.json");
      const aliasSharedJson = path.join(aliasBase, "shared.json");
      await expect(planMachine({ storeRoot: store, stateDir: path.join(realBase, "mixed-state"), machineId, targets: [
        { id: "cursor", adapter: "cursor", config: sharedJson, skills: path.join(realBase, "cs") },
        { id: "opencode", adapter: "opencode", config: aliasSharedJson, skills: path.join(realBase, "os") },
      ] })).rejects.toThrow("incompatible adapters");

      // Legacy ownership row without targetId using a symlinked config path is cleanly removed on apply.
      const legacyState = path.join(realBase, "legacy-state");
      const legacyStore = path.join(realBase, "legacy-store");
      await createStore(legacyStore, {});
      await writeTextFile(realConfig, '[mcp_servers.demo]\ncommand = "node"\n');
      const legacyHash = sha256Hex(canonicalJsonString({ command: "node" }));
      await writeTextFile(path.join(legacyState, "ownership.json"), JSON.stringify({
        version: 1,
        entries: [{ id: "demo", kind: "mcp", adapter: "codex", path: aliasConfig, sha256: legacyHash, installedAt: "2026-01-01T00:00:00.000Z" }],
      }));
      const legacyCtx: EngineContext = { storeRoot: legacyStore, stateDir: legacyState, machineId, targets: [
        { id: "codex", adapter: "codex", config: realConfig, skills: path.join(realBase, "ls") },
      ] };
      await applyPlan(legacyCtx);
      const afterLegacy = JSON.parse(await fs.readFile(path.join(legacyState, "ownership.json"), "utf8")) as { entries: unknown[] };
      expect(afterLegacy.entries).toEqual([]);

      // Mixed adapters targeting hard-linked aliases of the same config file are rejected during planning.
      const hardA = path.join(realBase, "hard-a.json");
      const hardB = path.join(realBase, "hard-b.json");
      await writeTextFile(hardA, "{}");
      await fs.link(hardA, hardB);
      await expect(planMachine({ storeRoot: store, stateDir: path.join(realBase, "hard-state"), machineId, targets: [
        { id: "cursor", adapter: "cursor", config: hardA, skills: path.join(realBase, "hcs") },
        { id: "opencode", adapter: "opencode", config: hardB, skills: path.join(realBase, "hos") },
      ] })).rejects.toThrow("incompatible adapters");

      // Legacy skill ownership row without targetId and with a symlinked ancestor is removed when disabled.
      const legacySkillStore = path.join(realBase, "legacy-skill-store");
      const legacySkillState = path.join(realBase, "legacy-skill-state");
      const realSkillsRoot = path.join(realBase, "legacy-skills");
      const aliasSkillsRoot = path.join(aliasBase, "legacy-skills");
      await createStore(legacySkillStore, { shared: { skills: { demo: {} } }, sharedSkills: { demo: "---\nname: demo\ndescription: Demo\n---\n" } });
      const skillCtx: EngineContext = { storeRoot: legacySkillStore, stateDir: legacySkillState, machineId, targets: [
        { id: "codex", adapter: "codex", config: path.join(realBase, "legacy-skill.toml"), skills: realSkillsRoot },
      ] };
      await applyPlan(skillCtx);
      const ownPath = path.join(legacySkillState, "ownership.json");
      const own = JSON.parse(await fs.readFile(ownPath, "utf8")) as { version: 1; entries: { id: string; targetId?: string; kind: string; adapter: string; path: string; sha256?: string; installedAt: string }[] };
      own.entries = own.entries.map(({ targetId: _drop, ...rest }) => ({ ...rest, path: path.join(aliasSkillsRoot, "demo") }));
      await fs.writeFile(ownPath, JSON.stringify(own));
      await writeTextFile(path.join(legacySkillStore, "shared", "config.json"), JSON.stringify({ skills: { demo: { enabled: false } } }));
      await applyPlan(skillCtx);
      await expect(fs.access(path.join(realSkillsRoot, "demo"))).rejects.toThrow();
    });
  });

  test.skipIf(process.platform === "win32")("accepts legacy pre-mode skill ownership and backup journals on POSIX and rolls back 0o555 skills", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const state = path.join(directory, "state");
      const config = path.join(directory, "codex", "config.toml");
      const skillsRoot = path.join(directory, "codex", "skills");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: "---\nname: demo\ndescription: Demo\n---\n# Demo\n" },
      });
      await writeTextFile(path.join(store, "shared", "skills", "demo", "nested", "info.txt"), "nested\n");
      const ctx: EngineContext = {
        storeRoot: store,
        stateDir: state,
        machineId,
        targets: [{ id: "codex", adapter: "codex", config, skills: skillsRoot }],
      };

      const applied = await applyPlan(ctx);

      // Rewrite ownership.json and backup journal to legacy format (no dir mode/dirModes).
      const journalFile = path.join(state, "backups", `${applied.applicationId}.json`);
      const journal = JSON.parse(await fs.readFile(journalFile, "utf8")) as {
        entries: { originalPath: string; after: Record<string, unknown> | null; afterHash: string | null; reason: string }[];
      };
      let legacySkillHash = "";
      for (const entry of journal.entries) {
        if (entry.after && entry.after["kind"] === "dir") {
          const legacyAfter = { kind: "dir", files: entry.after["files"], dirs: entry.after["dirs"] };
          legacySkillHash = sha256Hex(canonicalJsonString(legacyAfter));
          entry.after = legacyAfter;
          entry.afterHash = legacySkillHash;
          entry.reason = legacySkillHash;
        }
      }
      expect(legacySkillHash).toMatch(/^[a-f0-9]{64}$/);
      await fs.writeFile(journalFile, canonicalJsonString(journal));

      const ownPath = path.join(state, "ownership.json");
      const own = JSON.parse(await fs.readFile(ownPath, "utf8")) as {
        version: 1;
        entries: { kind: string; sha256?: string }[];
      };
      for (const entry of own.entries) {
        if (entry.kind === "skill") entry.sha256 = legacySkillHash;
      }
      const legacyOwnText = canonicalJsonString(own);
      await fs.writeFile(ownPath, legacyOwnText);
      // Also update ownership entry in the journal so rollback sees the matching legacy ownership file.
      for (const entry of journal.entries) {
        if (entry.originalPath === ownPath && entry.after && entry.after["kind"] === "file") {
          const legacyOwnSnap = { kind: "file", bytes: Buffer.from(legacyOwnText).toString("base64"), sha256: sha256Hex(legacyOwnText), mode: 0o600 };
          entry.after = legacyOwnSnap;
          entry.afterHash = sha256Hex(canonicalJsonString(legacyOwnSnap));
          entry.reason = entry.afterHash;
        }
      }
      await fs.writeFile(journalFile, canonicalJsonString(journal));

      // Upgrading must NOT flag the unchanged skill as edited.
      const upgradedPlan = await planMachine(ctx);
      expect(upgradedPlan.conflicts).toEqual([]);
      expect(upgradedPlan.actions.find((a) => a.kind === "skill" && a.id === "demo")?.action).toBe("unchanged");

      // Rollback of the legacy journal succeeds cleanly.
      await rollbackApplication(ctx, applied.applicationId);
      await expect(fs.lstat(path.join(skillsRoot, "demo"))).rejects.toThrow();

      // Applying and immediately rolling back a skill with populated 0o555 directories succeeds without EACCES.
      const sourceSkill = path.join(store, "shared", "skills", "demo");
      const sourceNested = path.join(sourceSkill, "nested");
      await fs.chmod(sourceNested, 0o555);
      await fs.chmod(sourceSkill, 0o555);
      try {
        const roApplied = await applyPlan(ctx);
        expect((await fs.lstat(path.join(skillsRoot, "demo"))).mode & 0o777).toBe(0o555);
        expect((await fs.lstat(path.join(skillsRoot, "demo", "nested"))).mode & 0o777).toBe(0o555);
        await rollbackApplication(ctx, roApplied.applicationId);
        await expect(fs.lstat(path.join(skillsRoot, "demo"))).rejects.toThrow();
      } finally {
        await fs.chmod(sourceSkill, 0o755).catch(() => undefined);
        await fs.chmod(sourceNested, 0o755).catch(() => undefined);
      }

      // An interrupted prepared journal refuses rollback if a nested directory's POSIX mode changed externally.
      await fs.chmod(sourceNested, 0o775);
      const preparedApplied = await applyPlan(ctx);
      const preparedJournalFile = path.join(state, "backups", `${preparedApplied.applicationId}.json`);
      const preparedJournal = JSON.parse(await fs.readFile(preparedJournalFile, "utf8")) as { status: string };
      preparedJournal.status = "prepared";
      await fs.writeFile(preparedJournalFile, canonicalJsonString(preparedJournal));
      await fs.chmod(path.join(skillsRoot, "demo", "nested"), 0o755);
      await expect(rollbackApplication(ctx, preparedApplied.applicationId)).rejects.toThrow("refusing rollback");
      expect(await fs.readFile(path.join(skillsRoot, "demo", "nested", "info.txt"), "utf8")).toBe("nested\n");

      // Retrying rollback in `rolling-back` state after an interrupted removal widened a 0o555 preimage succeeds.
      await fs.chmod(path.join(skillsRoot, "demo", "nested"), 0o775);
      await rollbackApplication(ctx, preparedApplied.applicationId);
      await fs.chmod(sourceNested, 0o555);
      await fs.chmod(sourceSkill, 0o555);
      try {
        await applyPlan(ctx);
        await writeTextFile(path.join(store, "shared", "config.json"), JSON.stringify({ skills: { demo: { enabled: false } } }));
        const removalApplied = await applyPlan(ctx);
        // Simulate an interrupted removal that widened 0o555 -> 0o755, started rollback (writing rolling-back), and crashed before restoring.
        const removalJournalFile = path.join(state, "backups", `${removalApplied.applicationId}.json`);
        const removalJournal = JSON.parse(await fs.readFile(removalJournalFile, "utf8")) as { status: string };
        removalJournal.status = "rolling-back";
        await fs.writeFile(removalJournalFile, canonicalJsonString(removalJournal));
        await writeTextFile(path.join(skillsRoot, "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo\n---\n# Demo\n");
        await writeTextFile(path.join(skillsRoot, "demo", "nested", "info.txt"), "nested\n");
        await fs.chmod(path.join(skillsRoot, "demo", "nested"), 0o755);
        await fs.chmod(path.join(skillsRoot, "demo"), 0o755);
        await rollbackApplication(ctx, removalApplied.applicationId);
        expect((await fs.lstat(path.join(skillsRoot, "demo"))).mode & 0o777).toBe(0o555);
        expect((await fs.lstat(path.join(skillsRoot, "demo", "nested"))).mode & 0o777).toBe(0o555);
      } finally {
        await fs.chmod(path.join(skillsRoot, "demo"), 0o755).catch(() => undefined);
        await fs.chmod(path.join(skillsRoot, "demo", "nested"), 0o755).catch(() => undefined);
        await fs.chmod(sourceSkill, 0o755).catch(() => undefined);
        await fs.chmod(sourceNested, 0o755).catch(() => undefined);
      }
    });
  });

  test("adopt and doctor ignore provider-default MCPs while preserving them in native configs", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const state = path.join(directory, "state");
      const config = path.join(directory, "codex", "config.toml");
      const skills = path.join(directory, "codex", "skills");
      const machineId = await createStore(store, {});
      await writeTextFile(
        config,
        '[mcp_servers.node_repl]\ncommand = "definitely-not-on-path-node-repl"\nargs = []\n\n'
        + '[mcp_servers.bundled]\ncommand = "C:\\\\Users\\\\Ethan\\\\AppData\\\\Local\\\\OpenAI\\\\Codex\\\\bin\\\\deadbeef\\\\helper.exe"\nargs = []\n\n'
        + '[mcp_servers.user_mcp]\ncommand = "node"\nargs = ["server.js"]\n',
      );
      await fs.mkdir(skills, { recursive: true });
      const ctx: EngineContext = {
        storeRoot: store,
        stateDir: state,
        machineId,
        targets: [{ id: "codex", adapter: "codex", config, skills }],
      };

      const result = await adoptItems(ctx);
      expect(result.adopted).toEqual(["codex/user_mcp"]);
      expect(result.skipped).toEqual([
        "codex/bundled: provider default MCP",
        "codex/node_repl: provider default MCP",
      ]);

      const doctor = await runDoctor(ctx, {
        resolveExecutable: async name => name === "codex" ? path.join(directory, "codex-cli") : null,
      });
      expect(doctor.findings.some(finding => finding.message.includes("node_repl"))).toBe(false);
      expect(doctor.findings.some(finding => finding.message.includes("codex/user_mcp"))).toBe(true);

      // Applying a new Trousse-managed MCP preserves Codex's untouched default entry.
      await writeTextFile(path.join(store, "shared", "config.json"), JSON.stringify({ mcps: { added: { command: "node", args: ["added.js"] } } }));
      await applyPlan(ctx);
      const rendered = await fs.readFile(config, "utf8");
      expect(rendered).toContain("[mcp_servers.node_repl]");
      expect(rendered).toContain("[mcp_servers.added]");
    });
  });
});
