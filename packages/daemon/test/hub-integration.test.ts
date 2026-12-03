import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHubRefreshLease } from "../src/daemon";
import { TrousseDaemon } from "../src/daemon";
import { createUiHandler } from "../src/ui-server";
import { HubDatabase, HubPeerClient, startHubServer, type PeerRpcMethod } from "@trousse/sync";
import { makeVaultService, generateVaultKey } from "@trousse/proxy";
import { ensureFreshToken } from "@trousse/proxy";
import { Effect } from "effect";
import { promises as fs } from "node:fs";

describe("Hub mounted UI integration", () => {
  test("Hub vault status includes host, shared, and every peer OAuth scope", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-all-oauth-scopes-")); const storeRoot = path.join(dir, "store");
    for (const [scope, id] of [["shared", "shared-oauth"], ["machines/hubhost", "host-oauth"], ["machines/peer-one", "peer-oauth"]] as const) {
      await fs.mkdir(path.join(storeRoot, scope), { recursive: true }); await fs.writeFile(path.join(storeRoot, scope, "config.json"), JSON.stringify({ mcps: { [id]: { url: "https://mcp.example/resource", oauth: { mode: "proxy" } } } }));
    }
    const ui = createUiHandler({ storeRoot, stateDir: path.join(dir, "state"), mode: "hub", machineId: "hubhost", localMachine: "hubhost", hub: { ownerAuthorized: () => true, invokePeerRpc: async () => ({}), broadcastStoreUpdated: async () => {}, subscribeEvents: () => () => {}, listPeers: () => [{ machine_id: "peer-one", label: "peer", revoked_at: null, last_seen_at: null, applied_revision: null, drift_summary_json: null, online: 1 }] } });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => ui(request) ?? new Response("Not found"), websocket: { open() {}, message() {}, close() {} } });
    try { const response = await fetch(`http://127.0.0.1:${server.port}/api/vault/status`); const oauth = (await response.json() as { oauth: { mcpId: string }[] }).oauth; expect(oauth.map(item => item.mcpId).sort()).toEqual(["host-oauth", "peer-oauth", "shared-oauth"]); }
    finally { server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 10_000);

  test("UI peer RPC routes accept daemon doctor results and reject malformed results for every method", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-ui-rpc-validation-")); const storeRoot = path.join(dir, "store"); let malformed = false; let revokedAt: string | null = null;
    const hub = { ownerAuthorized: () => true, invokePeerRpc: async (_id: string, method: PeerRpcMethod) => ({ ok: true, result: malformed ? { ok: true } : method === "plan" ? { planDigest: "a".repeat(64), actions: [] } : method === "apply" ? { applicationId: "application", plan: { planDigest: "a".repeat(64), actions: [] } } : method === "rollback" ? { rolledBack: true } : { ok: true, findings: [] } }), broadcastStoreUpdated: async () => {}, subscribeEvents: () => () => {}, listPeers: () => [{ machine_id: "peer-one", label: "peer", revoked_at: revokedAt, last_seen_at: null, applied_revision: null, drift_summary_json: null, online: 1 }] };
    const handler = createUiHandler({ storeRoot, stateDir: path.join(dir, "state"), mode: "hub", machineId: "peer-one", hub }); const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => handler(request) ?? new Response("Not found"), websocket: { open() {}, message() {}, close() {} } }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const doctor = await fetch(`${origin}/api/doctor?machineId=peer-one`); expect(doctor.status).toBe(200); expect(await doctor.json()).toEqual({ diagnostics: [] });
      const requests = [
        () => fetch(`${origin}/api/plan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ machineId: "peer-one" }) }),
        () => fetch(`${origin}/api/apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ machineId: "peer-one", expectedPlanDigest: "a".repeat(64), force: true }) }),
        () => fetch(`${origin}/api/rollback`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ machineId: "peer-one", applicationId: "a".repeat(12) }) }),
        () => fetch(`${origin}/api/doctor?machineId=peer-one`),
        () => fetch(`${origin}/api/history?machineId=peer-one`),
      ];
      malformed = true; for (const request of requests) expect((await request()).status).toBe(502);
      revokedAt = new Date().toISOString();
      for (const request of requests) expect((await request()).status).toBe(404);
    } finally { server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 10_000);

  test("OAuth peer selection skips a matching stdio MCP", async () => {
    let provider!: ReturnType<typeof Bun.serve>; provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
      const url = new URL(request.url); const issuer = `http://127.0.0.1:${provider.port}`;
      if (url.pathname === "/mcp") return new Response("", { status: 401 });
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: `${issuer}/mcp`, authorization_servers: [issuer] });
      if (url.pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, registration_endpoint: `${issuer}/register`, code_challenge_methods_supported: ["S256"] });
      if (url.pathname === "/register") return Response.json({ client_id: "test-client" });
      if (url.pathname === "/token") return Response.json({ access_token: "access-token", token_type: "Bearer", expires_in: 3600 });
      return new Response("not found", { status: 404 });
    } });
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-oauth-peer-selection-")); const storeRoot = path.join(dir, "store");
    await fs.mkdir(path.join(storeRoot, "machines", "stdio-peer"), { recursive: true }); await fs.mkdir(path.join(storeRoot, "machines", "remote-peer"), { recursive: true });
    await fs.writeFile(path.join(storeRoot, "machines", "stdio-peer", "config.json"), JSON.stringify({ mcps: { sample: { transport: "stdio", command: "node", oauth: { mode: "proxy" } } } }));
    await fs.writeFile(path.join(storeRoot, "machines", "remote-peer", "config.json"), JSON.stringify({ mcps: { sample: { url: `http://127.0.0.1:${provider.port}/mcp`, oauth: { mode: "proxy" } } } }));
    const peers = ["stdio-peer", "remote-peer"].map(machine_id => ({ machine_id, label: machine_id, revoked_at: null, last_seen_at: null, applied_revision: null, drift_summary_json: null, online: 1 }));
    const ui = createUiHandler({ storeRoot, stateDir: path.join(dir, "state"), mode: "hub", machineId: "hubhost", localMachine: "hubhost", publicOrigin: "http://localhost", hub: { ownerAuthorized: () => true, invokePeerRpc: async () => ({}), broadcastStoreUpdated: async () => {}, subscribeEvents: () => () => {}, listPeers: () => peers } });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => ui(request) ?? new Response("Not found"), websocket: { open() {}, message() {}, close() {} } }); const origin = `http://127.0.0.1:${server.port}`;
    try { const response = await fetch(`${origin}/api/auth/mcp/sample`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); expect(response.status).toBe(200); expect((await response.json() as { mode: string }).mode).toBe("oauth"); }
    finally { server.stop(true); provider.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("shows shared OAuth MCPs in vault status when the Hub has no peers", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-shared-oauth-status-")); const storeRoot = path.join(dir, "store"); await fs.mkdir(path.join(storeRoot, "shared"), { recursive: true });
    await fs.writeFile(path.join(storeRoot, "shared", "config.json"), JSON.stringify({ mcps: { sharedoauth: { url: "https://mcp.example/resource", oauth: { mode: "proxy" } } } }));
    const hub = await startHubServer({ storeRoot, dbPath: path.join(dir, "hub.sqlite"), hostname: "127.0.0.1", port: 0, trustLocalhost: true, fallbackHandler: (request, ctx) => createUiHandler({ storeRoot, stateDir: path.join(dir, "state"), mode: "hub", hub: ctx })(request) });
    try { const response = await fetch(`http://127.0.0.1:${hub.server.port}/api/vault/status`); expect(response.status).toBe(200); expect((await response.json() as { oauth: { mcpId: string; mode: string; connected: boolean }[] }).oauth).toContainEqual({ mcpId: "sharedoauth", mode: "oauth", connected: false }); }
    finally { hub.close(); await rm(dir, { recursive: true, force: true }); }
  }, 10_000);

  test("serializes owner adoption behind Hub store writes and recovers a pending UI journal", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-adopt-lock-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state");
    const config = path.join(dir, "config", ".cursor", "mcp.json"); const skills = path.join(dir, "config", ".cursor", "skills");
    await fs.mkdir(path.join(skills, "fixture-skill"), { recursive: true }); await fs.mkdir(path.dirname(config), { recursive: true }); await fs.mkdir(path.join(storeRoot, "shared"), { recursive: true }); await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(path.join(skills, "fixture-skill", "SKILL.md"), "---\nname: fixture-skill\ndescription: Fixture skill.\n---\n# Fixture\n");
    await fs.writeFile(config, JSON.stringify({ mcpServers: { "fixture-mcp": { command: "node", args: ["fixture-mcp"] } } }));
    await fs.writeFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: "test", sync: { mode: "folder", storePath: storeRoot }, targets: { cursor: { adapter: "cursor", config, skills } } }));
    const manifestPath = path.join(storeRoot, "shared", "config.json");
    const journalPath = path.join(stateDir, "ui-tx", `${"a".repeat(24)}.json`);
    await fs.mkdir(path.dirname(journalPath));
    await fs.writeFile(manifestPath, JSON.stringify({ mcps: { "unfinished-edit": { command: "node" } } }));
    await fs.writeFile(journalPath, JSON.stringify({
      treePath: path.join(storeRoot, "shared", "skills", "unfinished-edit"),
      treeExisted: false, files: [], manifestPath, manifest: Buffer.from("{}").toString("base64"),
    }));
    let tail = Promise.resolve(); let lockCalls = 0; let signalQueued!: () => void; const adoptionQueued = new Promise<void>(resolve => { signalQueued = resolve; });
    const runWriteLock = async <A>(fn: () => Promise<A>): Promise<A> => {
      const previous = tail; let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); tail = previous.then(() => gate);
      lockCalls += 1; if (lockCalls === 2) signalQueued();
      await previous; try { return await fn(); } finally { release(); }
    };
    const hub = { ownerAuthorized: () => true, invokePeerRpc: async () => ({}), broadcastStoreUpdated: async () => {}, subscribeEvents: () => () => {}, runWriteLock };
    const handler = createUiHandler({ storeRoot, stateDir, mode: "hub", machineId: "test", hub });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => handler(request) ?? new Response("Not found", { status: 404 }), websocket: { open() {}, message() {}, close() {} } });
    const origin = "http://127.0.0.1:" + server.port; let releasePeerWrite!: () => void; let signalPeerStarted!: () => void;
    const peerStarted = new Promise<void>(resolve => { signalPeerStarted = resolve; }); const peerWriteGate = new Promise<void>(resolve => { releasePeerWrite = resolve; });
    try {
      const peerWrite = runWriteLock(async () => { signalPeerStarted(); await peerWriteGate; await fs.writeFile(path.join(storeRoot, "shared", "peer-write.json"), "peer"); });
      await peerStarted;
      let adoptionDone = false;
      const adoption = fetch(origin + "/api/adopt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items: [
        { id: "fixture-skill", kind: "skill", harness: "cursor", targetId: "cursor", scope: "shared" },
        { id: "fixture-mcp", kind: "mcp", harness: "cursor", targetId: "cursor", scope: "shared" },
      ] }) }).then(response => { adoptionDone = true; return response; });
      await Promise.race([adoptionQueued, adoption]);
      expect(adoptionDone).toBe(false); expect(await Bun.file(path.join(storeRoot, "shared", "skills", "fixture-skill", "SKILL.md")).exists()).toBe(false);
      expect(await Bun.file(journalPath).exists()).toBe(true);
      releasePeerWrite(); await peerWrite;
      const response = await adoption; expect(response.status).toBe(200);
      expect(await fs.readFile(path.join(storeRoot, "shared", "peer-write.json"), "utf8")).toBe("peer");
      expect(await Bun.file(journalPath).exists()).toBe(false);
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { skills: Record<string, unknown>; mcps: Record<string, unknown> };
      expect(manifest.skills["fixture-skill"]).toBeDefined(); expect(manifest.mcps["fixture-mcp"]).toBeDefined();
      expect(manifest.mcps["unfinished-edit"]).toBeUndefined();
    } finally { releasePeerWrite(); server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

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

  test("aborts a blocked OAuth provider refresh when the peer stops", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-refresh-stop-")); const hub = await startHubServer({ storeRoot: path.join(dir, "hub-store"), dbPath: path.join(dir, "hub.sqlite"), hostname: "127.0.0.1", port: 0 });
    const paired = hub.db.consumeInvite(hub.db.createInvite().token, "peer-stop")!; const cachePath = path.join(dir, "cache"); const vault = makeVaultService(path.join(cachePath, "vault", "vault.enc.json"), generateVaultKey()); const client = new HubPeerClient({ hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "peer-stop" as never, token: paired.bearerToken, cachePath });
    let started!: () => void; const providerStarted = new Promise<void>(resolve => { started = resolve; }); let aborted = false;
    try {
      await Effect.runPromise(vault.setOAuthToken("sample", { accessToken: "expired", refreshToken: "refresh", tokenType: "Bearer", expiresAt: new Date(Date.now() - 60_000).toISOString(), clientId: "client", tokenEndpoint: "https://issuer.example/token", resource: "https://mcp.example/", registrationMode: "manual", updatedAt: new Date().toISOString() }));
      await client.pushVault(await fs.readFile(path.join(cachePath, "vault", "vault.enc.json"), "utf8")); client.start();
      for (let attempt = 0; attempt < 50 && !hub.db.peer("peer-stop")?.online; attempt += 1) await new Promise(resolve => setTimeout(resolve, 20));
      const refresh = ensureFreshToken("sample", vault, { lease: createHubRefreshLease(client, vault), fetcher: async (_input, init) => { started(); return await new Promise<Response>((_resolve, reject) => { const signal = init?.signal!; signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true }); }); } }).catch(() => undefined);
      await providerStarted; const before = Date.now(); await client.stop(); expect(Date.now() - before).toBeLessThan(500); expect(aborted).toBe(true); await refresh;
    } finally { await client.stop(); hub.close(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("commits a rotated OAuth refresh token under the Hub lease before another peer refreshes", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-refresh-")); const storeRoot = path.join(dir, "hub-store"); const hub = await startHubServer({ storeRoot, dbPath: path.join(dir, "hub.sqlite"), hostname: "127.0.0.1", port: 0 });
    const peerA = hub.db.consumeInvite(hub.db.createInvite().token, "peer-a")!; const peerB = hub.db.consumeInvite(hub.db.createInvite().token, "peer-b")!;
    const cacheA = path.join(dir, "peer-a-cache"); const cacheB = path.join(dir, "peer-b-cache"); const key = generateVaultKey();
    const vaultA = makeVaultService(path.join(cacheA, "vault", "vault.enc.json"), key); const vaultB = makeVaultService(path.join(cacheB, "vault", "vault.enc.json"), key);
    const originalFetch = globalThis.fetch;
    const clientA = new HubPeerClient({ hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "peer-a" as never, token: peerA.bearerToken, cachePath: cacheA });
    const clientB = new HubPeerClient({ hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "peer-b" as never, token: peerB.bearerToken, cachePath: cacheB });
    try {
      await Effect.runPromise(vaultA.setOAuthToken("sample", { accessToken: "access-old", refreshToken: "refresh-old", tokenType: "Bearer", expiresAt: new Date(Date.now() - 60_000).toISOString(), clientId: "client", tokenEndpoint: "https://issuer.example/token", resource: "https://mcp.example/", registrationMode: "manual", updatedAt: new Date().toISOString() }));
      await clientA.pushVault(await fs.readFile(path.join(cacheA, "vault", "vault.enc.json"), "utf8"));
      clientA.start(); clientB.start();
      for (let attempt = 0; attempt < 50 && (!hub.db.peer("peer-a")?.online || !hub.db.peer("peer-b")?.online); attempt += 1) await new Promise(resolve => setTimeout(resolve, 20));
      let holdSnapshot = true; let conflictCount = 0; let captured!: () => void; const snapshotCaptured = new Promise<void>(resolve => { captured = resolve; }); let releaseSnapshot!: () => void; const snapshotGate = new Promise<void>(resolve => { releaseSnapshot = resolve; });
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const response = await originalFetch(input, init);
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url); if (url.pathname === "/api/sync/vault" && init?.method === "PUT" && response.status === 409) conflictCount += 1;
        if (holdSnapshot && url.pathname === "/api/sync/snapshot") { holdSnapshot = false; captured(); await snapshotGate; }
        return response;
      }) as typeof fetch;
      let refreshCalls = 0; const hubVault = makeVaultService(path.join(storeRoot, "vault", "vault.enc.json"), key);
      const fetcher = async (_input: string | URL | Request, init?: RequestInit) => {
        refreshCalls += 1; const body = String(init?.body ?? "");
        if (!body.includes("refresh_token=refresh-old")) return new Response("stale refresh token reused", { status: 400 });
        await Effect.runPromise(hubVault.setSecret("competing_write", "preserved"));
        return Response.json({ access_token: "access-new", refresh_token: "refresh-new", token_type: "Bearer", expires_in: 3600 });
      };
      const preRefreshSnapshot = clientA.pullSnapshot(); await snapshotCaptured;
      const refreshed = await ensureFreshToken("sample", vaultA, { lease: createHubRefreshLease(clientA, vaultA), fetcher });
      releaseSnapshot(); await preRefreshSnapshot; globalThis.fetch = originalFetch;
      expect(refreshed.refreshToken).toBe("refresh-new"); expect(refreshCalls).toBe(1); expect(conflictCount).toBeGreaterThan(0);
      expect((await Effect.runPromise(vaultA.getOAuthToken("sample")))?.accessToken).toBe("access-new"); expect((await Effect.runPromise(vaultA.getOAuthToken("sample")))?.refreshToken).toBe("refresh-new");
      expect((await Effect.runPromise(hubVault.getOAuthToken("sample")))?.accessToken).toBe("access-new"); expect((await Effect.runPromise(hubVault.getOAuthToken("sample")))?.refreshToken).toBe("refresh-new"); expect(await Effect.runPromise(hubVault.getSecret("competing_write"))).toBe("preserved");
      await clientB.pullSnapshot();
      const peerToken = await Effect.runPromise(vaultB.getOAuthToken("sample"));
      expect(peerToken?.accessToken).toBe("access-new"); expect(peerToken?.refreshToken).toBe("refresh-new");
      const second = await ensureFreshToken("sample", vaultB, { fetcher });
      expect(second.refreshToken).toBe("refresh-new"); expect(refreshCalls).toBe(1);
    } finally { globalThis.fetch = originalFetch; await clientA.stop(); await clientB.stop(); hub.close(); await rm(dir, { recursive: true, force: true }); }
  }, 20_000);

  test("daemon peer executes engine RPCs through its Hub connection", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-hub-rpc-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state");
    const hub = await startHubServer({ storeRoot: path.join(dir, "hub-store"), dbPath: path.join(dir, "hub.sqlite"), hostname: "127.0.0.1", port: 0 });
    const invite = hub.db.createInvite(); const paired = hub.db.consumeInvite(invite.token, "remote-one");
    const daemon = new TrousseDaemon({ stateDir, mcps: {}, vault: makeVaultService(path.join(dir, "vault.json"), generateVaultKey()), hub: { hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "remote-one" as never, token: paired!.bearerToken, cachePath: storeRoot }, engineContext: { storeRoot, stateDir, machineId: "remote-one", targets: [] } });
    try {
      await daemon.start();
      for (let attempt = 0; attempt < 50 && !hub.db.peer("remote-one")?.online; attempt += 1) await new Promise(resolve => setTimeout(resolve, 20));
      expect(await hub.invokePeerRpc("remote-one", "history")).toMatchObject({ ok: true, result: { applications: [] } });
      const result = await hub.invokePeerRpc("remote-one", "plan", {});
      expect(result).toHaveProperty("result.planDigest");
      const invalidApply = await hub.invokePeerRpc("remote-one", "apply", { force: "true" });
      expect(invalidApply).toMatchObject({ ok: false, error: expect.stringContaining("invalid_input:") });
      const digest = (result as { result: { planDigest: string } }).result.planDigest;
      const stale = await hub.invokePeerRpc("remote-one", "apply-reviewed", { expectedPlanDigest: "f".repeat(64) });
      expect(stale).toMatchObject({ ok: false, error: expect.stringContaining("stale_plan:") });
      const applied = await hub.invokePeerRpc("remote-one", "apply-reviewed", { expectedPlanDigest: digest });
      expect(applied).toMatchObject({ ok: true, result: { plan: { planDigest: digest } } });
      const { applicationId } = (applied as { result: { applicationId: string } }).result;
      expect(await hub.invokePeerRpc("remote-one", "history")).toMatchObject({ ok: true, result: { applications: [{ id: applicationId, status: "applied" }] } });
      const journalPath = path.join(stateDir, "backups", `${applicationId}.json`);
      const journal = JSON.parse(await fs.readFile(journalPath, "utf8"));
      await fs.writeFile(journalPath, JSON.stringify({ ...journal, status: "rolling-back" }));
      expect(await hub.invokePeerRpc("remote-one", "apply-reviewed", { expectedPlanDigest: digest })).toMatchObject({ ok: false, error: "stale_plan: interrupted_application" });
      expect(await hub.invokePeerRpc("remote-one", "rollback", { applicationId })).toMatchObject({ ok: true, result: { rolledBack: true } });
      expect(await hub.invokePeerRpc("remote-one", "history")).toMatchObject({ ok: true, result: { applications: [{ id: applicationId, status: "rolled-back" }] } });
    } finally { await daemon.stop(); hub.close(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("an older peer never receives an unguarded reviewed force apply", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-legacy-peer-"));
    const hub = await startHubServer({ storeRoot: path.join(dir, "store"), dbPath: path.join(dir, "hub.sqlite"), hostname: "127.0.0.1", port: 0 });
    const paired = hub.db.consumeInvite(hub.db.createInvite().token, "legacy-peer")!;
    let mutations = 0;
    const client = new HubPeerClient({
      hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "legacy-peer" as never, token: paired.bearerToken, cachePath: path.join(dir, "cache"),
      onRpc: {
        plan: async () => ({ planDigest: "a".repeat(64), actions: [] }),
        apply: async () => { mutations++; return {}; },
        "apply-reviewed": async () => { mutations++; return {}; },
      },
    });
    try {
      client.start();
      for (let attempt = 0; attempt < 50 && !hub.db.peer("legacy-peer")?.online; attempt += 1) await new Promise(resolve => setTimeout(resolve, 20));
      await expect(hub.invokePeerRpc("legacy-peer", "apply-reviewed", { expectedPlanDigest: "a".repeat(64) })).rejects.toMatchObject({ code: "peer_upgrade_required" });
      expect(mutations).toBe(0);
      expect(await hub.invokePeerRpc("legacy-peer", "plan")).toMatchObject({ ok: true });
    } finally { await client.stop(); hub.close(); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("delivers a browser OAuth token to a connected peer without a manual pull", async () => {
    let provider!: ReturnType<typeof Bun.serve>; provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
      const url = new URL(request.url); const issuer = `http://127.0.0.1:${provider.port}`;
      if (url.pathname === "/mcp") return new Response("", { status: 401 });
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: `${issuer}/mcp`, authorization_servers: [issuer] });
      if (url.pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, registration_endpoint: `${issuer}/register`, code_challenge_methods_supported: ["S256"] });
      if (url.pathname === "/register") return Response.json({ client_id: "test-client" });
      if (url.pathname === "/token") return Response.json({ access_token: "access-token", token_type: "Bearer", expires_in: 3600 });
      return new Response("not found", { status: 404 });
    } });
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-oauth-broadcast-")); const storeRoot = path.join(dir, "store"); const cachePath = path.join(dir, "peer-cache");
    await fs.mkdir(path.join(storeRoot, "shared"), { recursive: true });
    await fs.writeFile(path.join(storeRoot, "shared", "config.json"), JSON.stringify({ mcps: { sample: { url: `http://127.0.0.1:${provider.port}/mcp`, oauth: { mode: "proxy" } } } }));
    const key = generateVaultKey(); const vault = makeVaultService(path.join(storeRoot, "vault", "vault.enc.json"), key);
    let hubContext: Parameters<NonNullable<Parameters<typeof startHubServer>[0]["fallbackHandler"]>>[1] | undefined;
    const ui = createUiHandler({ storeRoot, stateDir: path.join(dir, "state"), mode: "hub", machineId: "hubhost", localMachine: "hubhost", vault, hub: { ownerAuthorized: (request, modifying) => hubContext?.ownerAuthorized(request, modifying) ?? false, invokePeerRpc: (id, method, input) => hubContext ? hubContext.invokePeerRpc(id, method, input) : Promise.reject(new Error("Hub is not ready")), broadcastStoreUpdated: () => hubContext?.broadcastStoreUpdated() ?? Promise.resolve(), broadcastVaultUpdated: () => hubContext?.broadcastVaultUpdated() ?? Promise.resolve(), subscribeEvents: listener => hubContext?.subscribeEvents(listener) ?? (() => {}), listPeers: () => hubContext?.listPeers() ?? [], runWriteLock: fn => hubContext ? hubContext.runWriteLock(fn) : fn(), sessionToken: request => hubContext?.sessionToken(request), sessionValid: token => hubContext?.sessionValid(token) ?? false } });
    const hub = await startHubServer({ storeRoot, dbPath: path.join(dir, "hub.sqlite"), hostname: "127.0.0.1", port: 0, trustLocalhost: true, fallbackHandler: (request, ctx) => { hubContext = ctx; return ui(request); } });
    const paired = hub.db.consumeInvite(hub.db.createInvite().token, "peer-one")!;
    const client = new HubPeerClient({ hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "peer-one" as never, token: paired.bearerToken, cachePath });
    client.start();
    const origin = `http://127.0.0.1:${hub.server.port}`;
    try {
      const cachedConfig = path.join(cachePath, "shared", "config.json"); const peerVault = path.join(cachePath, "vault", "vault.enc.json");
      for (let attempt = 0; attempt < 50 && !await fs.stat(cachedConfig).then(() => true, () => false); attempt += 1) await new Promise(resolve => setTimeout(resolve, 20));
      expect(await fs.stat(cachedConfig).then(() => true, () => false)).toBe(true);
      expect(await fs.stat(peerVault).then(() => true, () => false)).toBe(false);
      const session = await fetch(`${origin}/api/auth/me`); const auth = await session.json() as { csrfToken: string }; const cookie = session.headers.get("set-cookie")!.split(";")[0]!;
      const flow = await fetch(`${origin}/api/auth/mcp/sample`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: "{}" });
      expect(flow.status).toBe(200); const authFlow = await flow.json() as { mode: string; url: string }; expect(authFlow.mode).toBe("oauth");
      const authorize = new URL(authFlow.url); const callback = new URL(authorize.searchParams.get("redirect_uri")!); callback.searchParams.set("state", authorize.searchParams.get("state")!); callback.searchParams.set("code", "test-code"); expect((await fetch(callback)).status).toBe(200);
      let token: { accessToken?: string } | undefined;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try { token = await Effect.runPromise(makeVaultService(peerVault, key).getOAuthToken("sample")); if (token?.accessToken === "access-token") break; } catch { /* peer has not installed the vault yet */ }
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      expect(token?.accessToken).toBe("access-token");
      expect((await Effect.runPromise(vault.getOAuthToken("sample")))?.accessToken).toBe("access-token");
    } finally { await client.stop(); hub.close(); provider.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 20_000);

  test("keeps a newer Hub OAuth record when a peer refresh commit conflicts", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-refresh-replaced-")); const storeRoot = path.join(dir, "hub-store"); const hub = await startHubServer({ storeRoot, dbPath: path.join(dir, "hub.sqlite"), hostname: "127.0.0.1", port: 0 });
    const peerA = hub.db.consumeInvite(hub.db.createInvite().token, "peer-a")!; const cacheA = path.join(dir, "peer-a-cache"); const key = generateVaultKey();
    const vaultA = makeVaultService(path.join(cacheA, "vault", "vault.enc.json"), key); const hubVault = makeVaultService(path.join(storeRoot, "vault", "vault.enc.json"), key);
    const original = { accessToken: "access-old", refreshToken: "refresh-old", tokenType: "Bearer", expiresAt: new Date(Date.now() - 60_000).toISOString(), clientId: "client", tokenEndpoint: "https://issuer.example/token", resource: "https://mcp.example/", registrationMode: "manual" as const, updatedAt: "2026-01-01T00:00:00.000Z" };
    const replacement = { ...original, accessToken: "access-replaced", refreshToken: "refresh-replaced", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), updatedAt: "2026-02-01T00:00:00.000Z" };
    const clientA = new HubPeerClient({ hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "peer-a" as never, token: peerA.bearerToken, cachePath: cacheA });
    try {
      await Effect.runPromise(vaultA.setOAuthToken("sample", original));
      await clientA.pushVault(await fs.readFile(path.join(cacheA, "vault", "vault.enc.json"), "utf8"));
      clientA.start();
      for (let attempt = 0; attempt < 50 && !hub.db.peer("peer-a")?.online; attempt += 1) await new Promise(resolve => setTimeout(resolve, 20));
      const fetcher = async () => { await Effect.runPromise(hubVault.setOAuthToken("sample", replacement)); return Response.json({ access_token: "access-stale", refresh_token: "refresh-stale", token_type: "Bearer", expires_in: 3600 }); };
      const refreshed = await ensureFreshToken("sample", vaultA, { lease: createHubRefreshLease(clientA, vaultA), fetcher });
      expect(refreshed.accessToken).toBe("access-replaced"); expect(refreshed.refreshToken).toBe("refresh-replaced");
      expect((await Effect.runPromise(vaultA.getOAuthToken("sample")))?.accessToken).toBe("access-replaced");
      expect((await Effect.runPromise(vaultA.getOAuthToken("sample")))?.refreshToken).toBe("refresh-replaced");
      expect((await Effect.runPromise(hubVault.getOAuthToken("sample")))?.accessToken).toBe("access-replaced");
      expect((await Effect.runPromise(hubVault.getOAuthToken("sample")))?.refreshToken).toBe("refresh-replaced");
    } finally { await clientA.stop(); hub.close(); await rm(dir, { recursive: true, force: true }); }
  }, 20_000);
});
