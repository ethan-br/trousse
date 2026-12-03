import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateServiceManifest } from "../src/service";
import { acquireStateLock, readProxyEndpoint, runDoctor, writeProxyEndpoint } from "@trousse/core";
import { TrousseDaemon } from "../src/daemon";
import { getSyncRuntimeStatus } from "@trousse/sync";
import { makeVaultService, generateVaultKey, startHttpProxy } from "@trousse/proxy";
import { XMLParser, XMLValidator } from "fast-xml-parser";

describe("user service manifests", () => {
  test("quotes special command arguments in native service formats", () => {
    const args = ["two words", 'a"quote', "\\backslash", "%h", "$HOME", "&<>"];
    const launch = generateServiceManifest({ platform: "darwin", homeDir: "/home/test", command: ["/opt/a&<>/daemon", ...args] }).contents;
    expect(launch).toContain("/opt/a&amp;&lt;&gt;/daemon"); expect(launch).toContain("two words"); expect(launch).toContain("a&quot;quote");
    const systemd = generateServiceManifest({ platform: "linux", homeDir: "/home/test", command: ["/opt/trousse daemon", ...args] }).contents;
    expect(systemd).toContain('"two words"'); expect(systemd).toContain('a\\"quote'); expect(systemd).toContain("%%h"); expect(systemd).toContain("$$HOME");
    const task = generateServiceManifest({ platform: "win32", homeDir: "C:/Users/test", command: ["C:/Program Files/a&<>.exe", ...args] }).contents;
    expect(task).toContain('xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"'); expect(task).toContain("a&amp;&lt;&gt;.exe"); expect(task).toContain("&quot;two words&quot;"); expect(task).toContain("&amp;&lt;&gt;");
  });
  test("generates all supported platform manifests", () => {
    expect(generateServiceManifest({ platform: "darwin", homeDir: "/home/test", command: ["/bin/echo", "test"] }).contents).toContain("dev.trousse.daemon");
    expect(generateServiceManifest({ platform: "linux", homeDir: "/home/test", command: ["/bin/echo", "test"] }).path).toContain("systemd");
    expect(generateServiceManifest({ platform: "win32", homeDir: "C:/Users/test", command: ["echo.exe", "test"] }).contents).toContain("TrousseDaemon");
  });
  test("validates Windows and macOS manifests as XML with expected structure",()=>{const win=generateServiceManifest({platform:"win32",homeDir:"C:/Users/test",command:["C:/Trousse.exe","arg"]}).contents;expect(XMLValidator.validate(win)).toBe(true);const w=new XMLParser({ignoreAttributes:false,attributeNamePrefix:"@_"}).parse(win);const task=w.Task;expect(task["@_xmlns"]).toBe("http://schemas.microsoft.com/windows/2004/02/mit/task");expect(task.Actions.Exec.Command).toBe("C:/Trousse.exe");expect(task.Actions.Exec.Arguments).toBe("arg");const mac=generateServiceManifest({platform:"darwin",homeDir:"/Users/test",command:["/opt/trousse","arg"]}).contents;expect(XMLValidator.validate(mac)).toBe(true);const m=new XMLParser().parse(mac);expect(m.plist.dict.key[0]).toBe("Label");expect(m.plist.dict.array.string).toEqual(["/opt/trousse","arg"]);});
  test("keeps systemd argument boundaries and rejects line injection",()=>{const contents=generateServiceManifest({platform:"linux",homeDir:"/home/test",command:["/opt/trousse","","'leading","%h","$HOME",'a"b',"a\\b","semi;colon"]}).contents;const line=contents.split("\n").find(x=>x.startsWith("ExecStart="))!;expect(line).toContain('""');expect(line).toContain('"\'leading"');expect(line).toContain('"%%h"');expect(line).toContain('"$$HOME"');expect(line).toContain('"a\\\"b"');expect(line).toContain('"a\\\\b"');expect(line).toContain('"semi;colon"');expect(()=>generateServiceManifest({platform:"linux",command:["/bin/echo","bad\nExecStart=/bin/sh"]})).toThrow("control characters");});
});
  test("leaves dollar signs in the systemd executable path literal",()=>{const line=generateServiceManifest({platform:"linux",homeDir:"/tmp",command:["/tmp/trousse$daemon","$HOME"]}).contents.split("\n").find(x=>x.startsWith("ExecStart="))!;expect(line).toBe('ExecStart="/tmp/trousse$daemon" "$$HOME"');});
  test.skipIf(process.platform !== "linux" || !Bun.which("systemd-analyze"))("accepts generated systemd unit with a dollar-sign executable path",async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),"trousse-systemd-"));const executable=path.join(dir,"trousse$daemon");const unit=path.join(dir,"trousse.service");try{await writeFile(executable,"#!/bin/sh\nexit 0\n");await chmod(executable,0o755);const manifest=generateServiceManifest({platform:"linux",homeDir:dir,command:[executable,"$HOME"]});await writeFile(unit,manifest.contents);const proc=Bun.spawn(["systemd-analyze","verify","--user",unit],{stdout:"pipe",stderr:"pipe"});const [stdout,stderr,code]=await Promise.all([proc.stdout.text(),proc.stderr.text(),proc.exited]);expect(code,`${stdout}${stderr}`).toBe(0);}finally{await rm(dir,{recursive:true,force:true});}});
