import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { startHubServer } from "../src/hub/server";
import { HubPeerClient, joinHub } from "../src/hub/peer-client";

const waitFor = async (condition: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if (await condition()) return; } catch { /* the condition may become true after the next retry */ }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition timed out");
};

describe("Hub peer protocol", () => {
  test("pairs peers, syncs metadata and vault, performs explicit RPC, and leases refreshes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-e2e-"));
    const hub = await startHubServer({ storeRoot: path.join(root, "store"), dbPath: path.join(root, "hub.sqlite"), hostname: "127.0.0.1", port: 0, ownerPassphrase: "correct horse battery staple", trustLocalhost: true, publicUrl: "https://advertised.example", rpcTimeoutMs: 2_000 });
    const hubUrl = "http://127.0.0.1:" + hub.server.port;
    const clients: HubPeerClient[] = [];
    try {
      const login = await fetch(new URL("/api/auth/login", hubUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passphrase: "correct horse battery staple" }) });
      expect(login.ok).toBe(true);
      const csrfToken = (await login.json() as { csrfToken: string }).csrfToken;
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const forwardedHttpsLogin = await fetch(new URL("/api/auth/login", hubUrl), { method: "POST", headers: { "content-type": "application/json", "x-forwarded-proto": "https" }, body: JSON.stringify({ passphrase: "correct horse battery staple" }) });
      expect(forwardedHttpsLogin.headers.get("set-cookie")).toContain("; Secure");
      const createInvite = async (machineId: string) => {
        const response = await fetch(new URL("/api/hub/invites", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, "content-type": "application/json" }, body: JSON.stringify({ machineId }) });
        expect(response.ok).toBe(true);
        return (await response.json() as { token: string }).token;
      };
      expect((await fetch(new URL("/api/hub/invites", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, origin: "https://attacker.example", "content-type": "application/json" }, body: JSON.stringify({ machineId: "blocked" }) })).status).toBe(401);
      expect((await fetch(new URL("/api/hub/invites", hubUrl), { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ machineId: "blocked" }) })).status).toBe(401);
      const inviteA = await createInvite("peer-a");
      const inviteB = await createInvite("peer-b");
      const credA = await joinHub({ hubUrl, inviteToken: inviteA, machineId: "peer-a" });
      expect(credA.hubUrl).toBe(hubUrl);
      await expect(joinHub({ hubUrl, inviteToken: inviteA, machineId: "peer-x" })).rejects.toThrow("hub join failed");
      const credB = await joinHub({ hubUrl, inviteToken: inviteB, machineId: "peer-b" });
      let updateSeen = false;
      const makeClient = (credentials: typeof credA, cacheName: string) => new HubPeerClient({
        ...credentials, cachePath: path.join(root, cacheName), heartbeatMs: 100,
        onStoreUpdated: () => { updateSeen = true; },
        onRpc: { plan: async (input) => ({ planned: input }), apply: async () => ({ applied: true }), rollback: async () => ({ rolledBack: true }), doctor: async () => ({ healthy: true }) },
      });
      const a = makeClient(credA, "cache-a"); const b = makeClient(credB, "cache-b"); clients.push(a, b);
      await mkdir(path.join(root, "store/shared"), { recursive: true });
      await writeFile(path.join(root, "store/shared/from-hub.txt"), "present", { flag: "w" });
      await mkdir(path.join(root, "cache-a/shared"), { recursive: true });
      await writeFile(path.join(root, "cache-a/shared/stale.txt"), "stale", { flag: "w", mode: 0o600 });
      a.start(); b.start();
      await waitFor(() => hub.db.peer("peer-a")?.online === 1 && hub.db.peer("peer-b")?.online === 1);
      await waitFor(async () => Bun.file(path.join(root, "cache-a/shared/from-hub.txt")).exists());
      expect(await Bun.file(path.join(root, "cache-a/shared/stale.txt")).exists()).toBe(false);
      await rm(path.join(root, "store/shared/from-hub.txt"));
      await a.pullSnapshot();
      expect(await Bun.file(path.join(root, "cache-a/shared/from-hub.txt")).exists()).toBe(false);

      const revision = (await a.pullSnapshot()).revision;
      const changed = await a.pushManifest("shared", { skills: { shared: { enabled: true } } }, revision);
      expect(changed).toBeTruthy();
      const competingRevision = await a.pullSnapshot();
      const competingWrites = await Promise.allSettled([
        a.pushManifest("shared", { skills: { first: { enabled: true } } }, competingRevision.revision),
        b.pushManifest("shared", { skills: { second: { enabled: true } } }, competingRevision.revision),
      ]);
      expect(competingWrites.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(competingWrites.filter((result) => result.status === "rejected")).toHaveLength(1);
      await waitFor(() => updateSeen);
      await waitFor(async () => (await readFile(path.join(root, "cache-b/shared/config.json"), "utf8")).includes("shared"));

      const vaultEnvelope = JSON.stringify({ version: 1, ciphertext: "opaque-ciphertext" });
      const emptyVault = await (await fetch(new URL("/api/sync/vault?machine=peer-a", hubUrl), { headers: { authorization: `Bearer ${credA.token}` } })).json() as { vaultRevision: string };
      expect(emptyVault.vaultRevision).toBe("empty");
      const vaultRev = await a.pushVault(vaultEnvelope, emptyVault.vaultRevision);
      expect(vaultRev).not.toBe("empty");
      await expect(a.pushVault(vaultEnvelope, "empty")).rejects.toThrow("hub vault push failed (409)");
      expect(JSON.parse((await b.pullVault())!).ciphertext).toBe("opaque-ciphertext");
      await rm(path.join(root, "store/vault/vault.enc.json"));
      await a.pullSnapshot();
      expect(await Bun.file(path.join(root, "cache-a/vault/vault.enc.json")).exists()).toBe(false);

      for (const method of ["plan", "apply", "rollback"] as const) {
        const response = await fetch(new URL("/api/hub/peers/peer-a/rpc", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, "content-type": "application/json" }, body: JSON.stringify({ method, input: { id: "shared" } }) });
        expect(response.ok).toBe(true);
        expect(await response.json()).toHaveProperty("ok", true);
      }

      let active = 0; let maxActive = 0;
      await Promise.all([
        a.withOAuthRefreshLease("github", async ({ leaseToken }) => { active += 1; maxActive = Math.max(maxActive, active); await expect(a.pushVault(vaultEnvelope, undefined, { mcpId: "github", leaseToken: "wrong-token" })).rejects.toThrow("hub vault push failed (409)"); await a.pushVault(vaultEnvelope, undefined, { mcpId: "github", leaseToken }); await new Promise((resolve) => setTimeout(resolve, 60)); active -= 1; }),
        b.withOAuthRefreshLease("github", async () => { active += 1; maxActive = Math.max(maxActive, active); await new Promise((resolve) => setTimeout(resolve, 30)); active -= 1; }),
      ]);
      expect(maxActive).toBe(1);

      b.stop(); await waitFor(() => hub.db.peer("peer-b")?.online === 0);
      const beforeOfflinePush = await a.pullSnapshot();
      await a.pushManifest("shared", { skills: { catchup: { enabled: true } } }, beforeOfflinePush.revision);
      b.start(); await waitFor(() => hub.db.peer("peer-b")?.online === 1);
      await waitFor(async () => (await readFile(path.join(root, "cache-b/shared/config.json"), "utf8")).includes("catchup"));

      const revoke = await fetch(new URL("/api/hub/peers/peer-a/revoke", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken } });
      expect(revoke.ok).toBe(true);
      await waitFor(() => hub.db.peer("peer-a")?.online === 0);
      expect((await fetch(new URL("/api/sync/vault?machine=peer-a", hubUrl), { headers: { authorization: "Bearer " + credA.token } })).status).toBe(401);
    } finally {
      for (const client of clients) client.stop();
      hub.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  test("rejects localhost trust on a non-loopback listener", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-bind-"));
    try {
      await expect(startHubServer({ storeRoot: path.join(root, "store"), dbPath: path.join(root, "hub.sqlite"), hostname: "0.0.0.0", trustLocalhost: true })).rejects.toThrow("trustLocalhost requires a loopback-bound listener");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
