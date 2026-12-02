import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHubRefreshLease } from "../src/daemon";
import { TrousseDaemon } from "../src/daemon";
import { createUiHandler } from "../src/ui-server";
import { HubDatabase, HubPeerClient, startHubServer } from "@trousse/sync";
import { makeVaultService, generateVaultKey } from "@trousse/proxy";
import { ensureFreshToken } from "@trousse/proxy";
import { Effect } from "effect";
import { promises as fs } from "node:fs";

describe("Hub mounted UI integration", () => {
  test("trust-localhost still requires a live session before opening SSE", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-sse-auth-")); const hub = await startHubServer({ storeRoot: path.join(dir, "store"), dbPath: path.join(dir, "hub.sqlite"), hostname: "127.0.0.1", port: 0, trustLocalhost: true, fallbackHandler: (request, ctx) => createUiHandler({ storeRoot: path.join(dir, "store"), stateDir: path.join(dir, "state"), mode: "hub", hub: ctx })(request) });
    try { const response = await fetch(`http://127.0.0.1:${hub.server.port}/api/events`); expect(response.status).toBe(401); await response.body?.cancel(); }
    finally { hub.close(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("restores the same session CSRF after Hub restart and mounts UI under Hub auth", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-ui-")); const dbPath = path.join(dir, "hub.sqlite"); const storeRoot = path.join(dir, "store");
    const handler = (ctx: Parameters<NonNullable<Parameters<typeof startHubServer>[0]["fallbackHandler"]>>[1]) => createUiHandler({ storeRoot, stateDir: path.join(dir, "state"), mode: "hub", hub: ctx });
    let hub = await startHubServer({ storeRoot, dbPath, hostname: "127.0.0.1", port: 0, ownerPassphrase: "test passphrase", fallbackHandler: (request, ctx) => handler(ctx)(request) });
    const origin = `http://127.0.0.1:${hub.server.port}`;
    try {
      const login = await fetch(`${origin}/api/auth/login`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ passphrase: "test passphrase" }) });
      const first = await login.json() as { csrfToken: string }; const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const read = await fetch(`${origin}/api/inventory`, { headers: { cookie } }); expect(read.status).toBe(200);
      const id = hub.db.getSessionCsrfToken(cookie.split("=")[1]!); expect(id).toBe(first.csrfToken);
      hub.close(); hub = await startHubServer({ storeRoot, dbPath, hostname: "127.0.0.1", port: 0, fallbackHandler: (request, ctx) => handler(ctx)(request) });
      const restored = await fetch(`http://127.0.0.1:${hub.server.port}/api/auth/me`, { headers: { cookie, origin: `http://127.0.0.1:${hub.server.port}` } });
      expect((await restored.json() as { csrfToken: string }).csrfToken).toBe(first.csrfToken);
      expect(restored.headers.get("x-trousse-csrf")).toBe(first.csrfToken);
    } finally { hub.close(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("creates a refresh lease adapter over peer OAuth lease RPC", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-lease-")); const dbPath = path.join(dir, "hub.sqlite");
    const hub = await startHubServer({ storeRoot: path.join(dir, "store"), dbPath, hostname: "127.0.0.1", port: 0 });
    const db = new HubDatabase(dbPath); const paired = db.consumeInvite(db.createInvite().token, "peer-one"); db.close();
    const client = new HubPeerClient({ hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "peer-one" as never, token: paired!.bearerToken, cachePath: path.join(dir, "cache") }); client.start();
    try { const lease = createHubRefreshLease(client); const token = await lease.acquire("sample-mcp"); expect(typeof token).toBe("string"); await lease.release("sample-mcp", token!); }
    finally { client.stop(); hub.close(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("commits a rotated OAuth refresh token under the Hub lease before another peer refreshes", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-refresh-")); const storeRoot = path.join(dir, "hub-store"); const hub = await startHubServer({ storeRoot, dbPath: path.join(dir, "hub.sqlite"), hostname: "127.0.0.1", port: 0 });
    const peerA = hub.db.consumeInvite(hub.db.createInvite().token, "peer-a")!; const peerB = hub.db.consumeInvite(hub.db.createInvite().token, "peer-b")!;
    const cacheA = path.join(dir, "peer-a-cache"); const cacheB = path.join(dir, "peer-b-cache"); const key = generateVaultKey();
    const vaultA = makeVaultService(path.join(cacheA, "vault", "vault.enc.json"), key); const vaultB = makeVaultService(path.join(cacheB, "vault", "vault.enc.json"), key);
    const clientA = new HubPeerClient({ hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "peer-a" as never, token: peerA.bearerToken, cachePath: cacheA });
    const clientB = new HubPeerClient({ hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "peer-b" as never, token: peerB.bearerToken, cachePath: cacheB });
    try {
      await Effect.runPromise(vaultA.setOAuthToken("sample", { accessToken: "access-old", refreshToken: "refresh-old", tokenType: "Bearer", expiresAt: new Date(Date.now() - 60_000).toISOString(), clientId: "client", tokenEndpoint: "https://issuer.example/token", resource: "https://mcp.example/", registrationMode: "manual", updatedAt: new Date().toISOString() }));
      await clientA.pushVault(await fs.readFile(path.join(cacheA, "vault", "vault.enc.json"), "utf8"));
      clientA.start(); clientB.start();
      let refreshCalls = 0;
      const fetcher = async (_input: string | URL | Request, init?: RequestInit) => {
        refreshCalls += 1; const body = String(init?.body ?? "");
        if (!body.includes("refresh_token=refresh-old")) return new Response("stale refresh token reused", { status: 400 });
        return Response.json({ access_token: "access-new", refresh_token: "refresh-new", token_type: "Bearer", expires_in: 3600 });
      };
      let concurrentPull: Promise<unknown> | undefined;
      const update = vaultA.updateOAuthTokenIf.bind(vaultA);
      Object.defineProperty(vaultA, "updateOAuthTokenIf", { value: (...args: Parameters<typeof vaultA.updateOAuthTokenIf>) => Effect.map(update(...args), result => { if (result && !concurrentPull) concurrentPull = clientA.pullSnapshot(); return result; }) });
      const refreshed = await ensureFreshToken("sample", vaultA, { lease: createHubRefreshLease(clientA, vaultA), fetcher });
      await concurrentPull;
      expect(refreshed.refreshToken).toBe("refresh-new"); expect(refreshCalls).toBe(1);
      await clientB.pullSnapshot();
      const peerToken = await Effect.runPromise(vaultB.getOAuthToken("sample"));
      expect(peerToken?.accessToken).toBe("access-new"); expect(peerToken?.refreshToken).toBe("refresh-new");
      const second = await ensureFreshToken("sample", vaultB, { fetcher });
      expect(second.refreshToken).toBe("refresh-new"); expect(refreshCalls).toBe(1);
    } finally { await clientA.stop(); await clientB.stop(); hub.close(); await rm(dir, { recursive: true, force: true }); }
  }, 20_000);

  test("daemon peer executes engine RPCs through its Hub connection", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-hub-rpc-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state");
    const hub = await startHubServer({ storeRoot: path.join(dir, "hub-store"), dbPath: path.join(dir, "hub.sqlite"), hostname: "127.0.0.1", port: 0 });
    const invite = hub.db.createInvite(); const paired = hub.db.consumeInvite(invite.token, "remote-one");
    const daemon = new TrousseDaemon({ stateDir, mcps: {}, vault: makeVaultService(path.join(dir, "vault.json"), generateVaultKey()), hub: { hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "remote-one" as never, token: paired!.bearerToken, cachePath: storeRoot }, engineContext: { storeRoot, stateDir, machineId: "remote-one", targets: [] } });
    try {
      await daemon.start();
      for (let attempt = 0; attempt < 50 && !hub.db.peer("remote-one")?.online; attempt += 1) await new Promise(resolve => setTimeout(resolve, 20));
      const result = await hub.invokePeerRpc("remote-one", "plan", {});
      expect(result).toHaveProperty("result.planDigest");
      const invalidApply = await hub.invokePeerRpc("remote-one", "apply", { force: "true" });
      expect(invalidApply).toMatchObject({ ok: false, error: expect.stringContaining("invalid_input:") });
    } finally { await daemon.stop(); hub.close(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
});
