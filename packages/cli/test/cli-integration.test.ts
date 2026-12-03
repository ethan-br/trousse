import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateVaultKey } from "@trousse/proxy";
import { startHubServer } from "@trousse/sync";

const cli = path.resolve(import.meta.dir, "../src/index.ts");
const run = async (home: string, args: string[], input?: string, vaultKey?: string, extraEnv: Record<string, string> = {}) => {
  const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv, ...(vaultKey ? { TROUSSE_VAULT_KEY: vaultKey } : {}) }, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { stdout, stderr, exitCode };
};

describe("integrated CLI commands", () => {
  test("handles vault input, daemon status, Hub invites, and option validation", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "trousse-cli-integration-"));
    const vaultKey = generateVaultKey();
    try {
      const vault = await run(home, ["vault", "set", "API_KEY", "--store", path.join(home, "store"), "--state-dir", path.join(home, "state")], "secret-value\n", vaultKey);
      expect(vault.exitCode).toBe(0); expect(vault.stdout).not.toContain("secret-value");
      const listed = await run(home, ["vault", "list", "--store", path.join(home, "store"), "--state-dir", path.join(home, "state")], undefined, vaultKey); expect(listed.stdout).toContain("API_KEY"); expect(listed.stdout).not.toContain("secret-value");
      const status = await run(home, ["daemon", "status", "--state-dir", path.join(home, "missing-state")]); expect(status.exitCode).toBe(0); expect(status.stdout).toContain("false");
      const invite = await run(home, ["hub", "invite", "peer-a", "--db", path.join(home, "hub.sqlite")]); expect(invite.exitCode).toBe(0); expect(invite.stdout).toContain("token");
      const invalid = await run(home, ["ui", "--port", "70000"]); expect(invalid.exitCode).toBe(2); expect(invalid.stderr).toContain("--port");
      const badFlag = await run(home, ["serve", "--trust-proxy"]); expect(badFlag.exitCode).toBe(2); expect(badFlag.stderr).toContain("passphrase-env");
    } finally { await rm(home, { recursive: true, force: true }); }
  }, 30_000);

  test("joins a Hub using the invite token and persists only the peer credentials", async () => {
    let joinLabel: unknown;
    const home = await mkdtemp(path.join(os.tmpdir(), "trousse-cli-join-"));
    const folderStore = path.join(home, ".trousse", "store"); const stateDir = path.join(home, ".trousse", "state");
    await mkdir(path.join(folderStore, "shared"), { recursive: true }); await mkdir(path.join(folderStore, "machines", "old-box"), { recursive: true }); await mkdir(stateDir, { recursive: true });
    const folderManifest = '{"skills":{"original":{"enabled":true}}}';
    await writeFile(path.join(folderStore, "shared", "config.json"), folderManifest); await writeFile(path.join(folderStore, "machines", "old-box", "config.json"), folderManifest);
    await writeFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: "old-box", sync: { mode: "folder", storePath: folderStore }, targets: {} }));
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
      if (new URL(request.url).pathname !== "/api/hub/join") return new Response("no", { status: 404 });
      const body = await request.json() as { inviteToken: string; machineId: string; label?: string };
      expect(body.inviteToken).toBe("invite-value"); expect(body.machineId).toBe("joined"); joinLabel = body.label;
      return Response.json({ hubUrl: "http://127.0.0.1", machineId: "joined", token: "peer-secret-token" });
    } });
    try {
      const result = await run(home, ["join", `http://127.0.0.1:${server.port}`, "--token-env", "TROUSSE_JOIN_TOKEN", "--machine", "joined", "--label=--Travel laptop"], undefined, undefined, { TROUSSE_JOIN_TOKEN: "invite-value" });
      expect(result.exitCode).toBe(0); expect(result.stdout).toContain("joined"); expect(result.stdout).not.toContain("peer-secret-token");
      expect(joinLabel).toBe("--Travel laptop");
      const legacy = await run(home, ["join", `http://127.0.0.1:${server.port}`, "--token", "invite-value", "--machine", "joined"]); expect(legacy.exitCode).toBe(2); expect(legacy.stderr).toContain("option --token is not valid");
      const stored = await Bun.file(path.join(home, ".trousse", "state", "hub-credentials.json")).text(); expect(stored).toContain("peer-secret-token");
      const machinePath = path.join(home, ".trousse", "state", "machine.json"); const joinedConfig = JSON.parse(await readFile(machinePath, "utf8")) as { machine: string; sync: { mode: string; cachePath: string; folderPath: string } };
      expect(joinedConfig.machine).toBe("joined"); expect(joinedConfig.sync.mode).toBe("hub"); expect(joinedConfig.sync.cachePath).toContain("hub-cache"); expect(joinedConfig.sync.folderPath).toBe(folderStore); expect(await readFile(machinePath, "utf8")).not.toContain("peer-secret-token");
      expect(await readFile(path.join(folderStore, "shared", "config.json"), "utf8")).toBe(folderManifest); expect(await readFile(path.join(folderStore, "machines", "old-box", "config.json"), "utf8")).toBe(folderManifest); await expect(readFile(path.join(folderStore, "machines", "joined", "config.json"), "utf8")).rejects.toThrow();
      const status = await run(home, ["sync", "status", "--json"]); expect(status.exitCode).toBe(0); expect(status.stdout).toContain("\"credentialsStored\":true"); expect(status.stdout).not.toContain("peer-secret-token");
      const folder = await run(home, ["sync", "folder", "--json"]); expect(folder.exitCode).toBe(0); expect(folder.stdout).toContain("\"mode\":\"folder\"");
      const restored = JSON.parse(await readFile(machinePath, "utf8"));
      expect(restored.machine).toBe("old-box"); expect(restored.sync).toEqual({ mode: "folder", storePath: folderStore });
      await expect(readFile(path.join(home, ".trousse", "state", "hub-credentials.json"), "utf8")).rejects.toThrow();
    } finally { server.stop(true); await rm(home, { recursive: true, force: true }); }
  }, 30_000);

  test("ui auto-initializes a fresh machine and preserves an existing machine config", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "trousse-cli-ui-"));
    const store = path.join(home, "store");
    const state = path.join(home, "state");
    const env = { HOME: home, USERPROFILE: home };
    const startUi = async (args: readonly string[]) => {
      const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const deadline = Date.now() + 15_000;
      while (!buffer.includes("\n") && Date.now() < deadline) {
        const remaining = Math.max(1, deadline - Date.now());
        const next = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value?: undefined }>((resolve) => { setTimeout(() => resolve({ done: true }), remaining); }),
        ]);
        if (next.done || next.value === undefined) break;
        buffer += decoder.decode(next.value, { stream: true });
      }
      if (!buffer.includes("http://127.0.0.1:")) {
        const stderr = await new Response(proc.stderr).text();
        proc.kill("SIGTERM");
        await proc.exited;
        throw new Error(`ui did not start\n${buffer}\n${stderr}`);
      }
      return { proc, url: buffer.split("\n")[0] ?? "" };
    };
    let proc: ReturnType<typeof Bun.spawn> | undefined;
    try {
      await mkdir(path.join(home, ".codex", "skills"), { recursive: true });
      await writeFile(path.join(home, ".codex", "config.toml"), "\n");
      const fresh = await startUi(["--store", store, "--state-dir", state, "--config-dir", home, "--machine", "box", "ui", "--port", "0"]);
      proc = fresh.proc;
      expect(fresh.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const ready = await fetch(`${fresh.url}/api/auth/me`, { signal: AbortSignal.timeout(3000) }); expect(ready.status).toBe(200);
      const created = JSON.parse(await readFile(path.join(state, "machine.json"), "utf8")) as { machine: string; targets: Record<string, { config: string }> };
      expect(created.machine).toBe("box");
      expect(created.targets.codex?.config).toBe(path.join(home, ".codex", "config.toml"));
      expect(await Bun.file(path.join(store, "trousse.json")).exists()).toBe(true);
      proc.kill("SIGTERM");
      const firstExit = await proc.exited;
      if (process.platform !== "win32") expect(firstExit).toBe(0);
      else expect([0, 143]).toContain(firstExit);
      proc = undefined;
      const remapped = path.join(home, "remapped.toml");
      const remap = await run(home, ["--state-dir", state, "--json", "remap", "codex", "--config", remapped]);
      expect(remap.exitCode).toBe(0);
      const machinePath = path.join(state, "machine.json");
      const before = await readFile(machinePath, "utf8");
      await rm(path.join(store, "trousse.json"));
      const resumed = await startUi(["--store", store, "--state-dir", state, "--config-dir", home, "--machine", "box", "ui", "--port", "0"]);
      proc = resumed.proc;
      expect(await readFile(machinePath, "utf8")).toBe(before);
      expect(JSON.parse(await Bun.file(path.join(store, "trousse.json")).text()).version).toBe(1);
      const response = await fetch(resumed.url, { signal: AbortSignal.timeout(3000) });
      expect(response.status).toBeLessThan(500);
    } finally {
      proc?.kill("SIGTERM");
      await proc?.exited;
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  test.skipIf(process.platform === "win32")("ui --open serves browser requests and adoption from an isolated machine config", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "trousse-cli-ui-open-")); const store = path.join(home, "store"); const state = path.join(home, "state");
    const bin = path.join(home, "bin"); const opener = path.join(bin, process.platform === "darwin" ? "open" : "xdg-open"); const capturedUrl = path.join(home, "opened-url.txt");
    await mkdir(bin, { recursive: true }); await mkdir(path.join(home, ".cursor", "skills", "fixture-skill"), { recursive: true });
    await writeFile(opener, "#!/bin/sh\nprintf '%s\\n' \"$1\" > \"$TROUSSE_TEST_OPEN_CAPTURE\"\n"); await chmod(opener, 0o755);
    await writeFile(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { "fixture-mcp": { command: "node", args: ["fixture-mcp"] } } }));
    await writeFile(path.join(home, ".cursor", "skills", "fixture-skill", "SKILL.md"), "---\nname: fixture-skill\ndescription: Fixture skill.\n---\n# Fixture\n");
    const proc = Bun.spawn([process.execPath, cli, "--store", store, "--state-dir", state, "--config-dir", home, "--machine", "test", "ui", "--port", "0", "--open"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, PATH: bin + path.delimiter + (process.env.PATH ?? ""), TROUSSE_TEST_OPEN_CAPTURE: capturedUrl },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    let url = "";
    try {
      const reader = proc.stdout.getReader(); const decoder = new TextDecoder(); let buffer = "";
      const deadline = Date.now() + 15_000;
      while (!buffer.includes("\n") && Date.now() < deadline) {
        const next = await Promise.race([reader.read(), new Promise<{ done: true }>(resolve => setTimeout(() => resolve({ done: true }), Math.max(1, deadline - Date.now())))]);
        if (next.done || !("value" in next) || !next.value) break;
        buffer += decoder.decode(next.value, { stream: true });
      }
      url = buffer.split("\n")[0] ?? "";
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      for (let attempt = 0; attempt < 100 && !(await Bun.file(capturedUrl).exists()); attempt += 1) await new Promise(resolve => setTimeout(resolve, 20));
      expect((await readFile(capturedUrl, "utf8")).trim()).toBe(url);

      const origin = url; const browserHeaders = (cookie = "", csrf = "") => ({
        ...(cookie ? { cookie } : {}), origin, referer: origin + "/", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors",
        ...(csrf ? { "x-csrf-token": csrf } : {}),
      });
      const authResponse = await fetch(origin + "/api/auth/me", { headers: browserHeaders() }); const auth = await authResponse.json() as { csrfToken: string };
      expect(authResponse.status).toBe(200); const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const headers = browserHeaders(cookie, auth.csrfToken);
      const [inventory, events, discovery] = await Promise.all([
        fetch(origin + "/api/inventory", { headers }),
        fetch(origin + "/api/events", { headers }),
        fetch(origin + "/api/discover", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" }),
      ]);
      if (events.body) await events.body.cancel();
      expect([inventory.status, events.status, discovery.status]).toEqual([200, 200, 200]);
      const foreignOrigin = await fetch(origin + "/api/discover", { method: "POST", headers: { ...browserHeaders(cookie, auth.csrfToken), origin: "http://attacker.test", "content-type": "application/json" }, body: "{}" });
      expect(foreignOrigin.status).toBe(403);
      const adopted = await fetch(origin + "/api/adopt", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ items: [
        { id: "fixture-skill", kind: "skill", harness: "cursor", targetId: "cursor", scope: "machine:test" },
        { id: "fixture-mcp", kind: "mcp", harness: "cursor", targetId: "cursor", scope: "machine:test" },
      ] }) });
      expect(adopted.status).toBe(200);
    } finally { proc.kill("SIGTERM"); await proc.exited; await rm(home, { recursive: true, force: true }); }
  }, 30_000);

  test("ui uses the saved machine and store unless flags override them", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "trousse-cli-ui-saved-"));
    const state = path.join(home, "state");
    const cache = path.join(state, "hub-cache");
    const folderStore = path.join(home, "folder-store");
    const explicitStore = path.join(home, "explicit-store");
    const machinePath = path.join(state, "machine.json");
    const env = { HOME: home, USERPROFILE: home };
    const startUi = async (args: readonly string[]) => {
      const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const deadline = Date.now() + 15_000;
      while (!buffer.includes("\n") && Date.now() < deadline) {
        const remaining = Math.max(1, deadline - Date.now());
        const next = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value?: undefined }>((resolve) => { setTimeout(() => resolve({ done: true }), remaining); }),
        ]);
        if (next.done || next.value === undefined) break;
        buffer += decoder.decode(next.value, { stream: true });
      }
      if (!buffer.includes("http://127.0.0.1:")) {
        const stderr = await new Response(proc.stderr).text();
        proc.kill("SIGTERM");
        await proc.exited;
        throw new Error(`ui did not start\n${buffer}\n${stderr}`);
      }
      return { proc, url: buffer.split("\n")[0] ?? "" };
    };
    const localMachine = async (url: string): Promise<string> => {
      const me = await fetch(`${url}/api/auth/me`, { signal: AbortSignal.timeout(3000) });
      const cookie = me.headers.get("set-cookie")?.split(";")[0] ?? "";
      const inventory = await fetch(`${url}/api/inventory`, { headers: { cookie }, signal: AbortSignal.timeout(3000) });
      expect(inventory.status).toBe(200);
      return String((await inventory.json() as { localMachine?: string }).localMachine);
    };
    let proc: ReturnType<typeof Bun.spawn> | undefined;
    try {
      await mkdir(state, { recursive: true });
      await writeFile(machinePath, JSON.stringify({ machine: "peer-box", sync: { mode: "hub", hubUrl: "https://hub.example", cachePath: cache, machineToken: "keep-me" }, targets: {} }));
      const hub = await startUi(["--state-dir", state, "--config-dir", home, "ui", "--port", "0"]);
      proc = hub.proc;
      expect(await Bun.file(path.join(cache, "trousse.json")).exists()).toBe(true);
      expect(await Bun.file(path.join(home, ".trousse", "store", "trousse.json")).exists()).toBe(false);
      expect(await localMachine(hub.url)).toBe("peer-box");
      proc.kill("SIGTERM");
      const hubExit = await proc.exited;
      if (process.platform !== "win32") expect(hubExit).toBe(0);
      else expect([0, 143]).toContain(hubExit);
      proc = undefined;
      await writeFile(machinePath, JSON.stringify({ machine: "laptop", sync: { mode: "folder", storePath: folderStore }, targets: {} }));
      const folder = await startUi(["--state-dir", state, "--config-dir", home, "ui", "--port", "0"]);
      proc = folder.proc;
      expect(await Bun.file(path.join(folderStore, "trousse.json")).exists()).toBe(true);
      expect(await Bun.file(path.join(home, ".trousse", "store", "trousse.json")).exists()).toBe(false);
      expect(await localMachine(folder.url)).toBe("laptop");
      proc.kill("SIGTERM");
      const folderExit = await proc.exited;
      if (process.platform !== "win32") expect(folderExit).toBe(0);
      else expect([0, 143]).toContain(folderExit);
      proc = undefined;
      await writeFile(machinePath, JSON.stringify({ machine: "peer-box", sync: { mode: "hub", hubUrl: "https://hub.example", cachePath: cache, machineToken: "keep-me" }, targets: {} }));
      const overridden = await startUi(["--state-dir", state, "--config-dir", home, "--store", explicitStore, "--machine", "box", "ui", "--port", "0"]);
      proc = overridden.proc;
      expect(await Bun.file(path.join(explicitStore, "trousse.json")).exists()).toBe(true);
      expect(await localMachine(overridden.url)).toBe("box");
      expect(JSON.parse(await readFile(machinePath, "utf8")).machine).toBe("peer-box");
    } finally {
      proc?.kill("SIGTERM");
      await proc?.exited;
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  test("ui does not rewrite an existing machine.json when a new harness appears", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "trousse-cli-ui-preserve-"));
    const store = path.join(home, "store");
    const state = path.join(home, "state");
    const machinePath = path.join(state, "machine.json");
    let proc: ReturnType<typeof Bun.spawn> | undefined;
    try {
      await mkdir(path.join(home, ".codex", "skills"), { recursive: true });
      await writeFile(path.join(home, ".codex", "config.toml"), "\n");
      const env = { PATH: "" };
      const init = await run(home, ["--store", store, "--state-dir", state, "--config-dir", home, "init"], undefined, undefined, env);
      expect(init.exitCode).toBe(0);
      await mkdir(path.join(home, ".cursor"), { recursive: true });
      await writeFile(path.join(home, ".cursor", "mcp.json"), "{}\n");
      const before = await readFile(machinePath, "utf8");
      expect(before).not.toContain("cursor");
      const child = Bun.spawn([process.execPath, cli, "--store", store, "--state-dir", state, "--config-dir", home, "ui", "--port", "0"], { env: { ...process.env, HOME: home, USERPROFILE: home, ...env }, stdout: "pipe", stderr: "pipe" });
      proc = child;
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const deadline = Date.now() + 15_000;
      while (!buffer.includes("\n") && Date.now() < deadline) {
        const next = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value?: undefined }>((resolve) => { setTimeout(() => resolve({ done: true }), Math.max(1, deadline - Date.now())); }),
        ]);
        if (next.done || next.value === undefined) break;
        buffer += decoder.decode(next.value, { stream: true });
      }
      expect(buffer).toMatch(/http:\/\/127\.0\.0\.1:\d+/);
      expect(await readFile(machinePath, "utf8")).toBe(before);
    } finally {
      proc?.kill("SIGTERM");
      await proc?.exited;
      await rm(home, { recursive: true, force: true });
    }
  }, 20_000);

  test("daemon start refuses a credential file without Hub mode before snapshot sync", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "trousse-cli-hub-cache-"));
    const folderStore = path.join(home, ".trousse", "store"); const stateDir = path.join(home, ".trousse", "state");
    const configPath = path.join(folderStore, "shared", "config.json"); const folderManifest = '{"skills":{"keep-local":{"enabled":true}}}';
    const daemonState = path.join(stateDir, "daemon.json"); const machinePath = path.join(stateDir, "machine.json"); const credentialsPath = path.join(stateDir, "hub-credentials.json");
    await mkdir(path.join(folderStore, "shared"), { recursive: true }); await mkdir(stateDir, { recursive: true });
    await writeFile(configPath, folderManifest);
    const hub = await startHubServer({ storeRoot: path.join(home, "hub-store"), dbPath: path.join(home, "hub.sqlite"), hostname: "127.0.0.1", port: 0 });
    const hubUrl = `http://127.0.0.1:${hub.server.port}`;
    const runBounded = async (args: string[]) => {
      const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, HOME: home, USERPROFILE: home }, stdout: "pipe", stderr: "pipe" });
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; proc.kill("SIGTERM"); }, 8_000);
      const exitCode = await proc.exited;
      clearTimeout(timer);
      if (timedOut) proc.kill("SIGKILL");
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { stdout, stderr, exitCode, timedOut };
    };
    const expectStoreKept = async () => {
      expect(await readFile(configPath, "utf8")).toBe(folderManifest);
      await expect(readFile(daemonState, "utf8")).rejects.toThrow();
    };
    try {
      const invite = hub.db.createInvite("peer-box");
      const joined = await fetch(`${hubUrl}/api/hub/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ inviteToken: invite.token, machineId: "peer-box" }) });
      const credentials = await joined.json() as { token: string; machineId: string };
      expect(joined.ok).toBe(true); expect(credentials.token.length).toBeGreaterThanOrEqual(16);
      await writeFile(credentialsPath, JSON.stringify({ hubUrl, machineId: credentials.machineId, token: credentials.token }));
      await expect(readFile(machinePath, "utf8")).rejects.toThrow();
      for (const args of [["daemon", "start"], ["daemon", "start", "--store", folderStore], ["daemon", "install", "--dry-run"]]) {
        const result = await runBounded(args);
        expect(result.timedOut).toBe(false); expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain("Local Hub settings are incomplete"); expect(result.stderr).toContain("Join the Hub again");
        expect(result.stderr).not.toContain(credentials.token);
        await expectStoreKept();
      }
      expect(hub.db.peer("peer-box")?.online).toBe(0);
      const unit = process.platform === "darwin" ? path.join(home, "Library/LaunchAgents/dev.trousse.daemon.plist") : process.platform === "win32" ? path.join(home, "AppData/Roaming/Trousse/TrousseDaemon.xml") : path.join(home, ".config/systemd/user/trousse-daemon.service");
      await expect(readFile(unit, "utf8")).rejects.toThrow();
      await writeFile(machinePath, JSON.stringify({ machine: "peer-box", sync: { mode: "folder", storePath: folderStore }, targets: {} }));
      const folderMode = await runBounded(["daemon", "start"]);
      expect(folderMode.timedOut).toBe(false); expect(folderMode.exitCode).toBe(2); expect(folderMode.stderr).toContain("Local Hub settings are incomplete");
      await expectStoreKept();
      await writeFile(machinePath, JSON.stringify({ machine: "peer-box", sync: { mode: "hub", hubUrl, cachePath: folderStore, folderPath: folderStore }, targets: {} }));
      const overlapping = await runBounded(["daemon", "start"]);
      expect(overlapping.timedOut).toBe(false); expect(overlapping.exitCode).toBe(2); expect(overlapping.stderr).toContain("separate from the Folder store");
      await expectStoreKept();
      await writeFile(machinePath, JSON.stringify({ machine: "peer-box", sync: { mode: "hub", hubUrl, cachePath: stateDir, folderPath: folderStore }, targets: {} }));
      const overlappingState = await runBounded(["daemon", "start"]);
      expect(overlappingState.exitCode).toBe(2);
      expect(overlappingState.stderr).toContain("local state");
      await expectStoreKept();
      const cache = path.join(stateDir, "hub-cache");
      await writeFile(machinePath, JSON.stringify({ machine: "peer-box", sync: { mode: "hub", hubUrl, cachePath: cache, folderPath: folderStore }, targets: {} }));
      await rm(credentialsPath);
      for (const args of [["daemon", "start"], ["daemon", "install", "--dry-run"]]) {
        const missingCredentials = await runBounded(args);
        expect(missingCredentials.timedOut).toBe(false);
        expect(missingCredentials.exitCode).toBe(2);
        expect(missingCredentials.stderr).toContain("Hub mode has no valid saved peer credentials");
      }
      await expectStoreKept();
      await writeFile(credentialsPath, JSON.stringify({ hubUrl, machineId: "peer-box", token: credentials.token }));
      const mismatchedStore = await runBounded(["daemon", "start", "--store", folderStore]);
      expect(mismatchedStore.timedOut).toBe(false); expect(mismatchedStore.exitCode).toBe(2); expect(mismatchedStore.stderr).toContain("without --store or --machine");
      await expectStoreKept();
    } finally { hub.close(); await rm(home, { recursive: true, force: true }); }
  }, 40_000);
});
