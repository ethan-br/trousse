import { expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const runCli = async (args: readonly string[], env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> => {
  const child = Bun.spawn([process.execPath, path.resolve("packages/cli/src/index.ts"), ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
};

test("CLI initializes a store and emits JSON plan output", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-test-"));
  try {
    const store = path.join(directory, "store");
    const state = path.join(directory, "state");
    const init = await runCli(["--store", store, "--state-dir", state, "--json", "init"]);
    expect(init.code).toBe(0);
    const plan = await runCli(["--store", store, "--state-dir", state, "--json", "plan"]);
    expect(plan.code).toBe(0);
    expect(JSON.parse(plan.stdout)).toHaveProperty("planDigest");
    await fs.writeFile(path.join(store, "shared", "conflict.sync-conflict-20260101-000000.json"), "{}\n");
    const blocked = await runCli(["--store", store, "--state-dir", state, "--json", "plan"]);
    expect(blocked.code).toBe(2);
    expect(JSON.parse(blocked.stderr)).toHaveProperty("error", "SyncConflictError");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("init validates existing store metadata before creating anything else", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-init-preflight-"));
  try {
    const store = path.join(directory, "store");
    const state = path.join(directory, "state");
    await fs.mkdir(store, { recursive: true });
    await fs.writeFile(path.join(store, "trousse.json"), '{"version":1,"storeId":3}');
    const result = await runCli(["--store", store, "--state-dir", state, "init"]);
    expect(result.code).toBe(2);
    await expect(fs.access(state)).rejects.toThrow();
    await expect(fs.access(path.join(store, "shared"))).rejects.toThrow();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("init preflights all directory destinations before creating shared skills", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-init-dir-preflight-"));
  try {
    const store = path.join(directory, "store");
    const state = path.join(directory, "state");
    await fs.mkdir(path.join(store, "machines", "default"), { recursive: true });
    await fs.writeFile(path.join(store, "machines", "default", "skills"), "occupied");
    const result = await runCli(["--store", store, "--state-dir", state, "init"]);
    expect(result.code).toBe(2);
    await expect(fs.access(path.join(store, "shared", "skills"))).rejects.toThrow();
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});


test("CLI rejects invalid arguments and formats inline JSON errors", async () => {
  const unknown = await runCli(["--unknown", "init"]);
  expect(unknown.code).toBe(2);
  const extra = await runCli(["init", "unexpected"]);
  expect(extra.code).toBe(2);
  const jsonError = await runCli(["--json=true", "--machine", "../bad", "init"]);
  expect(jsonError.code).toBe(2);
  expect(JSON.parse(jsonError.stderr)).toHaveProperty("error");
  const invalidBoolean = await runCli(["--json=true=false", "init"]);
  expect(invalidBoolean.code).toBe(2);
  const equalsPath = path.join(os.tmpdir(), `trousse=${Date.now()}`);
  const equalsState = path.join(os.tmpdir(), `trousse-state=${Date.now()}`);
  const initWithEquals = await runCli([`--store=${equalsPath}`, `--state-dir=${equalsState}`, "init"]);
  expect(initWithEquals.code).toBe(0);
  await fs.rm(equalsPath, { recursive: true, force: true });
  await fs.rm(equalsState, { recursive: true, force: true });
});

test("CLI config-only remap retains the configured skills path", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-remap-"));
  try {
    const store = path.join(directory, "store");
    const state = path.join(directory, "state");
    const home = path.join(directory, "home");
    const config = path.join(home, ".codex", "config.toml");
    const skills = path.join(home, ".codex", "skills");
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.mkdir(skills, { recursive: true });
    await fs.writeFile(config, "\n");
    const init = await runCli(["--store", store, "--state-dir", state, "--config-dir", home, "--json", "init"]);
    expect(init.code).toBe(0);
    const remappedConfig = path.join(directory, "next", "config.toml");
    const remap = await runCli(["--store", store, "--state-dir", state, "--config-dir", home, "--json", "remap", "codex", "--config", remappedConfig]);
    expect(remap.code).toBe(0);
    const machine = JSON.parse(await fs.readFile(path.join(state, "machine.json"), "utf8")) as { targets: Record<string, { skills: string }> };
    expect(machine.targets.codex?.skills).toBe(skills);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});


test("CLI verify exits nonzero when a native check fails", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-verify-"));
  try {
    const state = path.join(directory, "state");
    const config = path.join(directory, "codex", "config.toml");
    const binDir = path.join(directory, "bin");
    await fs.mkdir(state, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    const executable = path.join(binDir, process.platform === "win32" ? "codex.exe" : "codex");
    await fs.copyFile(process.execPath, executable);
    if (process.platform !== "win32") await fs.chmod(executable, 0o755);
    await fs.writeFile(path.join(state, "machine.json"), JSON.stringify({
      machine: "m1", sync: { mode: "folder", storePath: path.join(directory, "store") },
      targets: { codex: { adapter: "codex", config, skills: path.join(directory, "skills") } },
    }));
    const result = await runCli(["--state-dir", state, "--json", "verify"], { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)[0]).toHaveProperty("status", "failed");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("CLI prints the package version and treats -h as help", async () => {
  for (const flag of ["--version", "-v", "-V"]) {
    const result = await runCli([flag]);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("0.0.1");
  }
  const json = await runCli(["--json", "-V"]);
  expect(json.code).toBe(0);
  expect(json.stdout.trim()).toBe('{"version":"0.0.1"}');
  const withCommand = await runCli(["export", "--version"]);
  expect(withCommand.code).toBe(0);
  expect(withCommand.stdout.trim()).toBe("0.0.1");
  const help = await runCli(["-h"]);
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("--version");
  expect(help.stdout).toContain("-v");
  expect(help.stdout).toContain("-h");
  const commandHelp = await runCli(["init", "-h"]);
  expect(commandHelp.code).toBe(0);
  expect(commandHelp.stdout).toContain("--help");
});

test("discover scans harnesses installed after init instead of the saved machine config", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-discover-"));
  const home = path.join(directory, "home");
  const store = path.join(home, ".trousse", "store");
  const env = { HOME: home, USERPROFILE: home };
  try {
    await fs.mkdir(path.join(home, ".codex", "skills"), { recursive: true });
    await fs.writeFile(path.join(home, ".codex", "config.toml"), "\n");
    const init = await runCli(["--store", store, "--config-dir", home, "--json", "init"], env);
    expect(init.code).toBe(0);
    expect(JSON.parse(init.stdout).targets).toBe(1);
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    await fs.writeFile(path.join(home, ".cursor", "mcp.json"), "{}\n");
    const discover = await runCli(["--config-dir", home, "--json", "discover"], env);
    expect(discover.code).toBe(0);
    expect((JSON.parse(discover.stdout) as { id: string }[]).map((target) => target.id).sort()).toEqual(["codex", "cursor"]);
    const machinePath = path.join(home, ".trousse", "state", "machine.json");
    const saved = JSON.parse(await fs.readFile(machinePath, "utf8")) as { targets: Record<string, unknown> };
    expect(Object.keys(saved.targets)).toEqual(["codex"]);
    await fs.rm(path.join(home, ".codex"), { recursive: true, force: true });
    const live = await runCli(["--config-dir", home, "--json", "discover"], env);
    expect(live.code).toBe(0);
    expect((JSON.parse(live.stdout) as { id: string }[]).map((target) => target.id)).toEqual(["cursor"]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("init merges newly discovered targets and preserves remapped targets and sync", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-merge-"));
  const home = path.join(directory, "home");
  const store = path.join(directory, "store");
  const state = path.join(directory, "state");
  const env = { HOME: home, USERPROFILE: home };
  try {
    await fs.mkdir(path.join(home, ".codex", "skills"), { recursive: true });
    await fs.writeFile(path.join(home, ".codex", "config.toml"), "\n");
    const init = await runCli(["--store", store, "--state-dir", state, "--config-dir", home, "--json", "init"], env);
    expect(init.code).toBe(0);
    const remapped = path.join(directory, "remapped.toml");
    const remap = await runCli(["--state-dir", state, "--json", "remap", "codex", "--config", remapped], env);
    expect(remap.code).toBe(0);
    const machinePath = path.join(state, "machine.json");
    const saved = JSON.parse(await fs.readFile(machinePath, "utf8")) as {
      sync: { mode: string; hubUrl?: string; cachePath?: string; machineToken?: string };
      targets: Record<string, { adapter: string; config: string; skills: string; label?: string }>;
    };
    saved.sync = { mode: "hub", hubUrl: "https://hub.example", cachePath: store, machineToken: "keep-me" };
    const codex = saved.targets.codex;
    if (!codex) throw new Error("codex target missing");
    saved.targets.codex = { ...codex, label: "Work" };
    saved.targets.spare = { adapter: "codex", config: path.join(directory, "spare.toml"), skills: path.join(directory, "spare-skills"), label: "Spare" };
    await fs.writeFile(machinePath, JSON.stringify(saved));
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    await fs.writeFile(path.join(home, ".cursor", "mcp.json"), "{}\n");
    const again = await runCli(["--store", store, "--state-dir", state, "--config-dir", home, "--json", "init"], env);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout).targets).toBe(3);
    const merged = JSON.parse(await fs.readFile(machinePath, "utf8")) as typeof saved;
    expect(merged.sync).toEqual({ mode: "hub", hubUrl: "https://hub.example", cachePath: store, machineToken: "keep-me" });
    expect(merged.targets.codex).toEqual({ ...codex, label: "Work" });
    expect(merged.targets.spare).toEqual(saved.targets.spare);
    expect(merged.targets.cursor).toEqual({ adapter: "cursor", config: path.join(home, ".cursor", "mcp.json"), skills: path.join(home, ".cursor", "skills") });
    await fs.rm(path.join(home, ".cursor"), { recursive: true, force: true });
    const keptBefore = await fs.readFile(machinePath, "utf8");
    const third = await runCli(["--store", store, "--state-dir", state, "--config-dir", home, "--json", "init"], env);
    expect(third.code).toBe(0);
    expect(await fs.readFile(machinePath, "utf8")).toBe(keptBefore);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("CLI init succeeds under a symlinked parent directory while rejecting interior symlinks", async () => {
  if (process.platform === "win32") return;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-symlink-"));
  try {
    const realParent = path.join(directory, "real");
    const aliasParent = path.join(directory, "alias");
    await fs.mkdir(realParent, { recursive: true });
    await fs.symlink(realParent, aliasParent);
    const store = path.join(aliasParent, "store");
    const state = path.join(aliasParent, "state");
    const result = await runCli(["--store", store, "--state-dir", state, "--config-dir", aliasParent, "--json", "init"]);
    expect(result.code).toBe(0);
    const badStore = path.join(aliasParent, "bad-store");
    await fs.mkdir(path.join(badStore, "shared"), { recursive: true });
    await fs.symlink(realParent, path.join(badStore, "shared", "skills"));
    const rejected = await runCli(["--store", badStore, "--state-dir", path.join(aliasParent, "bad-state"), "--config-dir", aliasParent, "--json", "init"]);
    expect(rejected.code).not.toBe(0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
