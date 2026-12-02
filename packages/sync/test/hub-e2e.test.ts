import { mkdtemp, readFile, rm } from "node:fs/promises";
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
    const hub = await startHubServer({ storeRoot: path.join(root, "store"), dbPath: path.join(root, "hub.sqlite"), hostname: "127.0.0.1", port: 0, ownerPassphrase: "correct horse battery staple", rpcTimeoutMs: 2_000 });
    const hubUrl = "http://127.0.0.1:" + hub.server.port;
    const clients: HubPeerClient[] = [];
    try {
      const login = await fetch(new URL("/api/auth/login", hubUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passphrase: "correct horse battery staple" }) });
      expect(login.ok).toBe(true);
      const csrfToken = (await login.json() as { csrfToken: string }).csrfToken;
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const createInvite = async (machineId: string) => {
        const response = await fetch(new URL("/api/hub/invites", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, "content-type": "application/json" }, body: JSON.stringify({ machineId }) });
        expect(response.ok).toBe(true);
        return (await response.json() as { token: string }).token;
      };
      const inviteA = await createInvite("peer-a");
      const inviteB = await createInvite("peer-b");
      const credA = await joinHub({ hubUrl, inviteToken: inviteA, machineId: "peer-a" });
      await expect(joinHub({ hubUrl, inviteToken: inviteA, machineId: "peer-x" })).rejects.toThrow("hub join failed");
      const credB = await joinHub({ hubUrl, inviteToken: inviteB, machineId: "peer-b" });
      let updateSeen = false;
      const makeClient = (credentials: typeof credA, cacheName: string) => new HubPeerClient({
        ...credentials, cachePath: path.join(root, cacheName), heartbeatMs: 100,
        onStoreUpdated: () => { updateSeen = true; },
        onRpc: { plan: async (input) => ({ planned: input }), apply: async () => ({ applied: true }), rollback: async () => ({ rolledBack: true }), doctor: async () => ({ healthy: true }) },
      });
      const a = makeClient(credA, "cache-a"); const b = makeClient(credB, "cache-b"); clients.push(a, b);
      a.start(); b.start();
      await waitFor(() => hub.db.peer("peer-a")?.online === 1 && hub.db.peer("peer-b")?.online === 1);

      const revision = (await a.pullSnapshot()).revision;
      const changed = await a.pushManifest("shared", { skills: { shared: { enabled: true } } }, revision);
      expect(changed).toBeTruthy();
      await waitFor(() => updateSeen);
      await waitFor(async () => (await readFile(path.join(root, "cache-b/shared/config.json"), "utf8")).includes("shared"));

      const vaultEnvelope = JSON.stringify({ version: 1, ciphertext: "opaque-ciphertext" });
      await a.pushVault(vaultEnvelope);
      expect(JSON.parse((await b.pullVault())!).ciphertext).toBe("opaque-ciphertext");

      for (const method of ["plan", "apply", "rollback"] as const) {
        const response = await fetch(new URL("/api/hub/peers/peer-a/rpc", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, "content-type": "application/json" }, body: JSON.stringify({ method, input: { id: "shared" } }) });
        expect(response.ok).toBe(true);
        expect(await response.json()).toHaveProperty("ok", true);
      }

      let active = 0; let maxActive = 0;
      await Promise.all([
        a.withOAuthRefreshLease("github", async () => { active += 1; maxActive = Math.max(maxActive, active); await new Promise((resolve) => setTimeout(resolve, 60)); active -= 1; }),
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
});