describe("daemon lifecycle", () => {
  test("writes state, serves health and removes state on stop", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-")); const vault = makeVaultService(path.join(dir, "vault.json"), generateVaultKey()); const syncConfig = { mode: "folder" as const, storePath: path.join(dir, "store") }; const daemon = new TrousseDaemon({ stateDir: dir, machineId: "daemon-test", syncConfig, mcps: {}, vault });
    try {
      const [handle, concurrent] = await Promise.all([daemon.start(), daemon.start()]); expect(concurrent).toBe(handle); const state = JSON.parse(await readFile(handle.statePath, "utf8")); expect(state.port).toBe(handle.port); expect(state.proxyToken).toBe(handle.proxyToken); expect(state.mode).toBe("folder");
      const syncStatus = await getSyncRuntimeStatus(dir, "daemon-test", syncConfig); expect(syncStatus.daemonRunning).toBe(true); expect(syncStatus.restartRequired).toBe(false); expect(syncStatus.connectionState).toBe("active");
      const response = await fetch(`http://127.0.0.1:${handle.port}/health`); expect(await response.json()).toEqual({ status: "ok", mcps: [] });
      await handle.stop(); await expect(readFile(handle.statePath, "utf8")).rejects.toThrow();
    } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
  test("prevents a second daemon instance from replacing owned state",async()=>{const dir=await mkdtemp(path.join(os.tmpdir(),"trousse-daemon-owner-"));const vault=makeVaultService(path.join(dir,"vault"),generateVaultKey());const one=new TrousseDaemon({stateDir:path.join(dir,"state"),mcps:{},vault}),two=new TrousseDaemon({stateDir:path.join(dir,"state"),mcps:{},vault});try{const handle=await one.start();const original=await readFile(handle.statePath,"utf8");await expect(two.start()).rejects.toThrow("already owns");expect(await readFile(handle.statePath,"utf8")).toBe(original);await one.stop();}finally{await one.stop();await two.stop();await rm(dir,{recursive:true,force:true});}}, 15_000);
  test("reuses the persisted proxy port and token across restarts", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-persist-"));
    const stateDir = path.join(dir, "state");
    const vault = makeVaultService(path.join(dir, "vault"), generateVaultKey());
    const first = new TrousseDaemon({ stateDir, mcps: {}, vault });
    const second = new TrousseDaemon({ stateDir, mcps: {}, vault });
    try {
      const started = await first.start();
      expect(started.port).toBeGreaterThan(0);
      const proxy = JSON.parse(await readFile(path.join(stateDir, "proxy.json"), "utf8")) as { port: number; proxyToken: string };
      expect(proxy).toEqual({ port: started.port, proxyToken: started.proxyToken });
      if (process.platform !== "win32") expect((await stat(path.join(stateDir, "proxy.json"))).mode & 0o777).toBe(0o600);
      await started.stop();
      const restarted = await second.start();
      expect(restarted.port).toBe(started.port);
      expect(restarted.proxyToken).toBe(started.proxyToken);
      const health = await fetch(`http://127.0.0.1:${restarted.port}/health`);
      expect(health.status).toBe(200);
      await restarted.stop();
    } finally { await first.stop(); await second.stop(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
  test("keeps omitted ports ephemeral and honors an explicit zero", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-ephemeral-"));
    const leftDir = path.join(dir, "left");
    const rightDir = path.join(dir, "right");
    const vault = (name: string) => makeVaultService(path.join(dir, name), generateVaultKey());
    const left = new TrousseDaemon({ stateDir: leftDir, mcps: {}, vault: vault("left-vault") });
    const right = new TrousseDaemon({ stateDir: rightDir, mcps: {}, vault: vault("right-vault") });
    const pinnedDir = path.join(dir, "pinned");
    await mkdir(pinnedDir, { recursive: true });
    await writeFile(path.join(pinnedDir, "proxy.json"), `${JSON.stringify({ port: 1, proxyToken: "persisted-token-value" })}\n`);
    const pinned = new TrousseDaemon({ stateDir: pinnedDir, mcps: {}, vault: vault("pinned-vault"), proxyPort: 0 });
    try {
      const [leftHandle, rightHandle] = await Promise.all([left.start(), right.start()]);
      expect(leftHandle.port).not.toBe(rightHandle.port);
      expect(leftHandle.proxyToken).not.toBe(rightHandle.proxyToken);
      const ephemeral = await pinned.start();
      expect(ephemeral.port).not.toBe(1);
      expect(ephemeral.proxyToken).toBe("persisted-token-value");
      expect(JSON.parse(await readFile(path.join(pinnedDir, "proxy.json"), "utf8"))).toEqual({ port: 1, proxyToken: "persisted-token-value" });
      await leftHandle.stop(); await rightHandle.stop(); await ephemeral.stop();
    } finally { await left.stop(); await right.stop(); await pinned.stop(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
  test("keeps a proxy token created while startup is waiting", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-race-"));
    const stateDir = path.join(dir, "state");
    const token = "c".repeat(32);
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const freePort = probe.port ?? 0;
    probe.stop(true);
    await mkdir(stateDir, { recursive: true });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const daemon = new TrousseDaemon({ stateDir, mcps: {}, vault: makeVaultService(path.join(dir, "vault"), generateVaultKey()), proxyPort: freePort, beforeStart: () => gate });
    const starting = daemon.start();
    await writeFile(path.join(stateDir, "proxy.json"), `${JSON.stringify({ port: freePort, proxyToken: token })}\n`);
    release();
    try {
      const handle = await starting;
      expect(handle.proxyToken).toBe(token);
      expect(JSON.parse(await readFile(path.join(stateDir, "proxy.json"), "utf8")).proxyToken).toBe(token);
      await handle.stop();
    } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
  test("releases the daemon lock when proxy.json is unusable and accepts a repaired file", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-repair-"));
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const file = path.join(stateDir, "proxy.json");
    await writeFile(file, "null\n");
    const daemon = new TrousseDaemon({ stateDir, mcps: {}, vault: makeVaultService(path.join(dir, "vault"), generateVaultKey()), proxyPort: 0 });
    try {
      await expect(daemon.start()).rejects.toThrow(/invalid/);
      const token = "d".repeat(32);
      await writeFile(file, `${JSON.stringify({ port: 1, proxyToken: token })}\n`);
      const handle = await daemon.start();
      expect(handle.proxyToken).toBe(token);
      expect(handle.port).not.toBe(1);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ port: 1, proxyToken: token });
      await handle.stop();
    } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
  test.skipIf(process.platform === "win32")("rejects a symlinked proxy.json without sticking the daemon lock", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-symlink-"));
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const file = path.join(stateDir, "proxy.json");
    await symlinkFallback(file, path.join(dir, "outside"));
    const daemon = new TrousseDaemon({ stateDir, mcps: {}, vault: makeVaultService(path.join(dir, "vault"), generateVaultKey()), proxyPort: 0 });
    try {
      await expect(daemon.start()).rejects.toThrow(/symbolic link|junction|regular file/);
      await rm(file);
      const token = "d".repeat(32);
      await writeFile(file, `${JSON.stringify({ port: 1, proxyToken: token })}\n`);
      const handle = await daemon.start();
      expect(handle.proxyToken).toBe(token);
      await handle.stop();
    } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
  test("warns when the running daemon endpoint does not match proxy.json", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-mismatch-"));
    const stateDir = path.join(dir, "state");
    const store = path.join(dir, "store");
    const token = "e".repeat(32);
    await mkdir(path.join(store, "shared"), { recursive: true });
    await mkdir(path.join(store, "machines", "m1"), { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(store, "shared", "config.json"), JSON.stringify({ mcps: { demo: { url: "https://mcp.example/mcp", oauth: { mode: "proxy" }, targets: ["codex"] } } }));
    await writeFile(path.join(store, "machines", "m1", "config.json"), "{}\n");
    await writeFile(path.join(stateDir, "proxy.json"), `${JSON.stringify({ port: 1, proxyToken: token })}\n`);
    const daemon = new TrousseDaemon({ stateDir, mcps: {}, vault: makeVaultService(path.join(dir, "vault"), generateVaultKey()), proxyPort: 0 });
    try {
      await daemon.start();
      const doctor = await runDoctor({ storeRoot: store, stateDir, machineId: "m1", targets: [{ id: "codex", adapter: "codex", config: path.join(dir, "codex.toml"), skills: path.join(dir, "skills") }] });
      const messages = doctor.findings.map((finding) => finding.message).join("\n");
      expect(messages).toContain("different proxy port or token");
      expect(messages).not.toContain(token);
      expect(messages).not.toContain("trousse daemon start");
    } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
  test("keeps the saved proxy endpoint when the requested port is already taken", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-busy-port-"));
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const busy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy") });
    const occupied = busy.port ?? 0;
    const previous = { port: 32111, proxyToken: "f".repeat(32) };
    const file = path.join(stateDir, "proxy.json");
    await writeFile(file, `${JSON.stringify(previous)}\n`);
    const daemon = new TrousseDaemon({ stateDir, mcps: {}, vault: makeVaultService(path.join(dir, "vault"), generateVaultKey()), proxyPort: occupied });
    try {
      await expect(daemon.start()).rejects.toThrow();
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(previous);
      busy.stop(true);
      const handle = await daemon.start();
      expect(handle.port).toBe(occupied);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ port: occupied, proxyToken: previous.proxyToken });
      await handle.stop();
    } finally { busy.stop(true); await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
  test("holds a single engine state lock across proxy read, bind, and persistence", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-single-lock-"));
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const file = path.join(stateDir, "proxy.json");
    const lockPath = path.join(stateDir, ".lock");
    const previous = { port: 32112, proxyToken: "a".repeat(32) };
    await writeFile(file, `${JSON.stringify(previous)}\n`);
    const readLockToken = (): string | null => {
      try {
        const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: unknown };
        return typeof parsed.token === "string" ? parsed.token : null;
      } catch {
        return null;
      }
    };
    const releaseHeld = await acquireStateLock(stateDir);
    const blocked = new TrousseDaemon({ stateDir, mcps: {}, vault: makeVaultService(path.join(dir, "vault-a"), generateVaultKey()), proxyPort: 0 });
    try {
      await expect(blocked.start()).rejects.toThrow("another Trousse operation holds the state lock");
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(previous);
    } finally {
      await releaseHeld();
      await blocked.stop();
    }
    const observations: Array<{ op: "read" | "bind" | "write"; token: string | null }> = [];
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const nextPort = probe.port ?? 0;
    probe.stop(true);
    const daemon = new TrousseDaemon({
      stateDir,
      mcps: {},
      vault: makeVaultService(path.join(dir, "vault-b"), generateVaultKey()),
      proxyPort: nextPort,
      readProxyEndpoint: async (targetStateDir) => {
        observations.push({ op: "read", token: readLockToken() });
        return readProxyEndpoint(targetStateDir);
      },
      startHttpProxy: (options) => {
        observations.push({ op: "bind", token: readLockToken() });
        return startHttpProxy(options);
      },
      writeProxyEndpoint: async (targetStateDir, endpoint) => {
        observations.push({ op: "write", token: readLockToken() });
        return writeProxyEndpoint(targetStateDir, endpoint);
      },
    });
    try {
      const handle = await daemon.start();
      expect(observations.map((entry) => entry.op)).toEqual(["read", "bind", "write"]);
      for (const entry of observations) {
        expect(entry.token).toMatch(/^[0-9a-f]{32}$/);
      }
      expect(new Set(observations.map((entry) => entry.token)).size).toBe(1);
      expect(readLockToken()).toBeNull();
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ port: nextPort, proxyToken: previous.proxyToken });
      // State lock is released once startup finishes.
      const releaseAfter = await acquireStateLock(stateDir);
      await releaseAfter();
      await handle.stop();
    } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
});

const symlinkFallback = async (link: string, target: string): Promise<void> => {
  const { symlink } = await import("node:fs/promises");
  await symlink(target, link);
};
