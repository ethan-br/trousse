import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ScopeManifest } from "../src/schema";

export const withTempDir = async <T>(run: (directory: string) => Promise<T>): Promise<T> => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-test-"));
  try {
    return await run(directory);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
};

export const writeTextFile = async (filePath: string, content: string): Promise<void> => {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
};

export const skillMarkdown = (name: string, description: string): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

export interface StoreFixture {
  readonly machineId?: string;
  readonly shared?: ScopeManifest;
  readonly machine?: ScopeManifest;
  /** Skill id -> SKILL.md content, under `shared/skills`. */
  readonly sharedSkills?: Readonly<Record<string, string>>;
  /** Skill id -> SKILL.md content, under `machines/<id>/skills`. */
  readonly machineSkills?: Readonly<Record<string, string>>;
}

export const createStore = async (storeRoot: string, fixture: StoreFixture): Promise<string> => {
  const machineId = fixture.machineId ?? "m1";

  await writeTextFile(
    path.join(storeRoot, "shared", "config.json"),
    `${JSON.stringify(fixture.shared ?? {}, null, 2)}\n`,
  );
  await writeTextFile(
    path.join(storeRoot, "machines", machineId, "config.json"),
    `${JSON.stringify(fixture.machine ?? {}, null, 2)}\n`,
  );

  for (const [id, content] of Object.entries(fixture.sharedSkills ?? {})) {
    await writeTextFile(path.join(storeRoot, "shared", "skills", id, "SKILL.md"), content);
  }
  for (const [id, content] of Object.entries(fixture.machineSkills ?? {})) {
    await writeTextFile(path.join(storeRoot, "machines", machineId, "skills", id, "SKILL.md"), content);
  }

  return machineId;
};

/**
 * Directory links use junctions on Windows so the fixture works without
 * Developer Mode or elevated symlink privileges.
 */
export const createDirectoryLink = async (target: string, link: string): Promise<void> => {
  await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
};

/** Windows only permits symlinks with Developer Mode or elevated rights. */
export const canCreateSymlinks = async (): Promise<boolean> => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-link-"));
  try {
    await fs.mkdir(path.join(directory, "target"));
    await fs.symlink(path.join(directory, "target"), path.join(directory, "link"), "dir");
    return true;
  } catch {
    return false;
  } finally {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
};
