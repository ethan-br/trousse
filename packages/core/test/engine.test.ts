import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { acquireStateLock, adoptItems, applyPlan, listAdoptionTargets, planMachine, remapTarget, rollbackApplication, runDoctor, type EngineContext } from "../src/engine";
import { canonicalJsonString, sha256Hex, snapshotPath } from "../src/storage";
import { createStore, skillMarkdown, withTempDir, writeTextFile } from "./helpers";

describe("plan/apply/rollback", () => {
  test("applies a managed skill, is idempotent, and rolls back", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const state = path.join(directory, "state");
      const skillsRoot = path.join(directory, "codex", "skills");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: skillMarkdown("demo", "Demo skill.") },
      });
      const ctx: EngineContext = { storeRoot: store, stateDir: state, machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: skillsRoot }] };
      const plan = await planMachine(ctx);
      expect(plan.actions.some((item) => item.kind === "skill" && item.id === "demo" && item.action === "create")).toBe(true);
      const applied = await applyPlan(ctx, { expectedPlanDigest: plan.planDigest });
      expect(await fs.readFile(path.join(skillsRoot, "demo", "SKILL.md"), "utf8")).toContain("name: demo");
      expect((await planMachine(ctx)).actions.some((item) => item.action === "create")).toBe(false);
      await rollbackApplication(ctx, applied.applicationId);
      await expect(fs.access(path.join(skillsRoot, "demo"))).rejects.toThrow();
    });
  });

  test("binds apply to planned destination snapshots", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const skillsRoot = path.join(directory, "codex", "skills");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: skillMarkdown("demo", "Demo skill.") },
      });
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: skillsRoot }] };
      const plan = await planMachine(ctx);
      await writeTextFile(path.join(skillsRoot, "demo", "SKILL.md"), "changed after review\n");
      await expect(applyPlan(ctx, { expectedPlanDigest: plan.planDigest })).rejects.toThrow("plan changed since confirmation");
      expect(await fs.readFile(path.join(skillsRoot, "demo", "SKILL.md"), "utf8")).toBe("changed after review\n");
    });
  });

  test("loads machine targets under the engine lock when a machine config path is supplied", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: skillMarkdown("demo", "Demo skill.") },
      });
      const configuredTarget = { id: "codex", adapter: "codex" as const, config: path.join(directory, "configured.toml"), skills: path.join(directory, "configured-skills") };
      const staleTarget = { id: "codex", adapter: "codex" as const, config: path.join(directory, "stale.toml"), skills: path.join(directory, "stale-skills") };
      const machineConfigPath = path.join(stateDir, "machine.json");
      await writeTextFile(machineConfigPath, JSON.stringify({ machine: machineId, sync: { mode: "folder", storePath: store }, targets: { codex: { adapter: "codex", config: configuredTarget.config, skills: configuredTarget.skills } } }));
      const plan = await planMachine({ storeRoot: store, stateDir, machineId, targets: [staleTarget], machineConfigPath });
      const realDir = await fs.realpath(directory);
      expect(plan.actions.some((action) => action.path === path.join(realDir, "configured-skills", "demo"))).toBe(true);
      expect(plan.actions.some((action) => action.path.startsWith(path.join(realDir, "stale-skills")))).toBe(false);
    });
  });

  test("preflights interrupted rollback against intervening edits", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const skillsRoot = path.join(directory, "codex", "skills");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: skillMarkdown("demo", "Demo skill.") },
      });
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: skillsRoot }] };
      const applied = await applyPlan(ctx);
      const journalPath = path.join(stateDir, "backups", `${applied.applicationId}.json`);
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8")) as { status: string };
      journal.status = "prepared";
      await fs.writeFile(journalPath, JSON.stringify(journal));
      await fs.appendFile(path.join(skillsRoot, "demo", "SKILL.md"), "intervening edit\n");
      await expect(rollbackApplication(ctx, applied.applicationId)).rejects.toThrow("changed after apply");
    });
  });

  test("retries an interrupted rollback after a file replacement left the path missing", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const skillsRoot = path.join(directory, "codex", "skills");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: skillMarkdown("demo", "Version one.") },
      });
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: skillsRoot }] };
      await applyPlan(ctx);
      await writeTextFile(path.join(store, "shared", "skills", "demo", "SKILL.md"), skillMarkdown("demo", "Version two."));
      const applied = await applyPlan(ctx);
      const journalPath = path.join(stateDir, "backups", `${applied.applicationId}.json`);
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8")) as { status: string };
      journal.status = "rolling-back";
      await fs.writeFile(journalPath, JSON.stringify(journal));
      await fs.rm(path.join(skillsRoot, "demo"), { recursive: true, force: true });
      await rollbackApplication(ctx, applied.applicationId);
      expect(await fs.readFile(path.join(skillsRoot, "demo", "SKILL.md"), "utf8")).toContain("Version one.");
    });
  });

  test("rejects a backup journal with a tampered preimage", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: skillMarkdown("demo", "Demo skill.") },
      });
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: path.join(directory, "codex", "skills") }] };
      const applied = await applyPlan(ctx);
      const tampered = { kind: "file" as const, bytes: Buffer.from("tampered").toString("base64"), sha256: sha256Hex("tampered"), mode: 0o600 };
      await fs.writeFile(path.join(stateDir, "backups", applied.applicationId, "0.json"), canonicalJsonString(tampered));
      await expect(rollbackApplication(ctx, applied.applicationId)).rejects.toThrow("backup does not match journal preimage");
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
      const skillsRoot = path.join(directory, "skills");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: skillMarkdown("demo", "Demo skill.") },
      });
      const target = { id: "codex", adapter: "codex" as const, config: path.join(directory, "config.toml"), skills: skillsRoot };
      await fs.mkdir(stateDir, { recursive: true });
      await writeTextFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: machineId, sync: { mode: "folder", storePath: store }, targets: { codex: { adapter: "codex", config: target.config, skills: target.skills } } }));
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [target] };
      const applied = await applyPlan(ctx);
      const journalPath = path.join(stateDir, "backups", `${applied.applicationId}.json`);
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8")) as { status: string };
      journal.status = "prepared";
      await fs.writeFile(journalPath, JSON.stringify(journal));
      await expect(adoptItems(ctx)).rejects.toThrow("interrupted prepared journal");
      await expect(remapTarget(ctx, "codex", { skills: path.join(directory, "next-skills") })).rejects.toThrow("interrupted prepared journal");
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
      const skillsRoot = path.join(directory, "codex", "skills");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: skillMarkdown("demo", "Demo skill.") },
      });
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: skillsRoot }] };
      const applied = await applyPlan(ctx);
      await fs.appendFile(path.join(skillsRoot, "demo", "SKILL.md"), "user edit\n");
      await expect(rollbackApplication(ctx, applied.applicationId)).rejects.toThrow("changed after apply");
    });
  });

  test("reports managed skill content edits as plan conflicts", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const skillsRoot = path.join(directory, "codex", "skills");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: skillMarkdown("demo", "Demo skill.") },
      });
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: skillsRoot }] };
      await applyPlan(ctx);
      await fs.appendFile(path.join(skillsRoot, "demo", "SKILL.md"), "user edit\n");
      expect((await planMachine(ctx)).conflicts).toContainEqual(expect.stringContaining("managed skill content edited or missing"));
    });
  });

  test("keeps strict POSIX mode checks for rollback drift", async () => {
    if (process.platform === "win32") return;
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const skillsRoot = path.join(directory, "codex", "skills");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: skillMarkdown("demo", "Demo skill.") },
      });
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: skillsRoot }] };
      const applied = await applyPlan(ctx);
      const installed = path.join(skillsRoot, "demo");
      const currentMode = (await fs.stat(installed)).mode & 0o777;
      await fs.chmod(installed, currentMode === 0o700 ? 0o750 : 0o700);
      await expect(rollbackApplication(ctx, applied.applicationId)).rejects.toThrow("changed after apply");
    });
  });

  test("rolls back an existing skill and its ownership entry", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const skillsRoot = path.join(directory, "codex", "skills");
      const destination = path.join(skillsRoot, "demo");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: skillMarkdown("demo", "New content.") },
      });
      await writeTextFile(path.join(destination, "SKILL.md"), skillMarkdown("demo", "Old content."));
      const existing = await snapshotPath(destination);
      const normalizedExisting = existing === null || process.platform !== "win32" ? existing
        : existing.kind === "file" ? { ...existing, mode: 0 }
          : { kind: "dir" as const, files: Object.fromEntries(Object.entries(existing.files).map(([name, file]) => [name, { ...file, mode: 0 }])), dirs: existing.dirs };
      const existingHash = normalizedExisting === null ? undefined : sha256Hex(canonicalJsonString(normalizedExisting));
      await writeTextFile(path.join(stateDir, "ownership.json"), JSON.stringify({ version: 1, entries: [{ id: "demo", targetId: "codex", kind: "skill", adapter: "codex", path: destination, sha256: existingHash, installedAt: "2026-01-01T00:00:00.000Z" }] }));
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: skillsRoot }] };
      const applied = await applyPlan(ctx);
      expect(await fs.readFile(path.join(destination, "SKILL.md"), "utf8")).toContain("New content.");
      await rollbackApplication(ctx, applied.applicationId);
      expect(await fs.readFile(path.join(destination, "SKILL.md"), "utf8")).toContain("Old content.");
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

  test("adopts a native skill and remaps its owned skills root", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const sourceSkills = path.join(directory, "codex", "skills");
      const nextSkills = path.join(directory, "codex-next", "skills");
      const config = path.join(directory, "codex", "config.toml");
      await createStore(store, {});
      await writeTextFile(path.join(sourceSkills, "legacy", "SKILL.md"), skillMarkdown("legacy", "Legacy skill."));
      await writeTextFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: "m1", sync: { mode: "folder", storePath: store }, targets: { codex: { adapter: "codex", config, skills: sourceSkills } } }));
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId: "m1", targets: [{ id: "codex", adapter: "codex", config, skills: sourceSkills }] };
      const result = await adoptItems(ctx);
      expect(result.adopted).toContain("codex/legacy");
      expect((await planMachine(ctx)).conflicts).toEqual([]);
      await writeTextFile(path.join(sourceSkills, "manual", "SKILL.md"), skillMarkdown("manual", "User skill."));
      await remapTarget(ctx, "codex", { skills: nextSkills });
      expect(await fs.readFile(path.join(nextSkills, "legacy", "SKILL.md"), "utf8")).toContain("Legacy skill.");
      expect(await fs.readFile(path.join(sourceSkills, "manual", "SKILL.md"), "utf8")).toContain("User skill.");
      await expect(fs.access(path.join(sourceSkills, "legacy"))).rejects.toThrow();
      const journals = (await fs.readdir(path.join(stateDir, "backups"))).filter((name) => name.endsWith(".json"));
      const remapJournal = await Promise.all(journals.map(async (name) => ({ name, raw: JSON.parse(await fs.readFile(path.join(stateDir, "backups", name), "utf8")) as { entries?: { originalPath: string }[] } })));
      const remapFile = remapJournal.find((item) => item.raw.entries?.some((entry) => entry.originalPath === path.join(stateDir, "machine.json")))?.name;
      expect(remapFile).toBeDefined();
      await rollbackApplication(ctx, path.basename(remapFile!, ".json"));
      expect(await fs.readFile(path.join(sourceSkills, "legacy", "SKILL.md"), "utf8")).toContain("Legacy skill.");
      await expect(fs.access(path.join(nextSkills, "legacy"))).rejects.toThrow();
    });
  });

  test("rolls back earlier skills, manifests, and ownership if a later adoption commit fails", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const stateDir = path.join(directory, "state");
      const skills = path.join(directory, "config", ".cursor", "skills");
      await createStore(store, { machineId: "test" });
      await writeTextFile(path.join(skills, "fixture-skill", "SKILL.md"), skillMarkdown("fixture-skill", "Fixture skill."));
      await writeTextFile(path.join(skills, "fixture-two", "SKILL.md"), skillMarkdown("fixture-two", "Second fixture."));
      const machineManifest = path.join(store, "machines", "test", "config.json");
      const machineBefore = await fs.readFile(machineManifest, "utf8");
      const sharedManifest = path.join(store, "shared", "config.json");
      const ctx: EngineContext = { storeRoot: store, stateDir, machineId: "test", targets: [{ id: "cursor", adapter: "cursor", config: path.join(directory, "config", ".cursor", "mcp.json"), skills }] };
      await expect(adoptItems(ctx, {
        groups: [
          { ids: ["fixture-skill"], scope: "machine", targets: ["cursor"] },
          { ids: ["fixture-two"], scope: "shared", targets: ["cursor"] },
        ],
        validateManifest: async (manifest) => {
          if (manifest.skills?.["fixture-two"]) {
            await fs.rm(sharedManifest);
            await fs.mkdir(sharedManifest);
          }
        },
      })).rejects.toThrow("manifest changed during adoption");
      expect(await fs.readFile(machineManifest, "utf8")).toBe(machineBefore);
      expect(await Bun.file(path.join(store, "machines", "test", "skills", "fixture-skill", "SKILL.md")).exists()).toBe(false);
      expect(await Bun.file(path.join(store, "shared", "skills", "fixture-two", "SKILL.md")).exists()).toBe(false);
      expect(await Bun.file(path.join(stateDir, "ownership.json")).exists()).toBe(false);
      expect((await fs.stat(sharedManifest)).isDirectory()).toBe(true);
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

  test("applies a skill only to its target adapters", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, {
        shared: { skills: { demo: { targets: ["codex"] } } },
        sharedSkills: { demo: skillMarkdown("demo", "Codex only.") },
      });
      const codexSkills = path.join(directory, "codex", "skills");
      const cursorSkills = path.join(directory, "cursor", "skills");
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [
        { id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: codexSkills },
        { id: "cursor", adapter: "cursor", config: path.join(directory, "cursor", "mcp.json"), skills: cursorSkills },
      ] };
      await applyPlan(ctx);
      expect(await fs.readFile(path.join(codexSkills, "demo", "SKILL.md"), "utf8")).toContain("Codex only.");
      await expect(fs.access(path.join(cursorSkills, "demo"))).rejects.toThrow();
    });
  });

  test("removes an owned skill when its target adapter is dropped", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, {
        shared: { skills: { demo: { targets: ["codex", "cursor"] } } },
        sharedSkills: { demo: skillMarkdown("demo", "Demo skill.") },
      });
      const codexSkills = path.join(directory, "codex-skills");
      const cursorSkills = path.join(directory, "cursor-skills");
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [
        { id: "codex", adapter: "codex", config: path.join(directory, "codex.toml"), skills: codexSkills },
        { id: "cursor", adapter: "cursor", config: path.join(directory, "cursor.json"), skills: cursorSkills },
      ] };
      await applyPlan(ctx);
      await writeTextFile(path.join(store, "shared", "config.json"), JSON.stringify({ skills: { demo: { targets: ["codex"] } } }));
      expect((await planMachine(ctx)).actions).toContainEqual(expect.objectContaining({ id: "demo", targetId: "cursor", action: "remove" }));
      await applyPlan(ctx);
      expect(await Bun.file(path.join(codexSkills, "demo", "SKILL.md")).exists()).toBe(true);
      await expect(fs.access(path.join(cursorSkills, "demo"))).rejects.toThrow();
    });
  });

  test("supports repeated targets for one adapter without false remap conflicts", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, {
        shared: { skills: { demo: {} } },
        sharedSkills: { demo: skillMarkdown("demo", "Demo skill.") },
      });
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

  test("manages skills for Grok Build and standalone Cursor side by side", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const cursorSkills = path.join(directory, ".cursor", "skills");
      const grokSkills = path.join(directory, ".grok", "skills");
      const machineId = await createStore(store, {
        shared: { skills: { shared_guide: { enabled: true } } },
        sharedSkills: { shared_guide: "---\nname: shared_guide\ndescription: Shared fixture.\n---\n# Shared\n" },
      });
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets: [
        { id: "cursor", adapter: "cursor", config: path.join(directory, ".cursor", "mcp.json"), skills: cursorSkills },
        { id: "grok", adapter: "grok", config: path.join(directory, ".grok", "config.toml"), skills: grokSkills },
      ] };
      await applyPlan(ctx);
      expect(await fs.readFile(path.join(cursorSkills, "shared_guide", "SKILL.md"), "utf8")).toContain("Shared fixture");
      expect(await fs.readFile(path.join(grokSkills, "shared_guide", "SKILL.md"), "utf8")).toContain("Shared fixture");
    });
  });

  test("doctor reports missing target paths only for installed adapters", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, {});
      const ctx: EngineContext = { storeRoot: store, stateDir: path.join(directory, "state"), machineId, homeDir: directory, env: { PATH: "" }, targets: [{ id: "codex", adapter: "codex", config: path.join(directory, "codex", "config.toml"), skills: path.join(directory, "codex", "skills") }] };
      const absent = await runDoctor(ctx);
      expect(absent.findings).toEqual([]);
      expect(absent.ok).toBe(true);
      const installed = await runDoctor(ctx, { resolveExecutable: async (name) => name === "codex" ? path.join(directory, "codex") : null });
      expect(installed.ok).toBe(true);
      expect(installed.findings.some((finding) => finding.message.includes("target config directory is missing: codex"))).toBe(true);
      expect(installed.findings.some((finding) => finding.message.includes("target skills directory is missing: codex"))).toBe(true);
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

  test("doctor hides stale adapter paths when its CLI is absent, but keeps warnings for an installed custom target", async () => {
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
      expect(installed.findings.some((finding) => finding.level === "error")).toBe(false);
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

  test("doctor reports an enabled skill that cannot be resolved", async () => {
    await withTempDir(async (directory) => {
      const store = path.join(directory, "store");
      const machineId = await createStore(store, { shared: { skills: { broken: { enabled: true } } } });
      const doctor = await runDoctor({ storeRoot: store, stateDir: path.join(directory, "state"), machineId, env: { PATH: "" } });
      expect(doctor.ok).toBe(false);
      expect(doctor.findings.some((finding) => finding.message.includes("skill scope is invalid"))).toBe(true);
    });
  });

  test("doctor inspects installed agents with no existing config using machine home", async () => {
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

  test("rolls back across symlinked stateDir spellings, explicit machineConfigPath, and aliased skills remaps", async () => {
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
      const realSkills = path.join(realBase, "codex", "skills");
      const aliasRemappedSkills = path.join(aliasBase, "remapped-skills");
      const machineId = await createStore(store, { shared: { skills: { demo: {} } }, sharedSkills: { demo: "---\nname: demo\ndescription: Demo\n---\n" } });
      await writeTextFile(explicitMachinePath, JSON.stringify({ machine: machineId, sync: { mode: "folder", storePath: store }, targets: { codex: { adapter: "codex", config: path.join(realBase, "codex", "config.toml"), skills: realSkills } } }));
      const applyCtx: EngineContext = { storeRoot: store, stateDir: aliasState, machineId, machineConfigPath: explicitMachinePath };
      const applied = await applyPlan(applyCtx);
      // Roll back via the physical stateDir spelling after applying through the symlinked alias.
      await rollbackApplication({ storeRoot: store, stateDir: realState, machineId, machineConfigPath: explicitMachinePath }, applied.applicationId);
      await applyPlan(applyCtx);
      // Remapping to an alternate symlink spelling of the skills root succeeds and can be rolled back.
      await remapTarget(applyCtx, "codex", { skills: aliasRemappedSkills });
      const backupFiles = (await fs.readdir(path.join(realState, "backups"))).filter((f) => f.endsWith(".json"));
      const parsedBackups = await Promise.all(backupFiles.map(async (f) => ({ id: f.replace(/\.json$/, ""), raw: JSON.parse(await fs.readFile(path.join(realState, "backups", f), "utf8")) as { entries?: { originalPath: string }[] } })));
      const remapId = parsedBackups.find((b) => b.raw.entries?.some((e) => e.originalPath === explicitMachinePath))!.id;
      await rollbackApplication({ storeRoot: store, stateDir: realState, machineId, machineConfigPath: explicitMachinePath }, remapId);
      const restoredMachine = JSON.parse(await fs.readFile(explicitMachinePath, "utf8")) as { targets: { codex: { skills: string } } };
      expect(restoredMachine.targets.codex.skills).toBe(realSkills);
      await expect(fs.access(path.join(aliasRemappedSkills, "demo"))).rejects.toThrow();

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
});
