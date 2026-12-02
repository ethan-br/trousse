import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { exportBundle, importBundle } from "../src/bundle";
import { importFromFleet } from "../src/import-fleet";
import { createStore, withTempDir, writeTextFile } from "./helpers";

describe("portable bundles and Fleet migration", () => {
  test("exports and imports a store and rejects a corrupted payload before writing", async () => {
    await withTempDir(async (dir) => {
      const source = path.join(dir, "source");
      const destination = path.join(dir, "destination");
      await createStore(source, { shared: { mcps: { demo: { command: "node", args: ["x"] } } }, sharedSkills: { greet: "---\nname: greet\ndescription: Greeting\n---\n" } });
      await writeTextFile(path.join(source, "shared", "skills", "greet", "config.json"), '{"asset":true}\n');
      const bundle = path.join(dir, "backup.trousse");
      await exportBundle(source, bundle);
      await importBundle(destination, bundle);
      expect(await fs.readFile(path.join(destination, "shared", "skills", "greet", "SKILL.md"), "utf8")).toContain("name: greet");
      expect(await fs.readFile(path.join(destination, "shared", "skills", "greet", "config.json"), "utf8")).toBe('{"asset":true}\n');
      const broken = path.join(dir, "broken.trousse");
      const value = JSON.parse(await fs.readFile(bundle, "utf8")) as Record<string, unknown>;
      value["integrity"] = "0".repeat(64);
      await fs.writeFile(broken, JSON.stringify(value));
      await expect(importBundle(path.join(dir, "untouched"), broken)).rejects.toThrow();
      await expect(fs.access(path.join(dir, "untouched"))).rejects.toThrow();
    });
  });


  test("rejects case-insensitive bundle collisions before creating a destination", async () => {
    await withTempDir(async (dir) => {
      const bundlePath = path.join(dir, "collision.trousse");
      await writeTextFile(bundlePath, JSON.stringify({ version: 1, integrity: "0".repeat(64), files: [
        { path: "shared/skills/demo/config.json", data: "e30=", sha256: "0".repeat(64) },
        { path: "shared/skills/DEMO/config.json", data: "e30=", sha256: "0".repeat(64) },
      ] }));
      const target = path.join(dir, "not-created");
      await expect(importBundle(target, bundlePath)).rejects.toThrow();
      await expect(fs.access(target)).rejects.toThrow();
    });
  });

  test("imports Fleet config and skill content into the v1 shared and machine layers", async () => {
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { common: {} }, mcps: { helper: { command: "node", args: ["server.js"], enabled: false } } }));
      await writeTextFile(path.join(fleet, "shared", "skills", "common", "SKILL.md"), "---\nname: common\ndescription: Shared\n---\n");
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ mcps: { local: { command: "python", enabled: true } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ skills: { local: { enabled: false, targets: ["codex"], path: "custom/local" } }, mcps: { local: { command: "python", args: ["server.py"], env_vars: ["TOKEN"], bearer_env: "BEARER", targets: ["codex"] } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "custom", "local", "SKILL.md"), "---\nname: local\ndescription: Local\n---\n");
      const privateDir = path.join(dir, "private");
      await writeTextFile(path.join(privateDir, "config.json"), JSON.stringify({ skills: { local: { targets: ["cursor"] } }, mcps: { local: { args: ["private.py"], enabled: false } } }));
      const result = await importFromFleet(fleet, target, { machineId: "m1", privateDir });
      expect(result.migrated).toContain(path.join(target, "shared", "skills", "common"));
      const manifest = JSON.parse(await fs.readFile(path.join(target, "machines", "m1", "config.json"), "utf8")) as { skills: Record<string, { enabled?: boolean; targets?: string[]; path?: string }>; mcps: Record<string, { enabled?: boolean; command?: string; args?: string[]; env_refs?: string[]; bearer_env?: string; targets?: string[] }> };
      expect(manifest.mcps["local"]).toMatchObject({ enabled: false, command: "python", args: ["private.py"], env_refs: ["TOKEN"], bearer_env: "BEARER", targets: ["codex"] });
      expect(manifest.skills["local"]).toMatchObject({ enabled: false, targets: ["cursor"], path: "machines/m1/custom/local" });
      expect(await fs.readFile(path.join(target, "machines", "m1", "custom", "local", "SKILL.md"), "utf8")).toContain("name: local");
    });
  });

  test("preflights absent custom sources for disabled Fleet skills before writing manifests", async () => {
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { demo: { enabled: false, path: "old/demo" } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({}));
      const result = await importFromFleet(fleet, target, { machineId: "m1" });
      expect(result.storeId).toBeTruthy();
      expect(JSON.parse(await fs.readFile(path.join(target, "shared", "config.json"), "utf8")).skills.demo.enabled).toBe(false);
      await expect(fs.access(path.join(target, "shared", "skills"))).rejects.toThrow();
    });
  });

  test("allows missing skill sources when disabled by a private override", async () => {
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const privateDir = path.join(dir, "private");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { gone: { enabled: true, path: "old/gone" } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(privateDir, "config.json"), JSON.stringify({ skills: { gone: { enabled: false } } }));
      const result = await importFromFleet(fleet, target, { machineId: "m1", privateDir });
      expect(result.storeId).toBeTruthy();
      const machineManifest = JSON.parse(await fs.readFile(path.join(target, "machines", "m1", "config.json"), "utf8")) as { skills: Record<string, { enabled?: boolean }> };
      expect(machineManifest.skills["gone"]?.enabled).toBe(false);
    });
  });

  test("ignores a missing shared skill source when superseded by a valid machine skill path", async () => {
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { demo: { enabled: false, path: "legacy/demo" } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ skills: { demo: { enabled: true, path: "skills/demo" } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Replacement\n---\n");
      const result = await importFromFleet(fleet, target, { machineId: "m1" });
      expect(result.storeId).toBeTruthy();
      expect(await fs.readFile(path.join(target, "machines", "m1", "skills", "demo", "SKILL.md"), "utf8")).toContain("Replacement");
    });
  });

  test("validates Fleet skill sources against exact resolveScope semantics across shared, machine, and private layers", async () => {
    const { resolveScope } = await import("../src/resolver");
    // 1. Missing inherited shared path fails even when machine has enabled:true and a default dir.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { demo: { path: "missing/demo" } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ skills: { demo: { enabled: true } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Default\n---\n");
      await expect(importFromFleet(fleet, target, { machineId: "m1" })).rejects.toThrow("missing");
    });
    // 2. Shared-only manifest entry with valid implicit machine dir succeeds and resolves cleanly.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { demo: {} } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(fleet, "machines", "m1", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: MachineImpl\n---\n");
      await importFromFleet(fleet, target, { machineId: "m1" });
      const resolved = await resolveScope(target, "m1");
      expect(resolved.skills["demo"]?.enabled).toBe(true);
    });
    // 3. Valid private custom skill wins over missing public custom path at same relative path.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const privateDir = path.join(dir, "private");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ skills: { demo: { path: "custom/demo" } } }));
      await writeTextFile(path.join(privateDir, "config.json"), JSON.stringify({ skills: { demo: { path: "custom/demo" } } }));
      await writeTextFile(path.join(privateDir, "custom", "demo", "SKILL.md"), "---\nname: demo\ndescription: Private\n---\n");
      await importFromFleet(fleet, target, { machineId: "m1", privateDir });
      const resolved = await resolveScope(target, "m1");
      expect(resolved.skills["demo"]?.enabled).toBe(true);
    });
    // 4. Missing private skill declared at skills/demo is rejected.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const privateDir = path.join(dir, "private");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(privateDir, "config.json"), JSON.stringify({ skills: { demo: { path: "skills/demo" } } }));
      await expect(importFromFleet(fleet, target, { machineId: "m1", privateDir })).rejects.toThrow("missing");
    });
    // 5. Public custom copy cannot displace a private copy at the same destination.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const privateDir = path.join(dir, "private");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ skills: { demo: {}, alias: { path: "skills/demo" } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Public\n---\n");
      await writeTextFile(path.join(privateDir, "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(privateDir, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: PrivateWins\n---\n");
      await importFromFleet(fleet, target, { machineId: "m1", privateDir });
      expect(await fs.readFile(path.join(target, "machines", "m1", "skills", "demo", "SKILL.md"), "utf8")).toContain("PrivateWins");
    });
    // 6. Existing empty machine skill directory in target store shadows shared skill and fails preflight before writing manifests.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { demo: {} } }));
      await writeTextFile(path.join(fleet, "shared", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Shared\n---\n");
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({}));
      await fs.mkdir(path.join(target, "machines", "m1", "skills", "demo"), { recursive: true });
      await expect(importFromFleet(fleet, target, { machineId: "m1" })).rejects.toThrow("SKILL.md");
      await expect(fs.access(path.join(target, "shared", "config.json"))).rejects.toThrow();
    });
    // 7. Public custom copy targeting a nested path inside a private skill tree cannot overwrite private files.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const privateDir = path.join(dir, "private");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ skills: { demo: {}, nested: { path: "skills/demo/nested" } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "skills", "demo", "nested", "SKILL.md"), "---\nname: nested\ndescription: PublicNested\n---\n");
      await writeTextFile(path.join(privateDir, "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(privateDir, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: PrivateRoot\n---\n");
      await writeTextFile(path.join(privateDir, "skills", "demo", "nested", "SKILL.md"), "---\nname: nested\ndescription: PrivateNested\n---\n");
      await importFromFleet(fleet, target, { machineId: "m1", privateDir });
      expect(await fs.readFile(path.join(target, "machines", "m1", "skills", "demo", "nested", "SKILL.md"), "utf8")).toContain("PrivateNested");
    });
    // 8. Existing symlink at implicit machine skill path or directory named SKILL.md fails preflight before writing manifests.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const targetDirSkill = path.join(dir, "trousse-dir-skill");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { demo: {} } }));
      await writeTextFile(path.join(fleet, "shared", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Shared\n---\n");
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({}));
      await fs.mkdir(path.join(targetDirSkill, "machines", "m1", "skills", "demo", "SKILL.md"), { recursive: true });
      await expect(importFromFleet(fleet, targetDirSkill, { machineId: "m1" })).rejects.toThrow("SKILL.md");
      await expect(fs.access(path.join(targetDirSkill, "shared", "config.json"))).rejects.toThrow();
      if (process.platform !== "win32") {
        const targetSymlink = path.join(dir, "trousse-symlink");
        const external = path.join(dir, "external");
        await writeTextFile(path.join(external, "SKILL.md"), "---\nname: demo\ndescription: Ext\n---\n");
        await fs.mkdir(path.join(targetSymlink, "machines", "m1", "skills"), { recursive: true });
        await fs.symlink(external, path.join(targetSymlink, "machines", "m1", "skills", "demo"));
        await expect(importFromFleet(fleet, targetSymlink, { machineId: "m1" })).rejects.toThrow(/symbolic link|symlink/i);
        await expect(fs.access(path.join(targetSymlink, "shared", "config.json"))).rejects.toThrow();
      }
    });
    // 9. Private copy replacing a valid SKILL.md with invalid frontmatter is rejected before writing manifests.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const privateDir = path.join(dir, "private");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ skills: { demo: {} } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Valid\n---\n");
      await writeTextFile(path.join(privateDir, "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(privateDir, "skills", "demo", "SKILL.md"), "not valid frontmatter\n");
      await expect(importFromFleet(fleet, target, { machineId: "m1", privateDir })).rejects.toThrow("frontmatter");
      await expect(fs.access(path.join(target, "shared", "config.json"))).rejects.toThrow();
    });
    // 10. Non-overlapping public nested skill is preserved alongside a private parent skill.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const privateDir = path.join(dir, "private");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ skills: { demo: {}, nested: { path: "skills/demo/nested" } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "skills", "demo", "nested", "SKILL.md"), "---\nname: nested\ndescription: PublicNestedOnly\n---\n");
      await writeTextFile(path.join(privateDir, "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(privateDir, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: PrivateParent\n---\n");
      await importFromFleet(fleet, target, { machineId: "m1", privateDir });
      const resolved = await resolveScope(target, "m1");
      expect(resolved.skills["demo"]?.enabled).toBe(true);
      expect(resolved.skills["nested"]?.enabled).toBe(true);
      expect(await fs.readFile(path.join(target, "machines", "m1", "skills", "demo", "nested", "SKILL.md"), "utf8")).toContain("PublicNestedOnly");
    });
    // 11. File-directory collision between planned copies fails preflight before writing manifests.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ skills: { demo: {}, other: { path: "skills/demo/conflict" } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo\n---\n");
      await writeTextFile(path.join(fleet, "machines", "m1", "skills", "demo", "conflict"), "plain-file");
      const privateDir = path.join(dir, "private");
      await writeTextFile(path.join(privateDir, "config.json"), JSON.stringify({ skills: { other: { path: "skills/demo/conflict" } } }));
      await writeTextFile(path.join(privateDir, "skills", "demo", "conflict", "SKILL.md"), "---\nname: other\ndescription: CollidingDir\n---\n");
      await expect(importFromFleet(fleet, target, { machineId: "m1", privateDir })).rejects.toThrow("collision");
      await expect(fs.access(path.join(target, "shared", "config.json"))).rejects.toThrow();
    });
    // 12. Staged Fleet file cannot overwrite generated manifests, and staged files cannot collide case-insensitively with existing store files.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse-manifest-collision");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { bad: { path: "config.json" } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({}));
      await expect(importFromFleet(fleet, target, { machineId: "m1" })).rejects.toThrow("manifest");
      await expect(fs.access(path.join(target, "shared", "config.json"))).rejects.toThrow();
    });
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse-case-existing");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { demo: {} } }));
      await writeTextFile(path.join(fleet, "shared", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo\n---\n");
      await writeTextFile(path.join(fleet, "shared", "skills", "demo", "readme.txt"), "lower");
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(target, "shared", "skills", "demo", "README.txt"), "upper");
      await expect(importFromFleet(fleet, target, { machineId: "m1" })).rejects.toThrow("case-insensitive collision");
      await expect(fs.access(path.join(target, "shared", "config.json"))).rejects.toThrow();
    });
    // 13. Collision is still detected when BOTH case variants already exist in the target store.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse-both-cases");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { demo: {} } }));
      await writeTextFile(path.join(fleet, "shared", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo\n---\n");
      await writeTextFile(path.join(fleet, "shared", "skills", "demo", "readme.txt"), "lower");
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(target, "shared", "skills", "demo", "README.txt"), "upper");
      await writeTextFile(path.join(target, "shared", "skills", "demo", "readme.txt"), "lower-existing");
      const existingNames = await fs.readdir(path.join(target, "shared", "skills", "demo"));
      if (existingNames.includes("README.txt") && existingNames.includes("readme.txt")) {
        await expect(importFromFleet(fleet, target, { machineId: "m1" })).rejects.toThrow("case-insensitive collision");
        await expect(fs.access(path.join(target, "shared", "config.json"))).rejects.toThrow();
      }
    });
    // 14. Staged lowercase skill.md is rejected regardless of platform flag or an existing lowercase skill.md alias.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse-lower-skill");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { demo: { path: "custom/demo" } } }));
      await writeTextFile(path.join(fleet, "shared", "custom", "demo", "skill.md"), "not valid frontmatter\n");
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({}));
      await writeTextFile(path.join(target, "shared", "custom", "demo", "skill.md"), "---\nname: demo\ndescription: ExistingLower\n---\n");
      const originalDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      try {
        await expect(importFromFleet(fleet, target, { machineId: "m1" })).rejects.toThrow("SKILL.md");
        await expect(fs.access(path.join(target, "shared", "config.json"))).rejects.toThrow();
        expect(await fs.readFile(path.join(target, "shared", "custom", "demo", "skill.md"), "utf8")).toContain("ExistingLower");
      } finally {
        if (originalDescriptor) Object.defineProperty(process, "platform", originalDescriptor);
      }
    });
    // 15. Staged machine directory case-alias (DEMO) cannot shadow shared/skills/demo on case-insensitive filesystems.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse-machine-case-shadow");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { demo: {} } }));
      await writeTextFile(path.join(fleet, "shared", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: SharedValid\n---\n");
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ skills: { other: { enabled: false, path: "skills/DEMO" } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "skills", "DEMO", "SKILL.md"), "not valid frontmatter\n");
      await expect(importFromFleet(fleet, target, { machineId: "m1" })).rejects.toThrow("case-insensitively");
      await expect(fs.access(path.join(target, "shared", "config.json"))).rejects.toThrow();
    });
    // 16. Staged regular file at machines/m1/skills/demo still allows valid fallback to shared/skills/demo.
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse-machine-file-fallback");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { demo: {} } }));
      await writeTextFile(path.join(fleet, "shared", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: SharedFallback\n---\n");
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ skills: { note: { enabled: false, path: "skills/demo" } } }));
      await writeTextFile(path.join(fleet, "machines", "m1", "skills", "demo"), "not a directory\n");
      await importFromFleet(fleet, target, { machineId: "m1" });
      const resolved = await resolveScope(target, "m1");
      expect(resolved.skills["demo"]?.enabled).toBe(true);
    });
  });
});
