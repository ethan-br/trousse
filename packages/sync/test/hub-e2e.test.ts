import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { startHubServer } from "../src/hub/server";
import { HubPeerClient, joinHub } from "../src/hub/peer-client";
import { computeStoreRevision } from "@trousse/core";

const waitFor = async (condition: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if (await condition()) return; } catch { /* the condition may become true after the next retry */ }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition timed out");
};

describe("Hub peer protocol", () => {
  test("validates direct RPC results and never runs a queued RPC after snapshot installation fails", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-rpc-validation-")); const hub = await startHubServer({ storeRoot: path.join(root, "store"), dbPath: path.join(root, "hub.sqlite"), hostname: "127.0.0.1", port: 0, ownerPassphrase: "rpc-test-pass" });
    const paired = hub.db.consumeInvite(hub.db.createInvite().token, "peer-validate")!; let malformed = false; let invoked = 0;
    const hubUrl = `http://127.0.0.1:${hub.server.port}`; const login = await fetch(`${hubUrl}/api/auth/login`, { method: "POST", headers: { origin: hubUrl, "content-type": "application/json" }, body: JSON.stringify({ passphrase: "rpc-test-pass" }) });
    const auth = await login.json() as { csrfToken: string }; const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const client = new HubPeerClient({ hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "peer-validate" as never, token: paired.bearerToken, cachePath: path.join(root, "cache"), onRpc: {
      plan: async () => { invoked++; return malformed ? { ok: true } : { planDigest: "a".repeat(64), actions: [] }; },
      apply: async () => { invoked++; return malformed ? { ok: true } : { applicationId: "application", plan: { planDigest: "a".repeat(64), actions: [] } }; },
      rollback: async () => { invoked++; return malformed ? { ok: true } : { rolledBack: true }; },
      doctor: async () => { invoked++; return malformed ? { ok: true } : { ok: true, findings: [] }; },
    } });
    try {
      client.start(); await waitFor(() => hub.db.peer("peer-validate")?.online === 1);
      const doctor = await hub.invokePeerRpc("peer-validate", "doctor"); expect(doctor).toEqual({ ok: true, result: { ok: true, findings: [] } });
      const doctorHttp = await fetch(`${hubUrl}/api/hub/peers/peer-validate/rpc`, { method: "POST", headers: { cookie, origin: hubUrl, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ method: "doctor" }) }); expect(doctorHttp.status).toBe(200);
      malformed = true;
      for (const method of ["plan", "apply", "rollback", "doctor"] as const) {
        expect(await hub.invokePeerRpc("peer-validate", method)).toEqual({ ok: false, error: "invalid_peer_response" });
        const response = await fetch(`${hubUrl}/api/hub/peers/peer-validate/rpc`, { method: "POST", headers: { cookie, origin: hubUrl, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ method }) }); expect(response.status).toBe(502);
      }
      malformed = false;
      await client.stop();

      const pairedFail = hub.db.consumeInvite(hub.db.createInvite().token, "peer-install-fail")!; let handlerCalls = 0; let interceptSnapshot = false; let releaseSnapshot!: () => void; let snapshotHeld!: () => void;
      const held = new Promise<void>(resolve => { snapshotHeld = resolve; }); const gate = new Promise<void>(resolve => { releaseSnapshot = resolve; }); const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if (url.pathname === "/api/sync/snapshot" && interceptSnapshot) { snapshotHeld(); await gate; return new Response("snapshot failure", { status: 500 }); }
        return originalFetch(input, init);
      }) as typeof fetch;
      const failingClient = new HubPeerClient({ hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "peer-install-fail" as never, token: pairedFail.bearerToken, cachePath: path.join(root, "cache-fail"), onRpc: { plan: async () => { handlerCalls++; return { planDigest: "a".repeat(64), actions: [] }; } } });
      try {
        failingClient.start(); await waitFor(() => hub.db.peer("peer-install-fail")?.online === 1);
        await hub.invokePeerRpc("peer-install-fail", "plan"); expect(handlerCalls).toBe(1); handlerCalls = 0;
        interceptSnapshot = true; await hub.broadcastStoreUpdated(); await held;
        const pendingRpc = hub.invokePeerRpc("peer-install-fail", "plan"); await new Promise(resolve => setTimeout(resolve, 40)); releaseSnapshot();
        const failedRpc = await pendingRpc; expect(failedRpc).toEqual({ ok: false, error: "peer not ready" });
        expect(handlerCalls).toBe(0);
        expect(handlerCalls).toBe(0);
      } finally { globalThis.fetch = originalFetch; await failingClient.stop(); }
    } finally { await client.stop(); hub.close(); await rm(root, { recursive: true, force: true }); }
  }, 15_000);
  test("rejects pending peer RPCs when the Hub closes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-close-rpc-")); const hub = await startHubServer({ storeRoot: path.join(root, "store"), dbPath: path.join(root, "hub.sqlite"), hostname: "127.0.0.1", port: 0 });
    const paired = hub.db.consumeInvite(hub.db.createInvite().token, "peer-close")!; let started!: () => void; const began = new Promise<void>(resolve => { started = resolve; }); let finish!: () => void; let client: HubPeerClient | undefined;
    try {
      client = new HubPeerClient({ hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "peer-close" as never, token: paired.bearerToken, cachePath: path.join(root, "cache"), onRpc: { plan: async () => { started(); return await new Promise(resolve => { finish = () => resolve({}); }); } } }); client.start();
      await waitFor(() => hub.db.peer("peer-close")?.online === 1); const pending = hub.invokePeerRpc("peer-close", "plan"); await began; hub.close(); await expect(pending).rejects.toThrow("server closed"); finish();
    } finally { await client?.stop(); hub.close(); await rm(root, { recursive: true, force: true }); }
  }, 10_000);

  test("serializes a cache RPC against a store update snapshot", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-cache-queue-")); const storeRoot = path.join(root, "store"); await mkdir(path.join(storeRoot, "shared"), { recursive: true });
    const manifestFile = path.join(storeRoot, "shared", "config.json"); await writeFile(manifestFile, JSON.stringify({ skills: { old: { enabled: true } } }));
    const hub = await startHubServer({ storeRoot, dbPath: path.join(root, "hub.sqlite"), hostname: "127.0.0.1", port: 0 }); const paired = hub.db.consumeInvite(hub.db.createInvite().token, "peer-queue")!;
    let started!: () => void; const began = new Promise<void>(resolve => { started = resolve; }); let finish!: () => void; let observedDuring: string | undefined;
    const cachePath = path.join(root, "cache"); const client = new HubPeerClient({ hubUrl: "http://127.0.0.1:" + hub.server.port, machineId: "peer-queue" as never, token: paired.bearerToken, cachePath, onRpc: { plan: async () => { const before = await readFile(path.join(cachePath, "shared", "config.json"), "utf8"); started(); await new Promise<void>(resolve => { finish = resolve; }); observedDuring = await readFile(path.join(cachePath, "shared", "config.json"), "utf8"); return { planDigest: "a".repeat(64), actions: [], before }; } } });
    try {
      client.start(); await waitFor(() => hub.db.peer("peer-queue")?.online === 1); const rpc = hub.invokePeerRpc("peer-queue", "plan"); await began;
      await writeFile(manifestFile, JSON.stringify({ skills: { newer: { enabled: true } } })); await hub.broadcastStoreUpdated(); await new Promise(resolve => setTimeout(resolve, 30));
      expect(await readFile(path.join(cachePath, "shared", "config.json"), "utf8")).toContain("old"); finish(); await rpc;
      await waitFor(async () => (await readFile(path.join(cachePath, "shared", "config.json"), "utf8")).includes("newer")); expect(observedDuring).toContain("old");
    } finally { finish?.(); await client.stop(); hub.close(); await rm(root, { recursive: true, force: true }); }
  }, 10_000);

  test("pairs peers, syncs metadata and vault, performs explicit RPC, and leases refreshes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-e2e-"));
    const hub = await startHubServer({ storeRoot: path.join(root, "store"), dbPath: path.join(root, "hub.sqlite"), hostname: "127.0.0.1", port: 0, ownerPassphrase: "correct horse battery staple", trustLocalhost: true, publicUrl: "https://advertised.example", rpcTimeoutMs: 2_000 });
    const hubUrl = "http://127.0.0.1:" + hub.server.port;
    const clients: HubPeerClient[] = [];
    try {
      const login = await fetch(new URL("/api/auth/login", hubUrl), { method: "POST", headers: { "content-type": "application/json", origin: hubUrl }, body: JSON.stringify({ passphrase: "correct horse battery staple" }) });
      expect(login.ok).toBe(true);
      const csrfToken = (await login.json() as { csrfToken: string }).csrfToken;
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const forwardedHttpsLogin = await fetch(new URL("/api/auth/login", hubUrl), { method: "POST", headers: { "content-type": "application/json", origin: hubUrl, "x-forwarded-proto": "https" }, body: JSON.stringify({ passphrase: "correct horse battery staple" }) });
      expect(forwardedHttpsLogin.status).toBe(403);
      const createInvite = async (machineId: string) => {
        const response = await fetch(new URL("/api/hub/invites", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, origin: hubUrl, "content-type": "application/json" }, body: JSON.stringify({ machineId }) });
        expect(response.ok).toBe(true);
        return (await response.json() as { token: string }).token;
      };
      expect((await fetch(new URL("/api/hub/invites", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, origin: "https://attacker.example", "content-type": "application/json" }, body: JSON.stringify({ machineId: "blocked" }) })).status).toBe(401);
      expect((await fetch(new URL("/api/hub/invites", hubUrl), { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ machineId: "blocked" }) })).status).toBe(401);
      const inviteA = await createInvite("peer-a");
      const inviteB = await createInvite("peer-b");
      const credA = await joinHub({ hubUrl, inviteToken: inviteA, machineId: "peer-a", label: " peer-a " });
      expect(credA.hubUrl).toBe(hubUrl);
      expect(hub.db.peer("peer-a")?.label).toBe("peer-a");
      hub.db.db.query("UPDATE peers SET label=? WHERE machine_id=?").run(" ", "peer-a");
      const renameResponse = await fetch(new URL("/api/hub/peers/peer-a/name", hubUrl), { method: "PUT", headers: { cookie, "x-csrf-token": csrfToken, origin: hubUrl, "content-type": "application/json" }, body: JSON.stringify({ displayName: "Primary laptop", expectedName: "peer-a" }) });
      expect(renameResponse.status).toBe(200); expect(hub.db.peer("peer-a")?.label).toBe("Primary laptop"); expect(hub.db.peerForToken("peer-a", credA.token)).toBe(true);
      const staleRename = await fetch(new URL("/api/hub/peers/peer-a/name", hubUrl), { method: "PUT", headers: { cookie, "x-csrf-token": csrfToken, origin: hubUrl, "content-type": "application/json" }, body: JSON.stringify({ displayName: "Stale name", expectedName: "peer-a" }) });
      expect(staleRename.status).toBe(409);

      const reservedInvite = await fetch(new URL("/api/hub/invites", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, origin: hubUrl, "content-type": "application/json" }, body: JSON.stringify({ machineId: "con", preventExisting: true }) });
      expect(reservedInvite.status).toBe(400);
      const strictInviteResponse = await fetch(new URL("/api/hub/invites", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, origin: hubUrl, "content-type": "application/json" }, body: JSON.stringify({ machineId: "peer-race", preventExisting: true }) });
      expect(strictInviteResponse.status).toBe(200);
      const { token: strictInvite, hubUrl: advertisedHubUrl } = await strictInviteResponse.json() as { token: string; hubUrl: string };
      expect(advertisedHubUrl).toBe("https://advertised.example");
      const competingJoin = await joinHub({ hubUrl, inviteToken: await createInvite("peer-race"), machineId: "peer-race" });
      await expect(joinHub({ hubUrl, inviteToken: strictInvite, machineId: "peer-race" })).rejects.toThrow("hub join failed");
      expect(hub.db.peerForToken("peer-race", competingJoin.token)).toBe(true);
      const occupiedInvite = await fetch(new URL("/api/hub/invites", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, origin: hubUrl, "content-type": "application/json" }, body: JSON.stringify({ machineId: "peer-race", preventExisting: true }) });
      expect(occupiedInvite.status).toBe(409);
      const intentionalRejoin = await joinHub({ hubUrl, inviteToken: await createInvite("peer-race"), machineId: "peer-race" });
      expect(hub.db.peerForToken("peer-race", competingJoin.token)).toBe(false); expect(hub.db.peerForToken("peer-race", intentionalRejoin.token)).toBe(true);

      await expect(joinHub({ hubUrl, inviteToken: inviteA, machineId: "peer-x" })).rejects.toThrow("hub join failed");
      const credB = await joinHub({ hubUrl, inviteToken: inviteB, machineId: "peer-b" });
      let updateSeen = false;
      let malformedPlan = false;
      const makeClient = (credentials: typeof credA, cacheName: string) => new HubPeerClient({
        ...credentials, cachePath: path.join(root, cacheName), heartbeatMs: 100,
        onStoreUpdated: () => { updateSeen = true; },
        onRpc: { plan: async (input) => malformedPlan ? ({ ok: true } as unknown) : ({ planDigest: "a".repeat(64), actions: [], planned: input }), apply: async () => ({ applicationId: "application-1", plan: { planDigest: "a".repeat(64), actions: [] } }), rollback: async () => ({ rolledBack: true }), doctor: async () => ({ ok: true, findings: [] }) },
      });
      const a = makeClient(credA, "cache-a"); const b = makeClient(credB, "cache-b"); clients.push(a, b);
      await mkdir(path.join(root, "store/shared/a"), { recursive: true });
      await writeFile(path.join(root, "store/shared/from-hub.txt"), "present", { flag: "w" });
      await writeFile(path.join(root, "store/shared/a/file"), "nested", { flag: "w" });
      await writeFile(path.join(root, "store/shared/a.txt"), "sibling", { flag: "w" });
      const orderedSnapshot = await (await fetch(new URL("/api/sync/snapshot?machine=peer-a", hubUrl), { headers: { authorization: `Bearer ${credA.token}` } })).json() as { revision: string; vaultRevision: string; vault?: string };
      expect(orderedSnapshot.revision).toBe(await computeStoreRevision(path.join(root, "store"), "peer-a"));
      if (orderedSnapshot.vault !== undefined) expect(orderedSnapshot.vaultRevision).toBe(createHash("sha256").update(orderedSnapshot.vault).digest("hex"));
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

      const invalidMachine = await fetch(new URL("/api/hub/peers/bad%21/rpc", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, origin: hubUrl, "content-type": "application/json" }, body: JSON.stringify({ method: "plan" }) });
      expect(invalidMachine.status).toBe(400); expect(await invalidMachine.json()).toEqual({ error: "invalid machine id", code: "invalid_machine_id" });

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
        const response = await fetch(new URL("/api/hub/peers/peer-a/rpc", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, origin: hubUrl, "content-type": "application/json" }, body: JSON.stringify({ method, input: { id: "shared" } }) });
        expect(response.ok).toBe(true);
        expect(await response.json()).toHaveProperty("ok", true);
      }
      malformedPlan = true;
      const malformed = await fetch(new URL("/api/hub/peers/peer-a/rpc", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, origin: hubUrl, "content-type": "application/json" }, body: JSON.stringify({ method: "plan" }) });
      expect(malformed.status).toBe(502); expect(await malformed.json()).toEqual({ error: "malformed peer response", code: "malformed_peer_response" });
      malformedPlan = false;

      let active = 0; let maxActive = 0;
      await Promise.all([
        a.withOAuthRefreshLease("github", async ({ commitVault }) => { active += 1; maxActive = Math.max(maxActive, active); await expect(a.pushVault(vaultEnvelope, undefined, { mcpId: "github", leaseToken: "wrong-token" })).rejects.toThrow("hub vault push failed (409)"); await commitVault(vaultEnvelope); await new Promise((resolve) => setTimeout(resolve, 60)); active -= 1; }),
        b.withOAuthRefreshLease("github", async () => { active += 1; maxActive = Math.max(maxActive, active); await new Promise((resolve) => setTimeout(resolve, 30)); active -= 1; }),
      ]);
      expect(maxActive).toBe(1);

      const pullResults = await Promise.all([a.pullSnapshot(), a.pullSnapshot(), a.pullSnapshot()]);
      const installedRevision = await computeStoreRevision(path.join(root, "cache-a"), "peer-a");
      expect(pullResults.map((result) => result.revision)).toEqual([installedRevision, installedRevision, installedRevision]);

      b.stop(); await waitFor(() => hub.db.peer("peer-b")?.online === 0);
      const beforeOfflinePush = await a.pullSnapshot();
      await a.pushManifest("shared", { skills: { catchup: { enabled: true } } }, beforeOfflinePush.revision);
      b.start(); await waitFor(() => hub.db.peer("peer-b")?.online === 1);
      await waitFor(async () => (await readFile(path.join(root, "cache-b/shared/config.json"), "utf8")).includes("catchup"));

      const revoke = await fetch(new URL("/api/hub/peers/peer-a/revoke", hubUrl), { method: "POST", headers: { cookie, "x-csrf-token": csrfToken, origin: hubUrl } });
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

  test("join rejects redirects before forwarding invite credentials", async () => {
    const redirector = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 307, headers: { location: "http://127.0.0.1:1/collect" } }) });
    try { await expect(joinHub({ hubUrl: `http://127.0.0.1:${redirector.port}`, inviteToken: "secret-invite", machineId: "redirect-peer" })).rejects.toThrow(); }
    finally { redirector.stop(true); }
  });

  test("rejects conflicting snapshot trees before deleting live cache files", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-cache-validation-"));
    const priorFetch = globalThis.fetch;
    try {
      const liveFile = path.join(root, "cache/shared/keep.txt");
      await mkdir(path.dirname(liveFile), { recursive: true }); await writeFile(liveFile, "keep me");
      const client = new HubPeerClient({ hubUrl: "https://hub.invalid", machineId: "peer-a", token: "token", cachePath: path.join(root, "cache") });
      globalThis.fetch = (async () => Response.json({ revision: "bad", files: { "shared/Skills/a.md": { bytes: "YQ==", mode: 0o600 }, "shared/skills/b.md": { bytes: "Yg==", mode: 0o600 } } })) as unknown as typeof fetch;
      await expect(client.pullSnapshot()).rejects.toThrow("case-insensitive");
      expect(await Bun.file(liveFile).text()).toBe("keep me");
    } finally { globalThis.fetch = priorFetch; await rm(root, { recursive: true, force: true }); }
  });

  test("accepts the configured public origin across a backend port and trusts HTTPS only from a configured proxy", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-origin-"));
    const hub = await startHubServer({ storeRoot: path.join(root, "store"), dbPath: path.join(root, "hub.sqlite"), hostname: "127.0.0.1", port: 0, ownerPassphrase: "passphrase", publicOrigin: "https://hub.example" , trustProxy: true });
    try {
      const response = await fetch(`http://127.0.0.1:${hub.server.port}/api/auth/login`, { method: "POST", headers: { host: "hub.example", origin: "https://hub.example", "x-forwarded-proto": "https", "content-type": "application/json" }, body: JSON.stringify({ passphrase: "passphrase" }) });
      expect(response.ok).toBe(true);
      expect(response.headers.get("set-cookie")).toContain("; Secure");

      const plainHttp = await fetch(`http://127.0.0.1:${hub.server.port}/api/auth/login`, { method: "POST", headers: { host: "hub.example", origin: "https://hub.example", "content-type": "application/json" }, body: JSON.stringify({ passphrase: "passphrase" }) });
      expect(plainHttp.status).toBe(400);
    } finally { hub.close(); await rm(root, { recursive: true, force: true }); }
  });

  test("returns a secure pairing URL from a trusted proxy when no public URL is configured", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-invite-origin-"));
    const options = { storeRoot: path.join(root, "store"), dbPath: path.join(root, "hub.sqlite"), hostname: "127.0.0.1", port: 0, trustProxy: true };
    try {
      await expect(startHubServer({ ...options, publicUrl: "not a URL" })).rejects.toThrow("publicUrl must be");
      const hub = await startHubServer(options);
      try {
        const origin = `http://127.0.0.1:${hub.server.port}`;
        const session = hub.db.createSession();
        const response = await fetch(new URL("/api/hub/invites", origin), {
          method: "POST",
          headers: {
            cookie: `trousse_session=${session.token}`,
            origin,
            "x-csrf-token": session.csrfToken,
            "x-forwarded-proto": "https",
            "content-type": "application/json",
          },
          body: JSON.stringify({ machineId: "new-peer", preventExisting: true }),
        });
        expect(response.status).toBe(200);
        expect((await response.json() as { hubUrl: string }).hubUrl).toBe(`https://127.0.0.1:${hub.server.port}`);
      } finally { hub.close(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("rejects combining trustLocalhost with publicOrigin/trustProxy, Unicode path aliases, and nonportable snapshot paths", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-guards-"));
    try {
      await expect(startHubServer({ storeRoot: path.join(root, "store"), dbPath: path.join(root, "hub.sqlite"), hostname: "127.0.0.1", port: 0, trustLocalhost: true, publicOrigin: "https://hub.example" })).rejects.toThrow("trustLocalhost");
      await expect(startHubServer({ storeRoot: path.join(root, "store"), dbPath: path.join(root, "hub.sqlite"), hostname: "127.0.0.1", port: 0, trustLocalhost: true, trustProxy: true })).rejects.toThrow("trustLocalhost");

      const client = new HubPeerClient({ hubUrl: "https://hub.invalid", machineId: "peer-a", token: "token", cachePath: path.join(root, "cache") });
      const priorFetch = globalThis.fetch;
      try {
        globalThis.fetch = (async () => Response.json({ revision: "bad", files: { "shared/caf\u00e9.md": { bytes: "YQ==", mode: 0o600 }, "shared/cafe\u0301.md": { bytes: "Yg==", mode: 0o600 } } })) as unknown as typeof fetch;
        await expect(client.pullSnapshot()).rejects.toThrow("collision");
      } finally { globalThis.fetch = priorFetch; }

      if (process.platform !== "win32") {
        const hub = await startHubServer({ storeRoot: path.join(root, "store2"), dbPath: path.join(root, "hub2.sqlite"), hostname: "127.0.0.1", port: 0, trustLocalhost: true });
        try {
          await mkdir(path.join(root, "store2/shared"), { recursive: true });
          await writeFile(path.join(root, "store2/shared/notes."), "nonportable\n");
          const invite = hub.db.createInvite("peer-a");
          const creds = await joinHub({ hubUrl: `http://127.0.0.1:${hub.server.port}`, inviteToken: invite.token, machineId: "peer-a" });
          const snap = await fetch(`http://127.0.0.1:${hub.server.port}/api/sync/snapshot?machine=peer-a`, { headers: { authorization: `Bearer ${creds.token}` } });
          expect(snap.status).toBe(409);
        } finally { hub.close(); }
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
