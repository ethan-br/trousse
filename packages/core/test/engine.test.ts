import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { adoptItems, applyPlan, planMachine, remapTarget, rollbackApplication, runDoctor, runVerify, type EngineContext } from "../src/engine";
import { createStore, withTempDir, writeTextFile } from "./helpers";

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
      const nextConfig = path.join(directory, "codex-next", "config.toml");
      await remapTarget(ctx, "codex", { config: nextConfig });
      expect(await fs.readFile(nextConfig, "utf8")).toContain("[mcp_servers.legacy]");
      await expect(fs.access(config)).rejects.toThrow();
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

  test("doctor and verify stay bounded and report missing tools as skipped", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, {});
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "config.toml"), skills: path.join(directory, "skills") }] };
      expect((await runDoctor(ctx)).ok).toBe(true);
      const verified = await runVerify(ctx, { run: async () => ({ code: 0, output: "ok" }) });
      expect(verified[0]?.status).toBe("verified");
      const cursor = { ...ctx, targets: [{ id: "cursor", adapter: "cursor" as const, config: path.join(directory, "cursor.json"), skills: path.join(directory, "skills") }] };
      const cursorVerify = await runVerify(cursor, { resolveExecutable: async () => "/usr/bin/grok/agent", run: async () => ({ code: 0, output: "should not run" }) });
      expect(cursorVerify[0]?.status).toBe("skipped");
    });
  });
});
