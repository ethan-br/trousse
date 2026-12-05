import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TrousseDaemon } from "../src/daemon";
import { createUiHandler } from "../src/ui-server";
import { HubPeerClient, startHubServer, type PeerRpcMethod } from "@trousse/sync";
import { promises as fs } from "node:fs";

describe("Hub mounted UI integration", () => {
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

  test("serializes owner adoption behind Hub store writes and recovers a pending UI journal", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-adopt-lock-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state");
    const config = path.join(dir, "config", ".cursor", "config.json"); const skills = path.join(dir, "config", ".cursor", "skills");
    await fs.mkdir(path.join(skills, "fixture-skill"), { recursive: true }); await fs.mkdir(path.dirname(config), { recursive: true }); await fs.mkdir(path.join(storeRoot, "shared"), { recursive: true }); await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(path.join(skills, "fixture-skill", "SKILL.md"), "---\nname: fixture-skill\ndescription: Fixture skill.\n---\n# Fixture\n");
    await fs.writeFile(config, "{}");
    await fs.writeFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: "test", sync: { mode: "folder", storePath: storeRoot }, targets: { cursor: { adapter: "cursor", config, skills } } }));
    const manifestPath = path.join(storeRoot, "shared", "config.json");
    const journalPath = path.join(stateDir, "ui-tx", `${"a".repeat(24)}.json`);
    await fs.mkdir(path.dirname(journalPath));
    await fs.writeFile(manifestPath, JSON.stringify({ skills: { "unfinished-edit": { enabled: true } } }));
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
      ] }) }).then(response => { adoptionDone = true; return response; });
      await Promise.race([adoptionQueued, adoption]);
      expect(adoptionDone).toBe(false); expect(await Bun.file(path.join(storeRoot, "shared", "skills", "fixture-skill", "SKILL.md")).exists()).toBe(false);
      expect(await Bun.file(journalPath).exists()).toBe(true);
      releasePeerWrite(); await peerWrite;
      const response = await adoption; expect(response.status).toBe(200);
      expect(await fs.readFile(path.join(storeRoot, "shared", "peer-write.json"), "utf8")).toBe("peer");
      expect(await Bun.file(journalPath).exists()).toBe(false);
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { skills: Record<string, unknown> };
      expect(manifest.skills["fixture-skill"]).toBeDefined();
      expect(manifest.skills["unfinished-edit"]).toBeUndefined();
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

  test("daemon peer executes engine RPCs through its Hub connection", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-daemon-hub-rpc-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state");
    const hub = await startHubServer({ storeRoot: path.join(dir, "hub-store"), dbPath: path.join(dir, "hub.sqlite"), hostname: "127.0.0.1", port: 0 });
    const invite = hub.db.createInvite(); const paired = hub.db.consumeInvite(invite.token, "remote-one");
    const daemon = new TrousseDaemon({ stateDir, hub: { hubUrl: `http://127.0.0.1:${hub.server.port}`, machineId: "remote-one" as never, token: paired!.bearerToken, cachePath: storeRoot }, engineContext: { storeRoot, stateDir, machineId: "remote-one", targets: [] } });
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


});
