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


test("daemon install defaults to the persisted proxy port or 3142", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-daemon-port-"));
  try {
    const store = path.join(directory, "store");
    const state = path.join(directory, "state");
    const fresh = await runCli(["--store", store, "--state-dir", state, "--json", "daemon", "install", "--dry-run"]);
    expect(fresh.code).toBe(0);
    const freshCommand = (JSON.parse(fresh.stdout) as { command: string[] }).command;
    expect(freshCommand[freshCommand.indexOf("--port") + 1]).toBe("3142");
    await fs.mkdir(state, { recursive: true });
    await fs.writeFile(path.join(state, "proxy.json"), `${JSON.stringify({ port: 32111, proxyToken: "persisted-token-value" })}\n`);
    const persisted = await runCli(["--store", store, "--state-dir", state, "--json", "daemon", "install", "--dry-run"]);
    const persistedCommand = (JSON.parse(persisted.stdout) as { command: string[] }).command;
    expect(persistedCommand[persistedCommand.indexOf("--port") + 1]).toBe("32111");
    const explicit = await runCli(["--store", store, "--state-dir", state, "--port", "4050", "--json", "daemon", "install", "--dry-run"]);
    const explicitCommand = (JSON.parse(explicit.stdout) as { command: string[] }).command;
    expect(explicitCommand[explicitCommand.indexOf("--port") + 1]).toBe("4050");
    const ephemeral = await runCli(["--store", store, "--state-dir", state, "--port", "0", "--json", "daemon", "install", "--dry-run"]);
    const ephemeralCommand = (JSON.parse(ephemeral.stdout) as { command: string[] }).command;
    expect(ephemeralCommand[ephemeralCommand.indexOf("--port") + 1]).toBe("0");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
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
