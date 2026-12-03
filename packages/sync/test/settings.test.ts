import { describe, expect, test } from "bun:test";
import { promises as nodeFs } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalJsonString, decodeMachineLocalConfig } from "@trousse/core";
import { configureFolderSync, configureHubSync, getSyncOverview } from "../src/settings";
import { validateHubUrl } from "../src/hub/url";
import { startHubServer } from "../src/hub/server";

describe("sync settings", () => {
  test("validates Hub origins before sending invite credentials", () => {
    expect(validateHubUrl("https://hub.example.com")).toBe("https://hub.example.com");
    expect(validateHubUrl("http://localhost:3141")).toBe("http://localhost:3141");
    expect(() => validateHubUrl("http://hub.example.com")).toThrow("HTTPS");
    expect(validateHubUrl("http://hub.example.com", true)).toBe("http://hub.example.com");
    expect(() => validateHubUrl("https://user:pass@hub.example.com")).toThrow("origin");
    expect(() => validateHubUrl("https://hub.example.com/path")).toThrow("origin");
    expect(() => validateHubUrl("https://hub.example.com/?token=secret")).toThrow("origin");
  });

  test("joins into a separate cache and switches back without deleting either store", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-sync-settings-"));
    const stateDir = path.join(root, "state"); const storePath = path.join(root, "folder-store");
    const machineFile = path.join(stateDir, "machine.json"); const hubCredential = "peer-secret-token-value";
    await mkdir(stateDir, { recursive: true }); await mkdir(path.join(storePath, "shared"), { recursive: true });
    const folderManifest = '{"skills":{"original":{"enabled":true}}}';
    await writeFile(path.join(storePath, "shared", "config.json"), folderManifest);
    await writeFile(machineFile, canonicalJsonString({ machine: "test-box", sync: { mode: "folder", storePath }, targets: {} }));
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
      expect(new URL(request.url).pathname).toBe("/api/hub/join");
      expect((await request.json() as { inviteToken: string }).inviteToken).toBe("one-use-invite");
      return Response.json({ machineId: "test-box", token: hubCredential });
    } });
    try {
      const joined = await configureHubSync({ stateDir, machineId: "test-box", hubUrl: `http://127.0.0.1:${server.port}`, inviteToken: "one-use-invite" });
      expect(joined.cachePath).not.toBe(storePath);
      expect(joined.folderPath).toBe(storePath);
      expect(await readFile(path.join(storePath, "shared", "config.json"), "utf8")).toBe(folderManifest);
      const joinedConfig = decodeMachineLocalConfig(JSON.parse(await readFile(machineFile, "utf8")) as unknown);
      expect(joinedConfig.sync.mode).toBe("hub");
      if (joinedConfig.sync.mode !== "hub") throw new Error("expected Hub mode");
      expect(joinedConfig.sync.cachePath).toBe(joined.cachePath);
      expect(joinedConfig.sync.folderPath).toBe(storePath);
      expect(await readFile(machineFile, "utf8")).not.toContain(hubCredential);
      expect(await readFile(path.join(stateDir, "hub-credentials.json"), "utf8")).toContain(hubCredential);
      if (process.platform !== "win32") expect((await stat(path.join(stateDir, "hub-credentials.json"))).mode & 0o777).toBe(0o600);
      await mkdir(joined.cachePath, { recursive: true }); await writeFile(path.join(joined.cachePath, "remote-data"), "kept");
      const overview = await getSyncOverview(stateDir, { machineId: "test-box", storePath });
      expect(overview.credentialsStored).toBe(true); expect(overview.allowInsecureRemote).toBe(false); expect(JSON.stringify(overview)).not.toContain(hubCredential); expect(overview).not.toHaveProperty("token");

      const folder = await configureFolderSync({ stateDir, machineId: "test-box" });
      expect(folder.storePath).toBe(storePath);
      expect(folder.staleCredentials).toBe(false);
      expect(await readFile(path.join(joined.cachePath, "remote-data"), "utf8")).toBe("kept");
      await expect(readFile(path.join(stateDir, "hub-credentials.json"), "utf8")).rejects.toThrow();
      const folderConfig = decodeMachineLocalConfig(JSON.parse(await readFile(machineFile, "utf8")) as unknown);
      expect(folderConfig.sync).toEqual({ mode: "folder", storePath });
    } finally { server.stop(true); await rm(root, { recursive: true, force: true }); }
  });

  test("redeems an invite bound to a non-default machine ID without changing Folder scopes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-sync-bound-invite-"));
    const stateDir = path.join(root, "state"); const folderPath = path.join(root, "folder-store"); const machineFile = path.join(stateDir, "machine.json");
    const folderManifest = '{"skills":{"original":{"enabled":true}}}';
    await mkdir(path.join(folderPath, "machines", "default"), { recursive: true }); await writeFile(path.join(folderPath, "machines", "default", "config.json"), folderManifest);
    await mkdir(path.join(folderPath, "shared"), { recursive: true }); await writeFile(path.join(folderPath, "shared", "config.json"), folderManifest);
    await mkdir(stateDir, { recursive: true }); await writeFile(machineFile, canonicalJsonString({ machine: "default", sync: { mode: "folder", storePath: folderPath }, targets: {} }));
    const hub = await startHubServer({ storeRoot: path.join(root, "hub-store"), dbPath: path.join(root, "hub.sqlite"), hostname: "127.0.0.1", port: 0 });
    try {
      const invite = hub.db.createInvite("bound-laptop");
      const joined = await configureHubSync({ stateDir, machineId: "bound-laptop", machineIdExplicit: true, hubUrl: `http://127.0.0.1:${hub.server.port}`, inviteToken: invite.token, label: "Office laptop", defaultStorePath: folderPath });
      expect(joined.machineId).toBe("bound-laptop");
      expect(hub.db.peer("bound-laptop")?.label).toBe("Office laptop");
      expect(await readFile(path.join(folderPath, "shared", "config.json"), "utf8")).toBe(folderManifest);
      expect(await readFile(path.join(folderPath, "machines", "default", "config.json"), "utf8")).toBe(folderManifest);
      await expect(readFile(path.join(folderPath, "machines", "bound-laptop", "config.json"), "utf8")).rejects.toThrow();
      const config = decodeMachineLocalConfig(JSON.parse(await readFile(machineFile, "utf8")) as unknown);
      expect(config.machine).toBe("bound-laptop"); expect(config.sync.mode).toBe("hub");
      if (config.sync.mode !== "hub") throw new Error("expected Hub mode");
      await writeFile(path.join(joined.cachePath, "retained"), "existing cache");
      const replacement = await configureHubSync({ stateDir, machineId: "bound-laptop", hubUrl: joined.hubUrl, inviteToken: hub.db.createInvite("bound-laptop").token });
      expect(replacement.cachePath).toBe(joined.cachePath);
      expect(await readFile(path.join(replacement.cachePath, "retained"), "utf8")).toBe("existing cache");
      expect(hub.db.peer("bound-laptop")?.label).toBe("Office laptop");
      const repaired = decodeMachineLocalConfig(JSON.parse(await readFile(machineFile, "utf8")) as unknown);
      expect(repaired.sync.mode === "hub" && repaired.sync.pairingId).not.toBe(config.sync.pairingId);
      await configureFolderSync({ stateDir, machineId: "bound-laptop" });
      expect(decodeMachineLocalConfig(JSON.parse(await readFile(machineFile, "utf8")) as unknown).machine).toBe("default");
    } finally { hub.close(); await rm(root, { recursive: true, force: true }); }
  });

  test("rejects a non-empty explicit cache before consuming an invite", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-sync-cache-check-"));
    const stateDir = path.join(root, "state"); const folderPath = path.join(root, "folder-store"); const cachePath = path.join(root, "occupied"); let requests = 0;
    await mkdir(stateDir, { recursive: true }); await mkdir(folderPath, { recursive: true }); await mkdir(cachePath, { recursive: true }); await writeFile(path.join(cachePath, "keep"), "data");
    await writeFile(path.join(stateDir, "machine.json"), canonicalJsonString({ machine: "test-box", sync: { mode: "folder", storePath: folderPath }, targets: {} }));
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { requests += 1; return Response.json({ machineId: "test-box", token: "peer-secret-token-value" }); } });
    try {
      await expect(configureHubSync({ stateDir, machineId: "test-box", hubUrl: `http://127.0.0.1:${server.port}`, inviteToken: "invite-token", cachePath: path.join(folderPath, "nested-cache") })).rejects.toThrow("separate from the Folder store");
      await expect(configureHubSync({ stateDir, machineId: "test-box", hubUrl: `http://127.0.0.1:${server.port}`, inviteToken: "invite-token", cachePath })).rejects.toThrow("must be empty");
      expect(requests).toBe(0);
      expect(await readFile(path.join(cachePath, "keep"), "utf8")).toBe("data");
    } finally { server.stop(true); await rm(root, { recursive: true, force: true }); }
  });

  test("rolls back a failed credential write without leaving credentials or a Folder-store Hub cache", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-sync-credential-rollback-"));
    const stateDir = path.join(root, "state"); const folderPath = path.join(root, "folder-store"); const machineFile = path.join(stateDir, "machine.json"); const credentialsFile = path.join(stateDir, "hub-credentials.json");
    const folderManifest = '{"skills":{"original":{"enabled":true}}}';
    await mkdir(path.join(folderPath, "shared"), { recursive: true }); await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(folderPath, "shared", "config.json"), folderManifest);
    const originalMachine = canonicalJsonString({ machine: "test-box", sync: { mode: "folder", storePath: folderPath }, targets: {} });
    await writeFile(machineFile, originalMachine);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
      const body = await request.json() as { machineId?: string };
      return Response.json({ machineId: body.machineId, token: "peer-secret-token-value" });
    } });
    const originalRename = nodeFs.rename;
    const assertSafe = async () => {
      let machineRaw: string | undefined;
      try { machineRaw = await readFile(machineFile, "utf8"); } catch { machineRaw = undefined; }
      let credentialsRaw: string | undefined;
      try { credentialsRaw = await readFile(credentialsFile, "utf8"); } catch { credentialsRaw = undefined; }
      if (credentialsRaw !== undefined) {
        const sync = JSON.parse(machineRaw ?? "{}").sync as { mode?: string; cachePath?: string };
        expect(sync.mode).toBe("hub");
        expect(path.resolve(sync.cachePath ?? "")).not.toBe(path.resolve(folderPath));
      }
      if (machineRaw !== undefined) {
        const sync = JSON.parse(machineRaw).sync as { mode?: string; cachePath?: string };
        if (sync.mode === "hub") expect(path.resolve(sync.cachePath ?? "")).not.toBe(path.resolve(folderPath));
      }
      expect(await readFile(path.join(folderPath, "shared", "config.json"), "utf8")).toBe(folderManifest);
    };
    try {
      nodeFs.rename = (async (source, destination) => {
        if (path.basename(String(destination)) === "hub-credentials.json") throw Object.assign(new Error("simulated credentials write failure"), { code: "EIO" });
        return originalRename.call(nodeFs, source, destination);
      }) as typeof nodeFs.rename;
      await expect(configureHubSync({ stateDir, machineId: "test-box", hubUrl: `http://127.0.0.1:${server.port}`, inviteToken: "invite-one" })).rejects.toThrow("could not be saved");
      expect(await readFile(machineFile, "utf8")).toBe(originalMachine);
      await expect(readFile(credentialsFile, "utf8")).rejects.toThrow();
      await assertSafe();
      await rm(machineFile);
      await expect(configureHubSync({ stateDir, machineId: "test-box", hubUrl: `http://127.0.0.1:${server.port}`, inviteToken: "invite-two", defaultStorePath: folderPath })).rejects.toThrow("could not be saved");
      await expect(readFile(machineFile, "utf8")).rejects.toThrow();
      await expect(readFile(credentialsFile, "utf8")).rejects.toThrow();
      await assertSafe();
    } finally {
      nodeFs.rename = originalRename;
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejoin overview returns the saved allowInsecureRemote flag and keeps it without a new choice", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-sync-rejoin-flag-"));
    const stateDir = path.join(root, "state"); const folderPath = path.join(root, "folder-store"); const machineFile = path.join(stateDir, "machine.json");
    await mkdir(stateDir, { recursive: true }); await mkdir(folderPath, { recursive: true });
    await writeFile(machineFile, canonicalJsonString({ machine: "test-box", sync: { mode: "folder", storePath: folderPath }, targets: {} }));
    const tokens = ["peer-secret-token-first", "peer-secret-token-rejoin"];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
      const body = await request.json() as { machineId?: string };
      return Response.json({ machineId: body.machineId, token: tokens.shift() });
    } });
    try {
      await configureHubSync({ stateDir, machineId: "test-box", hubUrl: `http://127.0.0.1:${server.port}`, inviteToken: "invite-one", allowInsecureRemote: true });
      const overview = await getSyncOverview(stateDir, { machineId: "test-box", storePath: folderPath });
      expect(overview.mode).toBe("hub"); expect(overview.allowInsecureRemote).toBe(true);
      expect(JSON.stringify(overview)).not.toContain("peer-secret-token-first"); expect(overview).not.toHaveProperty("token");
      await configureHubSync({ stateDir, machineId: "test-box", hubUrl: overview.hubUrl ?? "", inviteToken: "invite-two", allowInsecureRemote: overview.allowInsecureRemote });
      const saved = decodeMachineLocalConfig(JSON.parse(await readFile(machineFile, "utf8")) as unknown);
      expect(saved.sync.mode).toBe("hub");
      if (saved.sync.mode !== "hub") throw new Error("expected Hub mode");
      expect(saved.sync.allowInsecureRemote).toBe(true);
      const rejoined = await getSyncOverview(stateDir, { machineId: "test-box", storePath: folderPath });
      expect(rejoined.allowInsecureRemote).toBe(true); expect(JSON.stringify(rejoined)).not.toContain("peer-secret-token");
    } finally { server.stop(true); await rm(root, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform === "win32")("rejects Folder paths that overlap local state, including canonical aliases", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-sync-overlap-"));
    const stateDir = path.join(root, ".trousse", "state"); const alias = path.join(root, "state-alias");
    await mkdir(stateDir, { recursive: true }); await symlink(path.join(root, ".trousse"), alias, "dir");
    try {
      await expect(configureFolderSync({ stateDir, machineId: "test-box", storePath: path.join(root, ".trousse") })).rejects.toThrow("separate from the local state directory");
      await expect(configureFolderSync({ stateDir, machineId: "test-box", storePath: path.join(alias, "state", "sync-store") })).rejects.toThrow("separate from the local state directory");
      await expect(readFile(path.join(stateDir, "machine.json"), "utf8")).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
