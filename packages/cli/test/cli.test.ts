import { expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireStateLock } from "@trousse/core";
import cliPackage from "../package.json" with { type: "json" };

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

test("CLI init rejects Folder stores that contain or sit inside local state before writing", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-sync-paths-"));
  const state = path.join(directory, ".trousse", "state");
  try {
    await fs.mkdir(state, { recursive: true });
    const containingStore = path.join(directory, ".trousse");
    const ancestor = await runCli(["--store", containingStore, "--state-dir", state, "init"]);
    expect(ancestor.code).not.toBe(0); expect(ancestor.stderr).toContain("separate from the local state directory");
    expect(await fs.stat(state).then(info => info.isDirectory())).toBe(true);
    await expect(fs.access(path.join(containingStore, "shared"))).rejects.toThrow();
    const nestedStore = path.join(state, "folder-store");
    const nested = await runCli(["--store", nestedStore, "--state-dir", state, "init"]);
    expect(nested.code).not.toBe(0); expect(nested.stderr).toContain("separate from the local state directory");
    await expect(fs.access(nestedStore)).rejects.toThrow();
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
    expect(freshCommand.includes("--port")).toBe(false);
    expect(freshCommand[freshCommand.indexOf("--store") + 1]).toBe(store);
    expect(freshCommand.includes("--machine")).toBe(false);
    const followingSettings = await runCli(["--state-dir", state, "--json", "daemon", "install", "--dry-run"]);
    expect(followingSettings.code).toBe(0);
    const defaultCommand = (JSON.parse(followingSettings.stdout) as { command: string[] }).command;
    expect(defaultCommand.includes("--store")).toBe(false);
    expect(defaultCommand.includes("--machine")).toBe(false);
    await fs.mkdir(state, { recursive: true });
    await fs.writeFile(path.join(state, "proxy.json"), `${JSON.stringify({ port: 32111, proxyToken: "persisted-token-value" })}\n`);
    const persisted = await runCli(["--store", store, "--state-dir", state, "--json", "daemon", "install", "--dry-run"]);
    const persistedCommand = (JSON.parse(persisted.stdout) as { command: string[] }).command;
    expect(persistedCommand.includes("--port")).toBe(false);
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

test("CLI prints the package version and treats -h as help", async () => {
  for (const flag of ["--version", "-v", "-V"]) {
    const result = await runCli([flag]);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(cliPackage.version);
  }
  const json = await runCli(["--version", "--json"]);
  expect(json.code).toBe(0);
  expect(JSON.parse(json.stdout)).toEqual({ version: cliPackage.version });
  const versionCommand = await runCli(["version"]);
  expect(versionCommand.code).toBe(0);
  expect(versionCommand.stdout.trim()).toBe(cliPackage.version);
  const disabled = await runCli(["--version=false"]);
  expect(disabled.code).toBe(0);
  expect(disabled.stdout).toContain("Commands:");
  expect(disabled.stdout.split(/\r?\n/)).not.toContain(cliPackage.version);
  const execHelp = await runCli(["exec", "--help"]);
  expect(execHelp.code).toBe(0);
  expect(execHelp.stdout).toContain("exec MCP");
  const execShortHelp = await runCli(["exec", "-h"]);
  expect(execShortHelp.code).toBe(0);
  expect(execShortHelp.stdout).toContain("--help");
  const invalidVersion = await runCli(["discover", "--open", "--version"]);
  expect(invalidVersion.code).toBe(2);
  expect(invalidVersion.stderr).toContain("--open");
  expect(invalidVersion.stdout).toBe("");
  const bogus = await runCli(["bogus", "--version"]);
  expect(bogus.code).toBe(2);
  expect(bogus.stderr).toContain("unknown command");
  expect(bogus.stdout).toBe("");
  const help = await runCli(["-h"]);
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("--version");
  expect(help.stdout).toContain("-v");
  expect(help.stdout).toContain("-h");
  const commandHelp = await runCli(["init", "-h"]);
  expect(commandHelp.code).toBe(0);
  expect(commandHelp.stdout).toContain("--help");
});

test("keeps implicit state in HOME when Windows has a different native profile", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-home-"));
  const home = path.join(directory, "workspace-home");
  const profile = path.join(directory, "native-profile");
  const nativeHome = process.platform === "win32" ? profile : home;
  const nativeConfig = path.join(nativeHome, ".codex", "config.toml");
  try {
    await fs.mkdir(path.dirname(nativeConfig), { recursive: true });
    await fs.writeFile(nativeConfig, "\n");
    const init = await runCli(["--json", "init"], { HOME: home, USERPROFILE: profile, PATH: "" });
    expect(init.code).toBe(0);
    const saved = await Bun.file(path.join(home, ".trousse", "state", "machine.json")).json();
    expect(saved.targets.codex.config).toBe(nativeConfig);
    expect(await Bun.file(path.join(home, ".trousse", "store", "trousse.json")).exists()).toBe(true);
    expect(await Bun.file(path.join(profile, ".trousse", "state", "machine.json")).exists()).toBe(false);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("discover scans harnesses installed after init instead of the saved machine config", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-discover-"));
  const home = path.join(directory, "home");
  const store = path.join(home, ".trousse", "store");
  const env = { HOME: home, USERPROFILE: home, PATH: "" };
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

test("init adds Grok Build after an older Cursor-only setup and CLI adoption reads both", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-grok-upgrade-"));
  const home = path.join(directory, "home");
  const grokHome = path.join(directory, "grok-home");
  const store = path.join(directory, "store");
  const state = path.join(directory, "state");
  const env = { HOME: home, USERPROFILE: home, GROK_HOME: grokHome, PATH: "", T3CODE_HOME: path.join(home, ".t3") };
  try {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    await fs.writeFile(path.join(home, ".cursor", "mcp.json"), '{"mcpServers":{"cursor_demo":{"command":"node","args":["cursor.js"]}}}\n');
    const firstInit = await runCli(["--store", store, "--state-dir", state, "--config-dir", home, "--json", "init"], env);
    expect(firstInit.code).toBe(0);
    expect(JSON.parse(await fs.readFile(path.join(state, "machine.json"), "utf8")).targets).toHaveProperty("cursor");

    await fs.mkdir(path.join(grokHome, "skills", "grok_guide"), { recursive: true });
    await fs.writeFile(path.join(grokHome, "skills", "grok_guide", "SKILL.md"), "---\nname: grok_guide\ndescription: Grok fixture skill.\n---\n# Guide\n");
    await fs.mkdir(grokHome, { recursive: true });
    await fs.writeFile(path.join(grokHome, "config.toml"), '[mcp_servers.grok_demo]\ncommand = "node"\nargs = ["grok.js"]\nenv = { MODE = "fixture" }\n');
    const upgradedInit = await runCli(["--store", store, "--state-dir", state, "--config-dir", home, "--json", "init"], env);
    expect(upgradedInit.code).toBe(0);
    expect(JSON.parse(upgradedInit.stdout).targets).toBe(2);
    const machine = JSON.parse(await fs.readFile(path.join(state, "machine.json"), "utf8")) as { targets: Record<string, { adapter: string; config: string; skills: string }> };
    const grokId = Object.keys(machine.targets).find((id) => machine.targets[id]?.adapter === "grok");
    if (!grokId) throw new Error("Grok target missing after init");
    expect(grokId).toMatch(/^grok-/);
    expect(machine.targets[grokId]).toEqual({ adapter: "grok", config: path.join(grokHome, "config.toml"), skills: path.join(grokHome, "skills") });
    const discovered = await runCli(["--config-dir", home, "--json", "discover"], env);
    expect((JSON.parse(discovered.stdout) as { id: string }[]).map(target => target.id).sort()).toEqual(["cursor", grokId]);

    const adopted = await runCli(["--store", store, "--state-dir", state, "--json", "adopt", "cursor_demo", "grok_demo", "grok_guide"], env);
    expect(adopted.code).toBe(0);
    expect(JSON.parse(adopted.stdout).adopted).toEqual(["cursor/cursor_demo", `${grokId}/grok_demo`, `${grokId}/grok_guide`]);
    const manifest = await fs.readFile(path.join(store, "machines", "default", "config.json"), "utf8");
    expect(manifest).toContain('"grok_demo"');
    expect(manifest).toContain('"grok_guide"');
    expect(adopted.stdout).not.toContain('"fixture"');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}, 15_000);

test("UI discovers newly installed Grok Build before an explicit target refresh", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-ui-grok-refresh-"));
  const home = path.join(directory, "home");
  const grokHome = path.join(directory, "grok-home");
  const t3Home = path.join(home, ".t3");
  const env = { HOME: home, USERPROFILE: home, GROK_HOME: "", T3CODE_HOME: t3Home, PATH: "" };
  let stopUi: (() => Promise<number>) | undefined;
  try {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    await fs.writeFile(path.join(home, ".cursor", "mcp.json"), "{}\n");
    const init = await runCli(["--config-dir", home, "--json", "init"], env);
    expect(init.code).toBe(0);
    expect(JSON.parse(await fs.readFile(path.join(home, ".trousse", "state", "machine.json"), "utf8")).targets).not.toHaveProperty("grok");

    await fs.mkdir(grokHome, { recursive: true });
    await fs.writeFile(path.join(grokHome, "config.toml"), "model = \"fixture\"\n");
    const settingsDir = path.join(t3Home, "userdata");
    await fs.mkdir(settingsDir, { recursive: true });
    await fs.writeFile(path.join(settingsDir, "settings.json"), JSON.stringify({
      providerInstances: {
        cursor: { driver: "cursor", displayName: "Grok Build", environment: [{ name: "GROK_HOME", value: grokHome }] },
      },
    }));
    const uiProcess = Bun.spawn([process.execPath, path.resolve("packages/cli/src/index.ts"), "--config-dir", home, "--port", "0", "ui"], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
    const stderr = new Response(uiProcess.stderr).text();
    stopUi = async () => { if (uiProcess.exitCode === null) uiProcess.kill("SIGTERM"); return await uiProcess.exited; };
    const reader = uiProcess.stdout.getReader();
    const decoder = new TextDecoder();
    let firstLine = "";
    while (!firstLine.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`UI exited before listening: ${await stderr}`);
      firstLine += decoder.decode(chunk.value, { stream: true });
    }
    expect(firstLine.trim()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const machinePath = path.join(home, ".trousse", "state", "machine.json");
    const beforeRefresh = JSON.parse(await fs.readFile(machinePath, "utf8")) as { targets: Record<string, { adapter: string }> };
    expect(Object.values(beforeRefresh.targets).map(({ adapter }) => adapter)).toEqual(["cursor"]);
    const origin = firstLine.trim();
    const authResponse = await fetch(`${origin}/api/auth/me`);
    const { csrfToken } = await authResponse.json() as { csrfToken: string };
    const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
    const headers = { cookie, origin, "x-csrf-token": csrfToken, "content-type": "application/json" };
    const discovered = await fetch(`${origin}/api/discover`, { method: "POST", headers, body: "{}" });
    expect(await discovered.json()).toMatchObject({ harnesses: expect.arrayContaining([expect.objectContaining({ id: "grok", available: true })]) });
    const refreshed = await fetch(`${origin}/api/targets/refresh`, { method: "POST", headers, body: "{}" });
    expect(refreshed.status).toBe(200);
    const machine = JSON.parse(await fs.readFile(machinePath, "utf8")) as { targets: Record<string, { adapter: string; config: string; skills: string }> };
    expect(Object.values(machine.targets)).toContainEqual({ adapter: "grok", config: path.join(grokHome, "config.toml"), skills: path.join(grokHome, "skills") });
    await stopUi();

    // Preserve a saved target ID even when the same path is discovered automatically.
    const managed = Object.entries(machine.targets).find(([, target]) => target.adapter === "grok")!;
    machine.targets["custom-grok"] = managed[1];
    delete machine.targets[managed[0]];
    const originalMapping = JSON.stringify(machine);
    await fs.writeFile(machinePath, originalMapping);
    const refresh = await runCli(["--config-dir", home, "--json", "init"], { ...env, GROK_HOME: grokHome });
    expect(refresh.code).toBe(0);
    expect(await fs.readFile(machinePath, "utf8")).toBe(originalMapping);
  } finally {
    if (stopUi) await stopUi();
    await fs.rm(directory, { recursive: true, force: true });
  }
}, 15_000);

test("init does not add a second Grok target when the saved config uses a tilde", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-grok-tilde-"));
  const home = path.join(directory, "home");
  const env = { HOME: home, USERPROFILE: home, GROK_HOME: "", T3CODE_HOME: path.join(home, "no-t3") };
  try {
    await fs.mkdir(path.join(home, ".grok"), { recursive: true });
    await fs.writeFile(path.join(home, ".grok", "config.toml"), "model = \"fixture\"\n");
    const first = await runCli(["--config-dir", home, "--json", "init"], env);
    expect(first.code).toBe(0);
    const machinePath = path.join(home, ".trousse", "state", "machine.json");
    const machine = JSON.parse(await fs.readFile(machinePath, "utf8")) as { targets: Record<string, { adapter: string; config: string; skills: string }> };
    const saved = machine.targets.grok;
    if (!saved) throw new Error("expected the default Grok target");
    expect(saved.config).toBe(path.join(home, ".grok", "config.toml"));
    delete machine.targets.grok;
    machine.targets["custom-grok"] = { ...saved, config: "~/.grok/config.toml", skills: "~/.grok/skills" };
    await fs.writeFile(machinePath, JSON.stringify(machine));
    const second = await runCli(["--config-dir", home, "--json", "init"], env);
    expect(second.code).toBe(0);
    const refreshed = JSON.parse(await fs.readFile(machinePath, "utf8")) as { targets: Record<string, { adapter: string }> };
    expect(Object.keys(refreshed.targets).filter((id) => refreshed.targets[id]?.adapter === "grok")).toEqual(["custom-grok"]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("init records an installed harness even when its config and skills paths do not exist", async () => {
  if (process.platform === "win32") return;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-installed-"));
  const home = path.join(directory, "machine-home");
  const bin = path.join(directory, "bin");
  try {
    await fs.mkdir(bin, { recursive: true });
    const codex = path.join(bin, "codex");
    await fs.writeFile(codex, "placeholder");
    await fs.chmod(codex, 0o755);
    const init = await runCli(["--store", path.join(directory, "store"), "--state-dir", path.join(directory, "state"), "--config-dir", home, "--json", "init"], { HOME: path.join(directory, "daemon-home"), USERPROFILE: path.join(directory, "daemon-home"), PATH: bin });
    expect(init.code).toBe(0);
    expect(JSON.parse(init.stdout).targets).toBe(1);
    const machine = JSON.parse(await fs.readFile(path.join(directory, "state", "machine.json"), "utf8")) as { targets: Record<string, { adapter?: string; config: string; skills: string }> };
    expect(machine.targets.codex).toEqual({ adapter: "codex", config: path.join(home, ".codex", "config.toml"), skills: path.join(home, ".codex", "skills") });
    await expect(fs.access(machine.targets.codex!.config)).rejects.toThrow();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("discover ignores a non-directory state dir and scans config-dir", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-discover-state-"));
  const home = path.join(directory, "home");
  const config = path.join(directory, "config");
  const stateFile = path.join(directory, "state-file");
  const env = { HOME: home, USERPROFILE: home, PATH: "" };
  try {
    await fs.mkdir(home, { recursive: true });
    await fs.writeFile(stateFile, "not-a-directory\n");
    await fs.mkdir(path.join(config, ".codex", "skills"), { recursive: true });
    await fs.writeFile(path.join(config, ".codex", "config.toml"), "\n");
    const discover = await runCli(["--config-dir", config, "--state-dir", stateFile, "--json", "discover"], env);
    expect(discover.code).toBe(0);
    expect(discover.stderr).toBe("");
    expect((JSON.parse(discover.stdout) as { id: string }[]).map((target) => target.id)).toEqual(["codex"]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("init reports a held state lock without corrupting machine.json, then merges on retry", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-init-race-"));
  const state = path.join(directory, "state");
  const store = path.join(directory, "store");
  const homeA = path.join(directory, "a");
  const homeB = path.join(directory, "b");
  const env = { HOME: directory, USERPROFILE: directory, PATH: "" };
  const release = await acquireStateLock(state);
  try {
    await fs.mkdir(path.join(homeA, ".cursor"), { recursive: true });
    await fs.writeFile(path.join(homeA, ".cursor", "mcp.json"), "{}\n");
    await fs.mkdir(path.join(homeB, ".codex", "skills"), { recursive: true });
    await fs.writeFile(path.join(homeB, ".codex", "config.toml"), "\n");
    const spareConfig = path.join(directory, "spare.toml");
    const spareSkills = path.join(directory, "spare-skills");
    const machinePath = path.join(state, "machine.json");
    const original = JSON.stringify({
      machine: "default",
      sync: { mode: "folder", storePath: store },
      targets: { spare: { adapter: "codex", config: spareConfig, skills: spareSkills, label: "Spare" } },
    });
    await fs.writeFile(machinePath, original);
    const blocked = await runCli(["--store", store, "--state-dir", state, "--config-dir", homeA, "--json", "init"], env);
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain("state lock");
    expect(await fs.readFile(machinePath, "utf8")).toBe(original);
    await release();
    const cursor = await runCli(["--store", store, "--state-dir", state, "--config-dir", homeA, "--json", "init"], env);
    const codex = await runCli(["--store", store, "--state-dir", state, "--config-dir", homeB, "--json", "init"], env);
    expect(cursor.code).toBe(0);
    expect(codex.code).toBe(0);
    const merged = JSON.parse(await fs.readFile(machinePath, "utf8")) as {
      sync: { mode: string; storePath: string };
      targets: Record<string, { adapter?: string; config?: string; skills?: string; label?: string }>;
    };
    expect(merged.sync).toEqual({ mode: "folder", storePath: store });
    expect(merged.targets.spare).toMatchObject({ config: spareConfig, skills: spareSkills, label: "Spare" });
    expect(merged.targets.cursor?.config).toBe(path.join(homeA, ".cursor", "mcp.json"));
    expect(merged.targets.codex?.config).toBe(path.join(homeB, ".codex", "config.toml"));
  } finally {
    await release().catch(() => undefined);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("init and ui reject a machine.json symlink that escapes the state directory", async () => {
  if (process.platform === "win32") return;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-machine-link-"));
  const home = path.join(directory, "home");
  const store = path.join(directory, "store");
  const state = path.join(directory, "state");
  const outside = path.join(directory, "outside.json");
  const env = { HOME: home, USERPROFILE: home, PATH: "" };
  try {
    await fs.mkdir(state, { recursive: true });
    await fs.writeFile(outside, "{not json");
    await fs.symlink(outside, path.join(state, "machine.json"));
    const init = await runCli(["--store", store, "--state-dir", state, "--config-dir", home, "init"], env);
    expect(init.code).not.toBe(0);
    expect(init.stderr).toContain("symbolic link");
    expect(init.stderr).not.toMatch(/Unexpected token|SyntaxError|invalid machine/i);
    const ui = await runCli(["--store", store, "--state-dir", state, "--config-dir", home, "ui", "--port", "0"], env);
    expect(ui.code).not.toBe(0);
    expect(ui.stderr).toContain("symbolic link");
    expect(ui.stderr).not.toMatch(/Unexpected token|SyntaxError|invalid machine/i);
    expect(ui.stdout).toBe("");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("ui rejects malformed and symlinked store metadata before listening", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-ui-metadata-"));
  const home = path.join(directory, "home");
  const store = path.join(directory, "store");
  const state = path.join(directory, "state");
  const env = { HOME: home, USERPROFILE: home };
  try {
    const init = await runCli(["--store", store, "--state-dir", state, "--config-dir", home, "init"], env);
    expect(init.code).toBe(0);
    const metadataPath = path.join(store, "trousse.json");
    await fs.writeFile(metadataPath, "{\"version\":1,\"storeId\":3}");
    const malformed = await runCli(["--store", store, "--state-dir", state, "--config-dir", home, "ui", "--port", "0"], env);
    expect(malformed.code).toBe(2);
    expect(malformed.stderr).toContain("store metadata");
    expect(malformed.stdout).toBe("");
    if (process.platform !== "win32") {
      const real = path.join(directory, "real-meta.json");
      await fs.writeFile(real, await fs.readFile(metadataPath));
      await fs.rm(metadataPath);
      await fs.symlink(real, metadataPath);
      const linked = await runCli(["--store", store, "--state-dir", state, "--config-dir", home, "ui", "--port", "0"], env);
      expect(linked.code).not.toBe(0);
      expect(linked.stderr).toContain("symbolic link");
      expect(linked.stdout).toBe("");
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("init merges newly discovered targets and preserves remapped targets and sync", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-merge-"));
  const home = path.join(directory, "home");
  const store = path.join(directory, "store");
  const state = path.join(directory, "state");
  const env = { HOME: home, USERPROFILE: home, PATH: "" };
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

test("exec uses the shell environment when the vault is missing or has no matching secret", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-exec-env-"));
  const cli = path.resolve("packages/cli/src/index.ts");
  const run = async (args: readonly string[], env: NodeJS.ProcessEnv, input?: string) => {
    const child = Bun.spawn([process.execPath, cli, ...args], { stdout: "pipe", stderr: "pipe", stdin: input === undefined ? "ignore" : new Blob([input]), env: { ...process.env, ...env } });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, stdout, stderr };
  };
  try {
    const store = path.join(directory, "store");
    const state = path.join(directory, "state");
    expect((await run(["--store", store, "--state-dir", state, "init"], {})).code).toBe(0);
    await fs.writeFile(path.join(store, "shared", "config.json"), JSON.stringify({ mcps: { demo: { command: process.execPath, args: ["-e", "process.stdout.write(process.env.MCP_SECRET ?? 'missing')"], env_refs: ["MCP_SECRET"] } } }));
    const missingVault = await run(["--store", store, "--state-dir", state, "exec", "demo"], { MCP_SECRET: "from-env" });
    expect(missingVault.code, missingVault.stderr).toBe(0);
    expect(missingVault.stdout).toContain("from-env");
    const seeded = await run(["--store", store, "--state-dir", state, "vault", "set", "OTHER"], {}, "other-value");
    expect(seeded.code, seeded.stderr).toBe(0);
    const missingKey = await run(["--store", store, "--state-dir", state, "exec", "demo"], { MCP_SECRET: "from-env-again" });
    expect(missingKey.code, missingKey.stderr).toBe(0);
    expect(missingKey.stdout).toContain("from-env-again");
    expect(missingKey.stdout).not.toContain("missing");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
