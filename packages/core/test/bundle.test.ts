import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { exportBundle, importBundle } from "../src/bundle";
import { createStore, withTempDir, writeTextFile } from "./helpers";

describe("portable bundles", () => {
  test("exports and imports a store and rejects a corrupted payload before writing", async () => {
    await withTempDir(async (dir) => {
      const source = path.join(dir, "source");
      const destination = path.join(dir, "destination");
      await createStore(source, { shared: { skills: { greet: { enabled: true } } }, sharedSkills: { greet: "---\nname: greet\ndescription: Greeting\n---\n" } });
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

  test("re-serializes manifests so legacy MCP credentials never leave the store", async () => {
    await withTempDir(async (dir) => {
      const source = path.join(dir, "source");
      await createStore(source, { shared: { skills: { greet: { enabled: true } } } });
      await writeTextFile(
        path.join(source, "shared", "config.json"),
        '{"skills":{"greet":{"enabled":true}},"mcps":{"legacy":{"url":"https://example.test","headers":{"authorization":"Bearer legacy-secret"}}}}\n',
      );
      const bundle = path.join(dir, "backup.trousse");
      await exportBundle(source, bundle);
      const document = JSON.parse(await fs.readFile(bundle, "utf8")) as { files: { path: string; data: string }[] };
      const manifest = document.files.find((file) => file.path === "shared/config.json");
      expect(manifest).toBeDefined();
      const text = Buffer.from(manifest!.data, "base64").toString("utf8");
      expect(text).not.toContain("mcps");
      expect(text).not.toContain("legacy-secret");
      expect(JSON.parse(text)).toEqual({ skills: { greet: { enabled: true } } });
      const destination = path.join(dir, "destination");
      await importBundle(destination, bundle);
      expect(JSON.parse(await fs.readFile(path.join(destination, "shared", "config.json"), "utf8"))).toEqual({ skills: { greet: { enabled: true } } });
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
});
