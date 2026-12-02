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
      const bundle = path.join(dir, "backup.trousse");
      await exportBundle(source, bundle);
      await importBundle(destination, bundle);
      expect(await fs.readFile(path.join(destination, "shared", "skills", "greet", "SKILL.md"), "utf8")).toContain("name: greet");
      const broken = path.join(dir, "broken.trousse");
      const value = JSON.parse(await fs.readFile(bundle, "utf8")) as Record<string, unknown>;
      value["integrity"] = "0".repeat(64);
      await fs.writeFile(broken, JSON.stringify(value));
      await expect(importBundle(path.join(dir, "untouched"), broken)).rejects.toThrow();
      await expect(fs.access(path.join(dir, "untouched"))).rejects.toThrow();
    });
  });

  test("imports Fleet config and skill content into the v1 shared and machine layers", async () => {
    await withTempDir(async (dir) => {
      const fleet = path.join(dir, "fleet");
      const target = path.join(dir, "trousse");
      await writeTextFile(path.join(fleet, "shared", "config.json"), JSON.stringify({ skills: { common: {} }, mcps: { helper: { command: "node", args: ["server.js"], enabled: false } } }));
      await writeTextFile(path.join(fleet, "shared", "skills", "common", "SKILL.md"), "---\nname: common\ndescription: Shared\n---\n");
      await writeTextFile(path.join(fleet, "machines", "m1", "config.json"), JSON.stringify({ mcps: { local: { command: "python", enabled: true } } }));
      const result = await importFromFleet(fleet, target, { machineId: "m1" });
      expect(result.migrated).toContain(path.join(target, "shared", "skills", "common"));
      const manifest = JSON.parse(await fs.readFile(path.join(target, "machines", "m1", "config.json"), "utf8")) as { mcps: Record<string, { enabled?: boolean }> };
      expect(manifest.mcps["local"]?.enabled).toBe(true);
    });
  });
});
