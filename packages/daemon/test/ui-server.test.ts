import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir, chmod, stat, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { computeStoreRevision, PROXY_TOKEN_HEADER, snapshotPath } from "@trousse/core";
import { recoverPendingUiTransactions, startLocalUiServer } from "../src/ui-server";

const makeAdoptionFixture = async (dir: string, withInlineCredentials = false, targetId = "cursor") => {
  const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state");
  const config = path.join(dir, "config", ".cursor", "mcp.json"); const skills = path.join(dir, "config", ".cursor", "skills");
  await mkdir(path.join(skills, "fixture-skill"), { recursive: true }); await mkdir(path.dirname(config), { recursive: true });
  await writeFile(path.join(skills, "fixture-skill", "SKILL.md"), "---\nname: fixture-skill\ndescription: Fixture skill.\n---\n# Fixture\n");
  await writeFile(config, JSON.stringify({ mcpServers: { "fixture-mcp": withInlineCredentials
    ? { url: "https://fixture.test/mcp", headers: { Authorization: "Bearer inline-fixture-token" } }
    : { command: "node", args: ["fixture-mcp"] } } }));
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: "test", sync: { mode: "folder", storePath: storeRoot }, targets: { [targetId]: { adapter: "cursor", config, skills } } }));
  return { storeRoot, stateDir, skills };
};

const browserHeaders = (origin: string, cookie: string, csrf?: string): Record<string, string> => ({
  cookie, origin, referer: `${origin}/`, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors",
  ...(csrf ? { "x-csrf-token": csrf } : {}),
});

const establishUiSession = async (origin: string) => {
  const response = await fetch(`${origin}/api/auth/me`); const auth = await response.json() as { csrfToken: string };
  return { csrfToken: auth.csrfToken, cookie: response.headers.get("set-cookie")!.split(";")[0]! };
};

describe("local UI server", () => {
  test("first-run eligibility follows saved local and shared config, independent of discovery", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-onboarding-"));
    const storeRoot = path.join(dir, "store");
    const stateDir = path.join(dir, "state");
    const shared = path.join(storeRoot, "shared", "config.json");
    const local = path.join(storeRoot, "machines", "laptop", "config.json");
    const config = path.join(dir, "native", "config.toml");
    const skills = path.join(dir, "native", "skills");
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "laptop", port: 0 });
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      await mkdir(path.dirname(shared), { recursive: true });
      await mkdir(path.dirname(local), { recursive: true });
      await mkdir(skills, { recursive: true });
      await writeFile(path.join(stateDir, "machine.json"), JSON.stringify({
        machine: "laptop", sync: { mode: "folder", storePath: storeRoot }, targets: { codex: { adapter: "codex", config, skills } },
      }));
      const session = await fetch(`${origin}/api/auth/me`);
      const { csrfToken } = await session.json() as { csrfToken: string };
      const cookie = session.headers.get("set-cookie")!.split(";")[0]!;
      const inventory = async () => {
        const response = await fetch(`${origin}/api/inventory`, { headers: { cookie } });
        expect(response.status).toBe(200);
        return await response.json() as { onboardingNeeded: boolean; onboardingWorkspace: string; adoptionMachine: string };
      };
      const fresh = await inventory();
      expect(fresh.onboardingNeeded).toBe(true);
      expect(fresh.adoptionMachine).toBe("laptop");
      await writeFile(local, JSON.stringify({ mcps: { local: { command: "local-tool" } } }));
      expect(await inventory()).toMatchObject({ onboardingNeeded: false, onboardingWorkspace: fresh.onboardingWorkspace });
      await writeFile(config, '[mcp_servers.new-tool]\ncommand = "new-tool"\n');
      const discovery = await fetch(`${origin}/api/discover`, { method: "POST", headers: { cookie, origin, "x-csrf-token": csrfToken } });
      expect(discovery.status).toBe(200);
      expect(await discovery.json()).toMatchObject({ mcps: [{ id: "new-tool", adopted: false }] });
      expect((await inventory()).onboardingNeeded).toBe(false);
      await writeFile(local, "{}");
      await writeFile(shared, JSON.stringify({ mcps: { shared: { command: "shared-tool" } } }));
      expect(await inventory()).toMatchObject({ onboardingNeeded: false, onboardingWorkspace: fresh.onboardingWorkspace });
    } finally {
      await server.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("redacts inline credentials, preserves redacted edits, and routes encoded machine scopes", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-redaction-")); const storeRoot = path.join(dir, "store"); await mkdir(path.join(storeRoot, "shared"), { recursive: true });
    const manifestPath = path.join(storeRoot, "shared", "config.json"); const source = { mcps: { private: { url: "https://example.test/mcp", headers: { Authorization: "Bearer inline-secret", "X-Mode": "safe" }, env: { API_SECRET: "env-secret", MODE: "safe" }, args: ["--token", "argv-secret", "--mode=safe"] }, overridden: { url: "https://example.test/mcp?api_key=url-secret", overrides: { codex: { args: ["--api-key=override-secret"] } } }, genericquery: { url: "https://example.test/mcp?x=ghp_abcdefghijklmno1234567890", args: ["--client-secret", "abc", "--mode=safe"], overrides: { codex: { oauth: { resource: "https://example.test/resource?access_token=resource-secret" } } } } } };
    await writeFile(manifestPath, JSON.stringify(source));
    const server = await startLocalUiServer({ storeRoot, stateDir: path.join(dir, "state"), machineId: "test", port: 0, webAssets: { "/index.html": { contentType: "text/html", base64: "", cacheControl: "no-cache" } } }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const inventoryResponse = await fetch(`${origin}/api/inventory`, { headers: { cookie } }); const inventory = await inventoryResponse.json() as { revision: string; scopes: { shared: unknown } };
      const printed = JSON.stringify(inventory); expect(printed).not.toContain("inline-secret"); expect(printed).not.toContain("env-secret"); expect(printed).not.toContain("argv-secret"); expect(printed).not.toContain("url-secret"); expect(printed).not.toContain("override-secret"); expect(printed).not.toContain("abcdefghijklmno"); expect(printed).not.toContain("resource-secret"); expect(printed).toContain("<redacted>"); expect(printed).toContain("safe");
      const update = await fetch(`${origin}/api/scopes/shared`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ manifest: inventory.scopes.shared, expectedRevision: inventory.revision }) }); if (update.status !== 200) throw new Error(`redacted round-trip failed (${update.status}): ${await update.text()}`); expect(update.status).toBe(200);
      const stored = await readFile(manifestPath, "utf8"); expect(stored).toContain("inline-secret"); expect(stored).toContain("env-secret");
      expect(stored).toContain("argv-secret"); expect(stored).toContain("url-secret"); expect(stored).toContain("override-secret"); expect(stored).toContain("abcdefghijklmno"); expect(stored).toContain("resource-secret"); expect(stored).toContain("abc");
      const edited = structuredClone(inventory.scopes.shared) as { mcps: Record<string, { args?: string[] }> };
      edited.mcps.genericquery!.args![2] = "--mode=edited";
      const latestRevision = (await (await fetch(`${origin}/api/inventory`, { headers: { cookie } })).json() as { revision: string }).revision;
      const editedResponse = await fetch(`${origin}/api/scopes/shared`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ manifest: edited, expectedRevision: latestRevision }) });
      expect(editedResponse.status).toBe(200); const editedStored = await readFile(manifestPath, "utf8"); expect(editedStored).toContain("--client-secret"); expect(editedStored).toContain("--mode=edited"); expect(editedStored).toContain("abc");
      const rejected = await fetch(`${origin}/api/scopes/shared`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ manifest: { mcps: { leaked: { url: "https://example.test/mcp", headers: { Authorization: "Bearer new-secret" } } } }, expectedRevision: (await (await fetch(`${origin}/api/inventory`, { headers: { cookie } })).json() as { revision: string }).revision }) }); expect(rejected.status).toBe(400); expect(await rejected.text()).not.toContain("new-secret");
      const exported = await fetch(`${origin}/api/bundle/export`, { headers: { cookie } }); const bundle = await exported.json() as { files: { path: string; data: string }[] }; const exportedShared = JSON.parse(Buffer.from(bundle.files.find(file => file.path === "shared/config.json")!.data, "base64").toString()); expect(JSON.stringify(exportedShared)).not.toContain("abcdefghijklmno"); expect(JSON.stringify(exportedShared)).not.toContain("resource-secret");
      const imported = await fetch(`${origin}/api/bundle/import`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ bundle, overwrite: true }) }); if (imported.status !== 200) throw new Error(`sanitized bundle import failed (${imported.status}): ${await imported.text()}`); expect(imported.status).toBe(200);
      const badBundle = structuredClone(bundle); const sharedFile = badBundle.files.find(file => file.path === "shared/config.json")!; const leaked = JSON.parse(Buffer.from(sharedFile.data, "base64").toString()); leaked.mcps.genericquery.overrides.codex.oauth.resource = "https://example.test/resource?access_token=import-secret"; sharedFile.data = Buffer.from(JSON.stringify(leaked)).toString("base64");
      const importedBad = await fetch(`${origin}/api/bundle/import`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ bundle: badBundle }) }); expect(importedBad.status).toBe(400);
      const encodedScope = await fetch(`${origin}/api/scopes/machine%3Alaptop`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ manifest: {}, expectedRevision: (await (await fetch(`${origin}/api/inventory`, { headers: { cookie } })).json() as { revision: string }).revision }) }); expect(encodedScope.status).toBe(200);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("issues a loopback session, enforces CSRF, serves inventory and static assets", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-"));
    const server = await startLocalUiServer({ storeRoot: path.join(dir, "store"), stateDir: path.join(dir, "state"), machineId: "test", port: 0, webAssets: { "/index.html": { contentType: "text/html; charset=utf-8", base64: Buffer.from("<!doctype html><title>test</title>").toString("base64"), cacheControl: "no-cache" } } });
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      const me = await fetch(`${origin}/api/auth/me`); const auth = await me.json() as { csrfToken: string; mode: string };
      expect(me.status).toBe(200); expect(auth.mode).toBe("local"); expect(me.headers.get("x-trousse-csrf")).toBe(auth.csrfToken);
      const cookie = me.headers.get("set-cookie")!.split(";")[0]!;
      const unauth = await fetch(`${origin}/api/inventory`); expect(unauth.status).toBe(401);
      const inventory = await fetch(`${origin}/api/inventory`, { headers: { cookie } }); expect(inventory.status).toBe(200);
      const body = await inventory.json() as { revision: string; mode: string }; expect(body.mode).toBe("folder");
      const denied = await fetch(`${origin}/api/discover`, { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: "{}" });
      expect(denied.status).toBe(403); expect((await denied.json() as { code: string }).code).toBe("csrf_mismatch");
      const write = await fetch(`${origin}/api/scopes/shared`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ manifest: { skills: {} }, expectedRevision: body.revision }) });
      expect(write.status).toBe(200);
      const conflict = await fetch(`${origin}/api/scopes/shared`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ manifest: {}, expectedRevision: body.revision }) });
      expect(conflict.status).toBe(409);
      const setSecret = await fetch(`${origin}/api/vault/secrets`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ name: "API_KEY", value: "never-return-this" }) });
      expect(setSecret.status).toBe(200); expect(await setSecret.text()).not.toContain("never-return-this");
      const vault = await fetch(`${origin}/api/vault/status`, { headers: { cookie } }); expect((await vault.json() as { secrets: { name: string }[] }).secrets.map(x => x.name)).toContain("API_KEY");
      const bundle = await fetch(`${origin}/api/bundle/export`, { headers: { cookie } }); expect(bundle.status).toBe(200); const document = await bundle.json();
      const imported = await fetch(`${origin}/api/bundle/import`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ bundle: document, overwrite: true }) }); expect(imported.status).toBe(200);
      const asset = await fetch(`${origin}/index.html`); expect(asset.status).toBe(200); expect(asset.headers.get("content-type")).toContain("text/html");
      const stream = await fetch(`${origin}/api/events`, { headers: { cookie } }); expect(stream.headers.get("content-type")).toContain("text/event-stream"); await stream.body?.cancel();
      const logout = await fetch(`${origin}/api/auth/logout`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken } }); expect(logout.status).toBe(200);
      expect(await computeStoreRevision(path.join(dir, "store"), "test")).not.toBe("empty");
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("serves browser-originated inventory, events, and discovery concurrently", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-browser-overlap-")); const { storeRoot, stateDir } = await makeAdoptionFixture(dir);
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const session = await establishUiSession(origin); const headers = browserHeaders(origin, session.cookie, session.csrfToken);
      const requests: number[][] = [];
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const [inventory, events, discovery] = await Promise.all([
          fetch(`${origin}/api/inventory`, { headers }),
          fetch(`${origin}/api/events`, { headers }),
          fetch(`${origin}/api/discover`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" }),
        ]);
        if (events.body) await events.body.cancel();
        requests.push([inventory.status, events.status, discovery.status]);
      }
      expect(requests.flat()).toEqual(Array(18).fill(200));
      const foreignOrigin = await fetch(`${origin}/api/discover`, { method: "POST", headers: { ...browserHeaders("http://attacker.test", session.cookie, session.csrfToken), "content-type": "application/json" }, body: "{}" });
      expect(foreignOrigin.status).toBe(403);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("adopts skills and MCPs into This machine and Shared through one scoped transaction", async () => {
    for (const scope of ["machine:test", "shared"] as const) {
      const dir = await mkdtemp(path.join(os.tmpdir(), `trousse-ui-adopt-${scope === "shared" ? "shared" : "machine"}-`));
      const targetId = scope === "shared" ? `T3-Antigravity-${"a".repeat(64)}` : "cursor";
      const { storeRoot, stateDir } = await makeAdoptionFixture(dir, false, targetId);
      const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
      try {
        const session = await establishUiSession(origin); const headers = { ...browserHeaders(origin, session.cookie, session.csrfToken), "content-type": "application/json" };
        const discovery = await fetch(`${origin}/api/discover`, { method: "POST", headers, body: "{}" });
        expect(discovery.status).toBe(200);
        const items = [
          { id: "fixture-skill", kind: "skill", harness: "cursor", targetId, scope },
          { id: "fixture-mcp", kind: "mcp", harness: "cursor", ...(targetId === "cursor" ? {} : { targetId }), scope },
        ];
        const adopt = () => fetch(`${origin}/api/adopt`, { method: "POST", headers, body: JSON.stringify({ items }) });
        const adopted = await adopt();
        expect(adopted.status).toBe(200);
        expect(await adopted.json()).toEqual({ adopted: [`${targetId}/fixture-mcp`, `${targetId}/fixture-skill`], skipped: [] });
        const repeated = await adopt();
        expect(repeated.status).toBe(200);
        expect(await repeated.json()).toMatchObject({ adopted: [] });
        const refreshes = await Promise.all([fetch(`${origin}/api/inventory`, { headers }), fetch(`${origin}/api/inventory`, { headers })]);
        expect(refreshes.map(response => response.status)).toEqual([200, 200]);
        const layer = scope === "shared" ? path.join(storeRoot, "shared") : path.join(storeRoot, "machines", "test");
        const manifest = JSON.parse(await readFile(path.join(layer, "config.json"), "utf8")) as { skills: Record<string, unknown>; mcps: Record<string, unknown> };
        expect(manifest.skills["fixture-skill"]).toBeDefined(); expect(manifest.mcps["fixture-mcp"]).toBeDefined();
        expect(await readFile(path.join(layer, "skills", "fixture-skill", "SKILL.md"), "utf8")).toContain("# Fixture");
        const ownership = JSON.parse(await readFile(path.join(stateDir, "ownership.json"), "utf8")) as { entries: { id: string }[] };
        expect(ownership.entries.map(entry => entry.id).sort()).toEqual(["fixture-mcp", "fixture-skill"]);
      } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
    }
  }, 30_000);

  test("discovers against the recovered store before scanning native items", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-discovery-recovery-"));
    const { storeRoot, stateDir } = await makeAdoptionFixture(dir);
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 });
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      const session = await establishUiSession(origin);
      const manifestPath = path.join(storeRoot, "shared", "config.json");
      const treePath = path.join(storeRoot, "shared", "skills", "fixture-skill");
      await mkdir(path.dirname(manifestPath), { recursive: true });
      await writeFile(manifestPath, JSON.stringify({ skills: { "fixture-skill": { enabled: true } } }));
      const journal = path.join(stateDir, "ui-tx", "0123456789abcdef01234567.json");
      await writeFile(journal, JSON.stringify({ treePath, tree: null, manifestPath, manifest: null }));
      const response = await fetch(`${origin}/api/discover`, {
        method: "POST", headers: browserHeaders(origin, session.cookie, session.csrfToken), body: "{}",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ skills: [{ id: "fixture-skill", adopted: false }] });
      expect(await Bun.file(journal).exists()).toBe(false);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  });

  test("rejects invalid adoption IDs and targets without creating store or journal files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-adopt-invalid-")); const { storeRoot, stateDir } = await makeAdoptionFixture(dir);
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const session = await establishUiSession(origin);
      const headers = { ...browserHeaders(origin, session.cookie, session.csrfToken), "content-type": "application/json" };
      const item = { id: "fixture-skill", kind: "skill", harness: "cursor", scope: "shared" };
      for (const invalid of [
        { ...item, id: undefined }, { ...item, id: 123 }, { ...item, harness: "../cursor" },
        { ...item, targetId: 123 }, { ...item, scope: "machine:other" },
      ]) {
        const response = await fetch(`${origin}/api/adopt`, { method: "POST", headers, body: JSON.stringify({ items: [item, invalid] }) });
        expect(response.status).toBe(400);
      }
      expect(await Bun.file(path.join(storeRoot, "shared", "config.json")).exists()).toBe(false);
      expect((await readdir(stateDir)).sort()).toEqual(["machine.json", "ui-tx"]);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("rejects later inline credentials without partially adopting earlier groups", async () => {
    for (const scope of ["machine:test", "shared"] as const) {
      const dir = await mkdtemp(path.join(os.tmpdir(), `trousse-ui-adopt-inline-${scope === "shared" ? "shared" : "machine"}-`));
      const { storeRoot, stateDir } = await makeAdoptionFixture(dir, true);
      const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
      try {
        const session = await establishUiSession(origin); const headers = { ...browserHeaders(origin, session.cookie, session.csrfToken), "content-type": "application/json" };
        const response = await fetch(`${origin}/api/adopt`, { method: "POST", headers, body: JSON.stringify({ items: [
          { id: "fixture-skill", kind: "skill", harness: "cursor", targetId: "cursor", scope },
          { id: "fixture-mcp", kind: "mcp", harness: "cursor", targetId: "cursor", scope },
        ] }) });
        expect(response.status).toBe(400); expect(await response.json()).toMatchObject({ code: "inline_credentials" });
        const layer = scope === "shared" ? path.join(storeRoot, "shared") : path.join(storeRoot, "machines", "test");
        expect(await Bun.file(path.join(layer, "config.json")).exists()).toBe(false);
        expect(await Bun.file(path.join(layer, "skills", "fixture-skill", "SKILL.md")).exists()).toBe(false);
        expect(await Bun.file(path.join(stateDir, "ownership.json")).exists()).toBe(false);
      } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
    }
  }, 30_000);

  test("leaves earlier adoption groups untouched when a later scope fails its store boundary check", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-adopt-rollback-")); const { storeRoot, stateDir } = await makeAdoptionFixture(dir);
    const externalManifest = path.join(dir, "external-config.json"); await writeFile(externalManifest, "{}");
    await mkdir(path.join(storeRoot, "shared"), { recursive: true }); await symlink(externalManifest, path.join(storeRoot, "shared", "config.json"));
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const session = await establishUiSession(origin); const headers = { ...browserHeaders(origin, session.cookie, session.csrfToken), "content-type": "application/json" };
      const response = await fetch(`${origin}/api/adopt`, { method: "POST", headers, body: JSON.stringify({ items: [
        { id: "fixture-skill", kind: "skill", harness: "cursor", targetId: "cursor", scope: "machine:test" },
        { id: "fixture-mcp", kind: "mcp", harness: "cursor", targetId: "cursor", scope: "shared" },
      ] }) });
      expect(response.status).toBe(400); expect(await response.json()).toMatchObject({ code: "request_failed" });
      expect(await Bun.file(path.join(storeRoot, "machines", "test", "skills", "fixture-skill", "SKILL.md")).exists()).toBe(false);
      expect(await Bun.file(path.join(storeRoot, "machines", "test", "config.json")).exists()).toBe(false);
      expect(await Bun.file(path.join(stateDir, "ownership.json")).exists()).toBe(false);
      expect(await readFile(externalManifest, "utf8")).toBe("{}");
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);


  test("registers and names folder machine scopes without changing IDs or applying to scope-only machines", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-machines-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state");
    const localScope = path.join(storeRoot, "machines", "default");
    const localManifest = path.join(localScope, "config.json");
    const manifestBytes = '{ "skills": {}, "mcps": {} }\n';
    await mkdir(localScope, { recursive: true });
    await writeFile(localManifest, manifestBytes);
    await mkdir(path.join(storeRoot, "machines", "z-existing"), { recursive: true });
    const unreadableScope = path.join(storeRoot, "machines", "bad-scope");
    await mkdir(unreadableScope, { recursive: true });
    await writeFile(path.join(unreadableScope, "config.json"), "{");
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "default", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const headers = { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" };
      const inventory = await (await fetch(`${origin}/api/inventory`, { headers: { cookie } })).json() as { revision: string; localMachine: string; machines: { id: string; name: string; kind: string; online: boolean; drifted: boolean }[]; scopes: { machines: Record<string, unknown> } };
      expect(inventory.localMachine).toBe("default"); expect(inventory.machines).toContainEqual({ id: "default", name: "default", kind: "local", online: true, drifted: false });

      const localName = await fetch(`${origin}/api/machines/default/name`, { method: "PUT", headers, body: JSON.stringify({ displayName: "Ethan’s workstation", expectedRevision: inventory.revision }) });
      expect(localName.status).toBe(200);
      expect(await readFile(localManifest, "utf8")).toBe(manifestBytes);
      expect(JSON.parse(await readFile(path.join(localScope, "machine-name.json"), "utf8"))).toEqual({ displayName: "Ethan’s workstation" });

      const namedInventory = await (await fetch(`${origin}/api/inventory`, { headers: { cookie } })).json() as typeof inventory;
      expect(namedInventory.machines.find(machine => machine.id === "default")?.name).toBe("Ethan’s workstation");
      const reserved = await fetch(`${origin}/api/machines`, { method: "POST", headers, body: JSON.stringify({ id: "con", displayName: "Reserved", expectedRevision: namedInventory.revision }) });
      expect(reserved.status).toBe(400);
      const added = await fetch(`${origin}/api/machines`, { method: "POST", headers, body: JSON.stringify({ id: "scope-laptop", displayName: "Studio laptop", expectedRevision: namedInventory.revision }) });
      expect(added.status).toBe(200);
      const withScope = await (await fetch(`${origin}/api/inventory`, { headers: { cookie } })).json() as typeof inventory;
      expect(withScope.machines.map(machine => machine.id)).toEqual(["default", "scope-laptop", "z-existing"]);
      expect(withScope.machines.find(machine => machine.id === "scope-laptop")).toEqual({ id: "scope-laptop", name: "Studio laptop", kind: "scope", online: false, drifted: false });
      expect(withScope.scopes.machines["scope-laptop"]).toEqual({});
      expect((await fetch(`${origin}/api/plan`, { method: "POST", headers, body: JSON.stringify({ machineId: "scope-laptop" }) })).status).toBe(409);
      expect((await fetch(`${origin}/api/apply`, { method: "POST", headers, body: JSON.stringify({ machineId: "scope-laptop" }) })).status).toBe(409);
      expect((await fetch(`${origin}/api/history?machineId=scope-laptop`, { headers: { cookie } })).status).toBe(409);

      const missing = await fetch(`${origin}/api/machines/not-registered/name`, { method: "PUT", headers, body: JSON.stringify({ displayName: "Ghost", expectedRevision: withScope.revision }) });
      expect(missing.status).toBe(404);
      expect(await readdir(path.join(storeRoot, "machines"))).not.toContain("not-registered");

      const stale = await fetch(`${origin}/api/machines/default/name`, { method: "PUT", headers, body: JSON.stringify({ displayName: "Stale edit", expectedRevision: namedInventory.revision }) });
      expect(stale.status).toBe(409);
      expect(JSON.parse(await readFile(path.join(localScope, "machine-name.json"), "utf8")).displayName).toBe("Ethan’s workstation");
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("serves effective config and safely remaps an existing local target", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-targets-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state"); const configDir = path.join(dir, "home");
    const targetId = `t3-antigravity-${"a".repeat(64)}`;
    const oldConfig = path.join(dir, "old", "config.toml"); const oldSkills = path.join(dir, "old", "skills"); const nextConfig = path.join(dir, "new", "config.toml");
    await mkdir(stateDir, { recursive: true }); await mkdir(configDir, { recursive: true }); await writeFile(path.join(configDir, ".claude.json"), "{}");
    await writeFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: "test", sync: { mode: "folder", storePath: storeRoot }, targets: { [targetId]: { adapter: "antigravity", config: oldConfig, skills: oldSkills } } }));
    await mkdir(path.join(storeRoot, "shared"), { recursive: true }); await writeFile(path.join(storeRoot, "shared", "config.json"), JSON.stringify({ skills: { example: { enabled: true } } }));
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", homeDir: configDir, env: { PATH: "" }, port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const expectedMapping = { adapter: "antigravity", config: oldConfig, skills: oldSkills };
      const denied = await fetch(`${origin}/api/targets/${targetId}`, { method: "PUT", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ config: nextConfig, expectedMapping }) }); expect(denied.status).toBe(403);
      const invalid = await fetch(`${origin}/api/targets/${targetId}`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ config: "relative/config.toml", expectedMapping }) }); expect(invalid.status).toBe(400);
      const remapped = await fetch(`${origin}/api/targets/${targetId}`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ config: nextConfig, expectedMapping }) }); expect(remapped.status).toBe(200); expect(await remapped.json()).toMatchObject({ targetId, remapped: true });
      const stale = await fetch(`${origin}/api/targets/${targetId}`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ skills: path.join(dir, "stale"), expectedMapping }) });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: "target_mapping_changed" });
      const saved = JSON.parse(await readFile(path.join(stateDir, "machine.json"), "utf8")) as { targets: Record<string, { adapter: string; config: string; skills: string }> };
      expect(saved.targets[targetId]).toEqual({ adapter: "antigravity", config: nextConfig, skills: oldSkills });
      const refreshed = await fetch(`${origin}/api/targets/refresh`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: "{}" }); expect(refreshed.status).toBe(200); expect(await refreshed.json()).toMatchObject({ added: [{ id: "claude-code", config: path.join(configDir, ".claude.json") }] });
      const afterRefresh = JSON.parse(await readFile(path.join(stateDir, "machine.json"), "utf8")) as { targets: Record<string, { adapter: string; config: string; skills: string }> };
      expect(afterRefresh.targets[targetId]).toEqual(saved.targets[targetId]);
      expect(afterRefresh.targets["claude-code"]?.config).toBe(path.join(configDir, ".claude.json"));
      const discoveredClaude = afterRefresh.targets["claude-code"]!;
      const { "claude-code": _discarded, ...otherTargets } = afterRefresh.targets;
      const aliased = { ...afterRefresh, targets: { ...otherTargets, "claude-work": discoveredClaude } };
      await writeFile(path.join(stateDir, "machine.json"), JSON.stringify(aliased));
      const duplicateRefresh = await fetch(`${origin}/api/targets/refresh`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: "{}" });
      expect(duplicateRefresh.status).toBe(200);
      expect(await duplicateRefresh.json()).toEqual({ added: [] });
      expect(await readFile(path.join(stateDir, "machine.json"), "utf8")).toBe(JSON.stringify(aliased));
      await mkdir(path.join(storeRoot, "machines", "test"), { recursive: true }); await writeFile(path.join(storeRoot, "machines", "test", "config.json"), JSON.stringify({ mcps: { hidden: { url: "https://example.test/mcp?token=effective-secret" } } }));
      const effective = await fetch(`${origin}/api/effective?machineId=other`, { headers: { cookie } }); expect(effective.status).toBe(400);
      const bundle = await fetch(`${origin}/api/bundle/export?includeMachines=false`, { headers: { cookie } }); const document = await bundle.json() as { files: { path: string }[] };
      expect(document.files.some(file => file.path.startsWith("machines/"))).toBe(false); expect(document.files.some(file => file.path.startsWith("shared/"))).toBe(true);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("local force apply requires a current digest and history reflects rollback", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-history-"));
    const storeRoot = path.join(dir, "store");
    const stateDir = path.join(dir, "state");
    const configDir = path.join(dir, "home");
    await mkdir(configDir);
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", homeDir: configDir, env: { PATH: "" }, port: 0 });
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`);
      const { csrfToken } = await authResponse.json() as { csrfToken: string };
      const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const post = (route: string, body: unknown) => fetch(`${origin}/api/${route}`, {
        method: "POST", headers: { cookie, origin, "x-csrf-token": csrfToken, "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const plan = await post("plan", {});
      expect(plan.status).toBe(200);
      const { planDigest } = await plan.json() as { planDigest: string };
      expect((await post("apply", { force: true })).status).toBe(400);
      const stale = await post("apply", { force: true, expectedPlanDigest: "f".repeat(64) });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: "plan_digest_mismatch" });
      expect((await post("apply", { machineId: "wrong", force: true, expectedPlanDigest: planDigest })).status).toBe(409);
      const applied = await post("apply", { force: true, expectedPlanDigest: planDigest });
      expect(applied.status).toBe(200);
      const { id } = await applied.json() as { id: string };
      const history = async () => (await fetch(`${origin}/api/history`, { headers: { cookie } })).json();
      expect(await history()).toMatchObject({ applications: [{ id, canRollback: true, status: "applied" }] });
      const journalPath = path.join(stateDir, "backups", `${id}.json`);
      const journal = JSON.parse(await readFile(journalPath, "utf8"));
      await writeFile(journalPath, JSON.stringify({ ...journal, status: "rolling-back" }));
      const refresh = await post("targets/refresh", {});
      expect(refresh.status).toBe(409);
      expect(await refresh.json()).toMatchObject({ code: "interrupted_application" });
      const blocked = await post("apply", { force: true, expectedPlanDigest: planDigest });
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({ code: "interrupted_application" });
      expect(await history()).toMatchObject({ applications: [{ id, canRollback: true, status: "rolling-back" }] });
      expect((await post("rollback", { applicationId: id, machineId: "wrong" })).status).toBe(409);
      expect((await post("rollback", { applicationId: id })).status).toBe(200);
      expect(await history()).toMatchObject({ applications: [{ id, canRollback: false, status: "rolled-back" }] });
      const verify = await post("verify", {});
      expect(await verify.json()).toMatchObject({ ok: true, results: [] });
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  });

  test("doctor and verify web routes omit notices for a stale target whose CLI is unavailable", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-stale-target-"));
    const stateDir = path.join(dir, "state");
    const storeRoot = path.join(dir, "store");
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "machine.json"), JSON.stringify({
      machine: "test", sync: { mode: "folder", storePath: storeRoot },
      targets: { codex: { adapter: "codex", config: path.join(dir, "stale", "config.toml"), skills: path.join(dir, "stale", "skills") } },
    }));
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", homeDir: path.join(dir, "machine-home"), env: { HOME: path.join(dir, "daemon-home"), PATH: "" }, port: 0 });
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`);
      const auth = await authResponse.json() as { csrfToken: string };
      const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const doctor = await fetch(`${origin}/api/doctor`, { headers: { cookie } });
      expect(await doctor.json()).toMatchObject({ diagnostics: [] });
      const verify = await fetch(`${origin}/api/verify`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: "{}" });
      expect(await verify.json()).toEqual({ ok: true, checked: 0, diagnostics: [], results: [] });
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("discovers sources that appeared after the machine was initialized", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-late-target-"));
    const storeRoot = path.join(dir, "store");
    const stateDir = path.join(dir, "state");
    const homeDir = path.join(dir, "home");
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: "test", sync: { mode: "folder", storePath: storeRoot }, targets: {} }));
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", homeDir, env: { PATH: "" }, port: 0 });
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`);
      const auth = await authResponse.json() as { csrfToken: string };
      const headers = { cookie: authResponse.headers.get("set-cookie")!.split(";")[0]!, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" };
      const mcp = path.join(homeDir, ".cursor", "mcp.json");
      await mkdir(path.dirname(mcp), { recursive: true });
      await writeFile(mcp, JSON.stringify({ mcpServers: { example: { command: "example", args: [] } } }));
      const discover = await fetch(`${origin}/api/discover`, { method: "POST", headers, body: "{}" });
      const discovery = await discover.json() as { mcps: { id: string; targetId: string }[] };
      expect(discovery.mcps).toContainEqual(expect.objectContaining({ id: "example", targetId: "cursor" }));
      const adopted = await fetch(`${origin}/api/adopt`, { method: "POST", headers, body: JSON.stringify({
        items: [{ id: "example", kind: "mcp", harness: "cursor", scope: "shared" }],
      }) });
      expect(adopted.status).toBe(200);
      expect(await adopted.json()).toMatchObject({ adopted: ["cursor/example"] });
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("discovers and adopts Grok Build beside Cursor through the UI API", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-grok-"));
    const home = path.join(dir, "home");
    const storeRoot = path.join(dir, "store");
    const stateDir = path.join(dir, "state");
    const grokHome = path.join(home, ".grok");
    const grokConfig = path.join(grokHome, "config.toml");
    const grokSkills = path.join(grokHome, "skills");
    const cursorConfig = path.join(home, ".cursor", "mcp.json");
    const cursorSkills = path.join(home, ".cursor", "skills");
    await mkdir(stateDir, { recursive: true });
    await mkdir(path.join(storeRoot, "shared"), { recursive: true });
    await mkdir(path.join(storeRoot, "machines", "test"), { recursive: true });
    await writeFile(path.join(storeRoot, "shared", "config.json"), "{}\n");
    await writeFile(path.join(storeRoot, "machines", "test", "config.json"), "{}\n");
    await mkdir(path.join(grokSkills, "grok_guide"), { recursive: true });
    await mkdir(path.dirname(cursorConfig), { recursive: true });
    await writeFile(grokConfig, [
      '[mcp_servers.grok_demo]\ncommand = "node"',
      `[mcp_servers.managed_proxy]\nurl = "http://127.0.0.1:40142/mcp/grok/managed_proxy"\nheaders = { ${PROXY_TOKEN_HEADER} = "synthetic-proxy-token" }`,
      '[mcp_servers.managed_exec]\ncommand = "trousse"\nargs = ["exec", "managed_exec", "--trousse-managed", "--adapter", "grok"]\n',
    ].join("\n\n"));
    await writeFile(path.join(grokSkills, "grok_guide", "SKILL.md"), "---\nname: grok_guide\ndescription: Grok fixture skill.\n---\n# Guide\n");
    await writeFile(cursorConfig, '{"mcpServers":{"cursor_demo":{"command":"node","args":["cursor.js"]}}}\n');
    await writeFile(path.join(stateDir, "machine.json"), JSON.stringify({
      machine: "test",
      sync: { mode: "folder", storePath: storeRoot },
      targets: {
        grok: { adapter: "grok", config: grokConfig, skills: grokSkills },
        cursor: { adapter: "cursor", config: cursorConfig, skills: cursorSkills },
      },
    }));
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 });
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`);
      const auth = await authResponse.json() as { csrfToken: string };
      const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const discoveredResponse = await fetch(`${origin}/api/discover`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: "{}" });
      expect(discoveredResponse.status).toBe(200);
      const discovered = await discoveredResponse.json() as { harnesses: { id: string; name: string }[]; skills: { id: string; harness: string; targetId: string }[]; mcps: { id: string; harness: string; targetId: string }[] };
      expect(discovered.harnesses.map((harness) => [harness.id, harness.name])).toContainEqual(["grok", "Grok Build"]);
      expect(discovered.harnesses.map((harness) => harness.id).sort()).toEqual(["cursor", "grok"]);
      expect(discovered.skills).toContainEqual(expect.objectContaining({ id: "grok_guide", harness: "grok", targetId: "grok" }));
      expect(discovered.mcps).toContainEqual(expect.objectContaining({ id: "grok_demo", harness: "grok", targetId: "grok" }));
      expect(discovered.mcps.map((item) => item.id).sort()).toEqual(["cursor_demo", "grok_demo"]);
      expect(JSON.stringify(discovered)).not.toContain("fixture");
      const items = [
        { id: "grok_guide", kind: "skill", harness: "grok", targetId: "grok", scope: "shared" },
        { id: "grok_demo", kind: "mcp", harness: "grok", targetId: "grok", scope: "shared" },
      ];
      const adopt = () => fetch(`${origin}/api/adopt`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ items }) });
      await writeFile(grokConfig, '[mcp_servers.grok_demo]\nurl = "https://example.invalid/mcp"\nheaders = { Authorization = "synthetic" }\n');
      const rejected = await adopt();
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ code: "inline_credentials" });
      expect(await readFile(path.join(storeRoot, "shared", "config.json"), "utf8")).toBe("{}\n");
      await expect(readFile(path.join(storeRoot, "shared", "skills", "grok_guide", "SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(path.join(stateDir, "ownership.json"))).rejects.toMatchObject({ code: "ENOENT" });

      await writeFile(grokConfig, '[mcp_servers.grok_demo]\ncommand = "node"\n');
      const adoptedResponse = await adopt();
      if (adoptedResponse.status !== 200) throw new Error(JSON.stringify(await adoptedResponse.json()));
      expect(await adoptedResponse.json()).toMatchObject({ adopted: ["grok/grok_demo", "grok/grok_guide"] });
      const manifest = await readFile(path.join(storeRoot, "shared", "config.json"), "utf8");
      expect(manifest).toContain('"grok_demo"');
      expect(manifest).toContain('"grok_guide"');
      expect(manifest).toContain('"grok"');
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("saves and reloads a skill from its configured custom path", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-custom-skill-")); const storeRoot = path.join(dir, "store");
    const server = await startLocalUiServer({ storeRoot, stateDir: path.join(dir, "state"), machineId: "test", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const revision = (await (await fetch(`${origin}/api/inventory`, { headers: { cookie } })).json() as { revision: string }).revision;
      const markdown = "---\nname: sample\ndescription: Sample skill.\n---\n# Sample\n";
      const saved = await fetch(`${origin}/api/scopes/shared/skills/sample`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ spec: { enabled: true, path: "shared/custom/sample" }, markdown, expectedRevision: revision }) });
      expect(saved.status).toBe(200);
      const loaded = await fetch(`${origin}/api/skills/shared/sample`, { headers: { cookie } }); expect(await loaded.json()).toEqual({ skillMd: markdown, files: [] });
      expect(await readFile(path.join(storeRoot, "shared", "custom", "sample", "SKILL.md"), "utf8")).toBe(markdown);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("restores both files when the skill manifest write fails", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-skill-rollback-")); const storeRoot = path.join(dir, "store"); const skillDir = path.join(storeRoot, "shared", "custom", "sample"); await mkdir(skillDir, { recursive: true });
    const priorMarkdown = "---\nname: sample\ndescription: Old skill.\n---\n# Old\n"; const nextMarkdown = "---\nname: sample\ndescription: New skill.\n---\n# New\n";
    const manifestFile = path.join(storeRoot, "shared", "config.json"); const priorManifest = JSON.stringify({ skills: { sample: { enabled: true, path: "shared/custom/sample" } } });
    await writeFile(path.join(skillDir, "SKILL.md"), priorMarkdown); await writeFile(manifestFile, priorManifest);
    let writes = 0;
    const server = await startLocalUiServer({ storeRoot, stateDir: path.join(dir, "state"), machineId: "test", port: 0, writeSkillFile: async (file, data) => { writes += 1; if (writes === 2) throw new Error("injected manifest write failure"); await writeFile(file, data); } }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const revision = (await (await fetch(`${origin}/api/inventory`, { headers: { cookie } })).json() as { revision: string }).revision;
      const failed = await fetch(`${origin}/api/scopes/shared/skills/sample`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ spec: { enabled: true, path: "shared/custom/sample" }, markdown: nextMarkdown, expectedRevision: revision }) });
      expect(failed.status).toBe(400); expect(await readFile(path.join(skillDir, "SKILL.md"), "utf8")).toBe(priorMarkdown); expect(await readFile(manifestFile, "utf8")).toBe(priorManifest); expect(writes).toBe(2);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("recovers the imported skill tree when its manifest write fails", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-import-rollback-")); const storeRoot = path.join(dir, "store"); const source = path.join(dir, "source"); const destination = path.join(storeRoot, "shared", "skills", "sample"); await mkdir(source, { recursive: true }); await mkdir(destination, { recursive: true });
    const priorMarkdown = "---\nname: sample\ndescription: Old skill.\n---\n# Old\n"; const newMarkdown = "---\nname: sample\ndescription: New skill.\n---\n# New\n"; const manifestFile = path.join(storeRoot, "shared", "config.json"); const priorManifest = JSON.stringify({ skills: { sample: { enabled: true } } });
    await writeFile(path.join(source, "SKILL.md"), newMarkdown); await writeFile(path.join(source, "extra.txt"), "new"); await writeFile(path.join(destination, "SKILL.md"), priorMarkdown); await writeFile(path.join(destination, "kept.txt"), "keep"); await writeFile(manifestFile, priorManifest);
    let writes = 0;
    const server = await startLocalUiServer({ storeRoot, stateDir: path.join(dir, "state"), machineId: "test", port: 0, writeSkillFile: async (file, data) => { writes += 1; if (writes === 2) throw new Error("injected manifest write failure"); await writeFile(file, data); } }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const failed = await fetch(`${origin}/api/skills/import-folder`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ scope: "shared", path: source, id: "sample" }) });
      expect(failed.status).toBe(400); expect(await readFile(path.join(destination, "SKILL.md"), "utf8")).toBe(priorMarkdown); expect(await readFile(path.join(destination, "kept.txt"), "utf8")).toBe("keep"); expect(await readFile(manifestFile, "utf8")).toBe(priorManifest); expect(writes).toBe(2);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("recovers an interrupted folder import before the first request", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-journal-recovery-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state"); const treePath = path.join(storeRoot, "shared", "skills", "sample"); const manifestPath = path.join(storeRoot, "shared", "config.json");
    const beforeMarkdown = "---\nname: sample\ndescription: Before.\n---\n# Before\n"; const afterMarkdown = "---\nname: sample\ndescription: After.\n---\n# After\n"; const beforeManifest = JSON.stringify({ skills: { sample: { enabled: true } } });
    await mkdir(treePath, { recursive: true }); await writeFile(path.join(treePath, "SKILL.md"), beforeMarkdown); await chmod(path.join(treePath, "SKILL.md"), 0o640); await writeFile(path.join(treePath, "extra.txt"), "old file"); await mkdir(path.join(treePath, "empty")); await writeFile(manifestPath, beforeManifest);
    const tree = await snapshotPath(treePath); const manifest = await snapshotPath(manifestPath);
    await mkdir(path.join(stateDir, "ui-tx"), { recursive: true }); await writeFile(path.join(treePath, "SKILL.md"), afterMarkdown); await writeFile(manifestPath, JSON.stringify({ skills: { sample: { enabled: false } } }));
    await writeFile(path.join(stateDir, "ui-tx", "0123456789abcdef01234567.json"), JSON.stringify({ treePath, tree, manifestPath, manifest }));
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      expect(await readFile(path.join(treePath, "SKILL.md"), "utf8")).toBe(beforeMarkdown); if (process.platform !== "win32") expect((await stat(path.join(treePath, "SKILL.md"))).mode & 0o777).toBe(0o640); expect(await readFile(path.join(treePath, "extra.txt"), "utf8")).toBe("old file"); expect(await readFile(manifestPath, "utf8")).toBe(beforeManifest); expect(await readdir(path.join(treePath, "empty"))).toEqual([]);
      const loaded = await fetch(`${origin}/api/skills/shared/sample`, { headers: { cookie } }); expect((await loaded.json() as { skillMd: string }).skillMd).toBe(beforeMarkdown);
      expect(await Bun.file(path.join(stateDir, "ui-tx", "0123456789abcdef01234567.json")).exists()).toBe(false);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  });

  test("retains a UI transaction journal when rollback fails", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-journal-failure-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state");
    const treePath = path.join(storeRoot, "shared", "skills", "sample"); const manifestPath = path.join(storeRoot, "shared", "config.json"); const journal = path.join(stateDir, "ui-tx", "abcdef0123456789abcdef01.json");
    await mkdir(path.dirname(treePath), { recursive: true }); await mkdir(path.dirname(journal), { recursive: true }); await writeFile(manifestPath, "{}");
    await writeFile(journal, JSON.stringify({ treePath, tree: { kind: "dir", files: {}, dirs: ["../escape"] }, manifestPath, manifest: await snapshotPath(manifestPath) }));
    try { await expect(recoverPendingUiTransactions(stateDir, storeRoot)).rejects.toThrow(); expect(await Bun.file(journal).exists()).toBe(true); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("queues local skill reads, inventory refreshes, and planning behind a skill save", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-skill-read-lock-")); const { storeRoot, stateDir } = await makeAdoptionFixture(dir); let signalWrite!: () => void; let releaseWrite!: () => void;
    const writeStarted = new Promise<void>(resolve => { signalWrite = resolve; }); const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; }); let first = true;
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0, writeSkillFile: async (file, data) => { if (first) { first = false; signalWrite(); await writeGate; } await writeFile(file, data); } }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const revision = (await (await fetch(`${origin}/api/inventory`, { headers: { cookie } })).json() as { revision: string }).revision; const markdown = "---\nname: sample\ndescription: New.\n---\n# New\n";
      const put = fetch(`${origin}/api/scopes/shared/skills/sample`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ spec: { enabled: true }, markdown, expectedRevision: revision }) });
      await writeStarted;
      let completed = 0;
      const headers = browserHeaders(origin, cookie, auth.csrfToken);
      const pending = [
        fetch(`${origin}/api/skills/shared/sample`, { headers }),
        fetch(`${origin}/api/inventory`, { headers }),
        fetch(`${origin}/api/inventory`, { headers }),
        fetch(`${origin}/api/plan`, { method: "POST", headers }),
      ].map(request => request.then(response => { completed += 1; return response; }));
      await Bun.sleep(25); expect(completed).toBe(0);
      releaseWrite(); expect((await put).status).toBe(200);
      const responses = await Promise.all(pending);
      expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200]);
      expect(await responses[0]!.json()).toMatchObject({ skillMd: markdown });
    } finally { releaseWrite(); await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("keeps inventory responsive while an OAuth flow waits for the browser callback", async () => {
    let provider!: ReturnType<typeof Bun.serve>; provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request): Response => {
      const url = new URL(request.url); const issuer = `http://127.0.0.1:${provider.port}`;
      if (url.pathname === "/mcp") return new Response("", { status: 401 });
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: `${issuer}/mcp`, authorization_servers: [issuer] });
      if (url.pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, registration_endpoint: `${issuer}/register`, code_challenge_methods_supported: ["S256"] });
      if (url.pathname === "/register") return Response.json({ client_id: "test-client" });
      if (url.pathname === "/token") return Response.json({ access_token: "access-token", token_type: "Bearer", expires_in: 3600 });
      return new Response("not found", { status: 404 });
    } });
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-oauth-lock-")); const storeRoot = path.join(dir, "store"); await mkdir(path.join(storeRoot, "machines", "test"), { recursive: true });
    await writeFile(path.join(storeRoot, "machines", "test", "config.json"), JSON.stringify({ mcps: { sample: { url: `http://127.0.0.1:${provider.port}/mcp`, oauth: { mode: "proxy" } } } }));
    const server = await startLocalUiServer({ storeRoot, stateDir: path.join(dir, "state"), machineId: "test", localMachine: "test", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const vaultStatus = await fetch(`${origin}/api/vault/status`, { headers: { cookie } }); expect((await vaultStatus.json() as { oauth: { mcpId: string }[] }).oauth.map(item => item.mcpId)).toContain("sample");
      const flow = await fetch(`${origin}/api/auth/mcp/sample`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: "{}" }); expect(flow.status).toBe(200); const authFlow = await flow.json() as { url: string };
      const start = Date.now(); const inventory = await fetch(`${origin}/api/inventory`, { headers: { cookie } }); expect(inventory.status).toBe(200); expect(Date.now() - start).toBeLessThan(500);
      const authorize = new URL(authFlow.url);       const callback = new URL(authorize.searchParams.get("redirect_uri")!); callback.searchParams.set("state", authorize.searchParams.get("state")!); callback.searchParams.set("code", "test-code"); expect((await fetch(callback)).status).toBe(200);
    } finally { await server.stop(true); provider.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("round-trips inline flags, standalone secrets, and repeated credential query keys without masking neighbors", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-redaction-roundtrip-")); const storeRoot = path.join(dir, "store"); await mkdir(path.join(storeRoot, "shared"), { recursive: true });
    const manifestPath = path.join(storeRoot, "shared", "config.json");
    const source = { mcps: { inline: { url: "https://example.com/inline", args: ["--token=fixture-token", "--mode=safe"] }, bearer: { url: "https://example.com/bearer", args: ["Bearer secret-abc"] }, pat: { url: "https://example.com/pat", args: ["ghp_1234567890abcdef"] }, repeated: { url: "https://example.com/mcp?token=first-secret&mode=1&token=second-secret" } } };
    await writeFile(manifestPath, JSON.stringify(source));
    const server = await startLocalUiServer({ storeRoot, stateDir: path.join(dir, "state"), machineId: "test", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const inventoryResponse = await fetch(`${origin}/api/inventory`, { headers: { cookie } }); if (!inventoryResponse.ok) throw new Error(`inventory ${inventoryResponse.status}: ${await inventoryResponse.text()}`);
      const inventory = await inventoryResponse.json() as { revision: string; scopes: { shared: { mcps: { inline: { args: string[] }; bearer: { args: string[] }; pat: { args: string[] }; repeated: { url: string } } } } };
      expect(inventory.scopes.shared.mcps.inline.args).toEqual(["--token=<redacted>", "--mode=safe"]);
      expect(inventory.scopes.shared.mcps.bearer.args).toEqual(["<redacted>"]);
      expect(inventory.scopes.shared.mcps.pat.args).toEqual(["<redacted>"]);
      expect([...new URL(inventory.scopes.shared.mcps.repeated.url).searchParams.entries()]).toEqual([["token", "redacted"], ["mode", "1"], ["token", "redacted"]]);
      const printed = JSON.stringify(inventory.scopes.shared); expect(printed).not.toContain("fixture-token"); expect(printed).not.toContain("secret-abc"); expect(printed).not.toContain("ghp_1234567890abcdef"); expect(printed).not.toContain("first-secret"); expect(printed).not.toContain("second-secret");
      const update = await fetch(`${origin}/api/scopes/shared`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ manifest: inventory.scopes.shared, expectedRevision: inventory.revision }) });
      expect(update.status).toBe(200);
      const stored = JSON.parse(await readFile(manifestPath, "utf8")) as typeof source;
      expect(stored.mcps.inline.args).toEqual(["--token=fixture-token", "--mode=safe"]);
      expect(stored.mcps.bearer.args).toEqual(["Bearer secret-abc"]);
      expect(stored.mcps.pat.args).toEqual(["ghp_1234567890abcdef"]);
      expect([...new URL(stored.mcps.repeated.url).searchParams.entries()]).toEqual([["token", "first-secret"], ["mode", "1"], ["token", "second-secret"]]);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("startup recovery waits for an in-flight skill save instead of rolling it back", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-startup-lock-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state");
    const skillDir = path.join(storeRoot, "shared", "skills", "sample"); const manifestPath = path.join(storeRoot, "shared", "config.json");
    const priorMarkdown = "---\nname: sample\ndescription: Old skill.\n---\n# Old\n"; const nextMarkdown = "---\nname: sample\ndescription: New skill.\n---\n# New\n";
    await mkdir(skillDir, { recursive: true }); await writeFile(path.join(skillDir, "SKILL.md"), priorMarkdown); await writeFile(manifestPath, JSON.stringify({ skills: { sample: { enabled: false } } }));
    let releaseWrite!: () => void; const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; }); let signalPaused!: () => void; const paused = new Promise<void>(resolve => { signalPaused = resolve; }); let pausedOnce = false;
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0, writeSkillFile: async (file, data) => { await writeFile(file, data); if (!pausedOnce && path.basename(file) === "SKILL.md") { pausedOnce = true; signalPaused(); await writeGate; } } }); const origin = `http://127.0.0.1:${server.port}`;
    let second: Awaited<ReturnType<typeof startLocalUiServer>> | undefined;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const revision = (await (await fetch(`${origin}/api/inventory`, { headers: { cookie } })).json() as { revision: string }).revision;
      const put = fetch(`${origin}/api/scopes/shared/skills/sample`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ spec: { enabled: true }, markdown: nextMarkdown, expectedRevision: revision }) });
      await paused;
      let started = false; const starting = startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 }).then(value => { started = true; return value; });
      await new Promise(resolve => setTimeout(resolve, 80)); expect(started).toBe(false);
      releaseWrite(); second = await starting; expect((await put).status).toBe(200);
      expect(await readFile(path.join(skillDir, "SKILL.md"), "utf8")).toBe(nextMarkdown);
      expect(await readFile(manifestPath, "utf8")).toContain("\"enabled\":true");
      expect(await readdir(path.join(stateDir, "ui-tx"))).toEqual([]);
    } finally { releaseWrite(); await second?.stop(true); await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("preserves directory modes and recovers a legacy journal", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-legacy-journal-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state");
    const treePath = path.join(storeRoot, "shared", "skills", "sample"); const child = path.join(treePath, "child"); const manifestPath = path.join(storeRoot, "shared", "config.json");
    const beforeMarkdown = "---\nname: sample\ndescription: Before.\n---\n# Before\n"; const afterMarkdown = "---\nname: sample\ndescription: After.\n---\n# After\n"; const beforeManifest = JSON.stringify({ skills: { sample: { enabled: true } } });
    await mkdir(child, { recursive: true }); await writeFile(path.join(treePath, "SKILL.md"), beforeMarkdown); await writeFile(manifestPath, beforeManifest);
    if (process.platform !== "win32") { await chmod(treePath, 0o700); await chmod(child, 0o750); }
    const tree = await snapshotPath(treePath);
    if (process.platform !== "win32") {
      expect(tree?.kind).toBe("dir");
      if (tree?.kind === "dir") { expect(tree.mode).toBe(0o700); expect(tree.dirModes?.child).toBe(0o750); }
      await chmod(treePath, 0o755); await chmod(child, 0o700);
    }
    await writeFile(path.join(treePath, "SKILL.md"), afterMarkdown); await writeFile(manifestPath, JSON.stringify({ skills: { sample: { enabled: false } } }));
    await mkdir(path.join(stateDir, "ui-tx"), { recursive: true });
    const legacy = { treePath, treeExisted: true, files: [{ relative: "SKILL.md", data: Buffer.from(beforeMarkdown).toString("base64") }, { relative: "child/note.txt", data: Buffer.from("keep").toString("base64") }], manifestPath, manifest: Buffer.from(beforeManifest).toString("base64") };
    await writeFile(path.join(stateDir, "ui-tx", "abcdef0123456789abcdef01.json"), JSON.stringify(legacy));
    if (process.platform !== "win32" && tree) {
      await mkdir(path.join(stateDir, "ui-tx"), { recursive: true });
      const modeTree = path.join(storeRoot, "shared", "skills", "modes"); const modeChild = path.join(modeTree, "child"); const modeManifest = path.join(storeRoot, "machines", "test", "config.json");
      await mkdir(modeChild, { recursive: true }); await writeFile(path.join(modeTree, "SKILL.md"), beforeMarkdown); await chmod(modeTree, 0o700); await chmod(modeChild, 0o750);
      await mkdir(path.dirname(modeManifest), { recursive: true }); await writeFile(modeManifest, beforeManifest);
      const modeSnapshot = await snapshotPath(modeTree); const manifestSnapshot = await snapshotPath(modeManifest);
      await chmod(modeTree, 0o755); await chmod(modeChild, 0o700); await writeFile(path.join(modeTree, "SKILL.md"), afterMarkdown);
      await writeFile(path.join(stateDir, "ui-tx", "0123456789abcdef01234567.json"), JSON.stringify({ treePath: modeTree, tree: modeSnapshot, manifestPath: modeManifest, manifest: manifestSnapshot }));
    }
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 });
    try {
      expect(await readFile(path.join(treePath, "SKILL.md"), "utf8")).toBe(beforeMarkdown);
      expect(await readFile(path.join(treePath, "child", "note.txt"), "utf8")).toBe("keep");
      expect(await readFile(manifestPath, "utf8")).toBe(beforeManifest);
      expect(await Bun.file(path.join(stateDir, "ui-tx", "abcdef0123456789abcdef01.json")).exists()).toBe(false);
      if (process.platform !== "win32") {
        const modeTree = path.join(storeRoot, "shared", "skills", "modes");
        expect((await stat(modeTree)).mode & 0o777).toBe(0o700);
        expect((await stat(path.join(modeTree, "child"))).mode & 0o777).toBe(0o750);
        expect(await readFile(path.join(modeTree, "SKILL.md"), "utf8")).toBe(beforeMarkdown);
      }
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("startup recovery waits across processes for a live transaction held longer than 5 seconds", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-cross-proc-lock-"));
    const storeRoot = path.join(dir, "store");
    const stateDir = path.join(dir, "state");
    const skillDir = path.join(storeRoot, "shared", "skills", "sample");
    const manifestPath = path.join(storeRoot, "shared", "config.json");
    const priorMarkdown = "---\nname: sample\ndescription: Old.\n---\n# Old\n";
    const nextMarkdown = "---\nname: sample\ndescription: New.\n---\n# New\n";
    await mkdir(skillDir, { recursive: true });
    await mkdir(path.join(stateDir, "ui-tx"), { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"), priorMarkdown);
    await writeFile(manifestPath, JSON.stringify({ skills: { sample: { enabled: false } } }));
    const readyFile = path.join(dir, "lock-ready");
    const journalPath = path.join(stateDir, "ui-tx", "fedcba9876543210fedcba98.json");
    const fileLockModule = pathToFileURL(path.resolve(import.meta.dir, "../../proxy/src/file-lock.ts")).href;
    const script = [
      `import { writeFile, rm } from "node:fs/promises";`,
      `import { acquireFileLock } from ${JSON.stringify(fileLockModule)};`,
      `const lock = await acquireFileLock(${JSON.stringify(path.join(stateDir, "ui-tx.lock"))});`,
      `try {`,
      `  await writeFile(${JSON.stringify(journalPath)}, JSON.stringify({ treePath: ${JSON.stringify(skillDir)}, tree: null, manifestPath: ${JSON.stringify(manifestPath)}, manifest: null }));`,
      `  await writeFile(${JSON.stringify(readyFile)}, "ready");`,
      `  await new Promise((resolve) => setTimeout(resolve, 5500));`,
      `  await writeFile(${JSON.stringify(path.join(skillDir, "SKILL.md"))}, ${JSON.stringify(nextMarkdown)});`,
      `  await writeFile(${JSON.stringify(manifestPath)}, JSON.stringify({ skills: { sample: { enabled: true } } }));`,
      `  await rm(${JSON.stringify(journalPath)}, { force: true });`,
      `} finally { await lock.release(); }`,
    ].join("\n");
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    let server: Awaited<ReturnType<typeof startLocalUiServer>> | undefined;
    try {
      const deadline = Date.now() + 5000;
      while (!(await Bun.file(readyFile).exists())) {
        if (Date.now() > deadline) throw new Error("child did not acquire ui-tx.lock in time");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const start = Date.now();
      server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 });
      expect(Date.now() - start).toBeGreaterThanOrEqual(5000);
      expect(await child.exited).toBe(0);
      expect(await readFile(path.join(skillDir, "SKILL.md"), "utf8")).toBe(nextMarkdown);
      expect(await readFile(manifestPath, "utf8")).toContain('"enabled":true');
    } finally {
      child.kill();
      await child.exited.catch(() => undefined);
      await server?.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("authenticates an adapter OAuth override under its own token id and proxies that token", async () => {
    let provider!: ReturnType<typeof Bun.serve>; provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request): Response => {
      const url = new URL(request.url); const issuer = `http://127.0.0.1:${provider.port}`;
      if (url.pathname === "/base" || url.pathname === "/codex") return new Response("", { status: 401 });
      if (url.pathname === "/.well-known/oauth-protected-resource/base") return Response.json({ resource: `${issuer}/base`, authorization_servers: [issuer] });
      if (url.pathname === "/.well-known/oauth-protected-resource/codex") return Response.json({ resource: `${issuer}/codex`, authorization_servers: [issuer] });
      if (url.pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, registration_endpoint: `${issuer}/register`, code_challenge_methods_supported: ["S256"] });
      if (url.pathname === "/register") return Response.json({ client_id: "test-client" });
      if (url.pathname === "/token") return Response.json({ access_token: "adapter-access", token_type: "Bearer", expires_in: 3600 });
      return new Response("not found", { status: 404 });
    } });
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-adapter-oauth-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state");
    await mkdir(path.join(storeRoot, "machines", "test"), { recursive: true });
    const issuer = `http://127.0.0.1:${provider.port}`;
    await writeFile(path.join(storeRoot, "machines", "test", "config.json"), JSON.stringify({ mcps: { sample: { url: `${issuer}/base`, oauth: { mode: "proxy" }, overrides: { codex: { url: `${issuer}/codex`, oauth: { mode: "proxy" } } } } } }));
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", localMachine: "test", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const listed = await fetch(`${origin}/api/vault/status`, { headers: { cookie } });
      expect((await listed.json() as { oauth: { mcpId: string }[] }).oauth.map(item => item.mcpId)).toEqual(expect.arrayContaining(["sample", "sample:codex"]));
      const fromVaultView = await fetch(`${origin}/api/auth/mcp/${encodeURIComponent("sample:codex")}`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: "{}" });
      expect(fromVaultView.status).toBe(200);
      expect((await fromVaultView.json() as { url: string }).url).toContain(encodeURIComponent(`${issuer}/codex`));
      const flow = await fetch(`${origin}/api/auth/mcp/sample`, { method: "POST", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ adapter: "codex" }) });
      expect(flow.status).toBe(200);
      const authFlow = await flow.json() as { url: string };
      expect(authFlow.url).toContain(encodeURIComponent(`${issuer}/codex`));
      const authorize = new URL(authFlow.url); const callback = new URL(authorize.searchParams.get("redirect_uri")!); callback.searchParams.set("state", authorize.searchParams.get("state")!); callback.searchParams.set("code", "test-code");
      expect((await fetch(callback)).status).toBe(200);
      const { makeLiveKeychain, makeVaultService, startHttpProxy } = await import("@trousse/proxy");
      const { Effect } = await import("effect");
      const key = await makeLiveKeychain({ configDir: path.join(stateDir, "keychain") }).getVaultKey();
      const vault = makeVaultService(path.join(storeRoot, "vault", "vault.enc.json"), key!);
      let adapterToken: { accessToken?: string } | undefined;
      for (let attempt = 0; attempt < 50 && adapterToken?.accessToken !== "adapter-access"; attempt += 1) {
        try { adapterToken = await Effect.runPromise(vault.getOAuthToken("sample:codex")); } catch { adapterToken = undefined; }
        if (adapterToken?.accessToken !== "adapter-access") await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(adapterToken?.accessToken).toBe("adapter-access");
      expect(await Effect.runPromise(vault.getOAuthToken("sample"))).toBeUndefined();
      const proxy = startHttpProxy({ mcps: async () => ({ sample: { url: `${issuer}/base`, oauth: { mode: "proxy" } } }), resolveMcp: (id, adapterId) => adapterId === "codex" && id === "sample" ? { url: `${issuer}/codex`, oauth: { mode: "proxy" } } : undefined, vault, loopbackToken: "local", fetcher: async (_input, init) => new Response(new Headers(init?.headers).get("authorization") ?? "none") });
      try { expect(await (await fetch(`http://127.0.0.1:${proxy.port}/mcp/codex/sample`, { headers: { authorization: "Bearer local" } })).text()).toBe("Bearer adapter-access"); }
      finally { proxy.stop(true); }
    } finally { await server.stop(true); provider.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 20_000);

  test("joins a Hub through the local sync API without returning credentials or moving Folder data", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-sync-settings-"));
    const storeRoot = path.join(dir, "folder-store"); const stateDir = path.join(dir, "state");
    await mkdir(path.join(storeRoot, "shared"), { recursive: true }); await mkdir(path.join(storeRoot, "machines", "test"), { recursive: true }); await mkdir(stateDir, { recursive: true });
    const folderManifest = '{"skills":{"original":{"enabled":true}}}';
    await writeFile(path.join(storeRoot, "shared", "config.json"), folderManifest); await writeFile(path.join(storeRoot, "machines", "test", "config.json"), folderManifest);
    const machinePath = path.join(stateDir, "machine.json");
    await writeFile(machinePath, JSON.stringify({ machine: "test", sync: { mode: "folder", storePath: storeRoot }, targets: { codex: { adapter: "codex", config: path.join(dir, "codex.toml"), skills: path.join(dir, "skills"), label: "Codex" } } }));
    const credential = "private-peer-credential-123456";
    const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
      if (new URL(request.url).pathname !== "/api/hub/join") return new Response("no", { status: 404 });
      const body = await request.json() as { machineId: string; label?: string; inviteToken: string };
      expect(body.machineId).toBe("bound-machine"); expect(body.label).toBe("Office laptop"); expect(body.inviteToken).toBe("one-use-invite");
      return Response.json({ machineId: body.machineId, token: credential });
    } });
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const auth = await fetch(`${origin}/api/auth/me`); const authState = await auth.json() as { csrfToken: string }; const cookie = auth.headers.get("set-cookie")!.split(";")[0]!;
      const before = await fetch(`${origin}/api/sync/settings`, { headers: { cookie } });
      expect(before.status).toBe(200); const beforeSettings = await before.json() as { mode: string; role: string; uiRestartRequired: boolean }; expect(beforeSettings.mode).toBe("folder"); expect(beforeSettings.uiRestartRequired).toBe(false);
      const invalid = await fetch(`${origin}/api/sync/settings`, { method: "POST", headers: { cookie, origin, "x-csrf-token": authState.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ action: "joinHub", hubUrl: "http://remote.example", inviteToken: "should-not-leave" }) });
      expect(invalid.status).toBe(400); expect(await readFile(path.join(storeRoot, "shared", "config.json"), "utf8")).toBe(folderManifest);
      const invalidFolder = path.join(dir, "invalid-store");
      await mkdir(invalidFolder); await writeFile(path.join(invalidFolder, "trousse.json"), "invalid metadata");
      const badFolder = await fetch(`${origin}/api/sync/settings`, { method: "POST", headers: { cookie, origin, "x-csrf-token": authState.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ action: "folder", storePath: invalidFolder }) });
      expect(badFolder.status).toBe(400); expect(await badFolder.text()).toContain("trousse.json");
      expect(JSON.parse(await readFile(machinePath, "utf8")).sync.storePath).toBe(storeRoot);
      const invalidMachine = await fetch(`${origin}/api/sync/settings`, { method: "POST", headers: { cookie, origin, "x-csrf-token": authState.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ action: "joinHub", hubUrl: `http://127.0.0.1:${hub.port}`, inviteToken: "one-use-invite", machineId: "Bad ID" }) });
      expect(invalidMachine.status).toBe(400);
      const joined = await fetch(`${origin}/api/sync/settings`, { method: "POST", headers: { cookie, origin, "x-csrf-token": authState.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ action: "joinHub", hubUrl: `http://127.0.0.1:${hub.port}`, inviteToken: "one-use-invite", machineId: "bound-machine", label: "Office laptop" }) });
      expect(joined.status).toBe(200); const joinedText = await joined.text(); expect(joinedText).not.toContain(credential); expect(joinedText).not.toContain("one-use-invite");
      const settings = JSON.parse(joinedText) as { mode: string; machineId?: string; cachePath?: string; folderPath?: string; credentialsStored?: boolean; uiRestartRequired?: boolean };
      expect(settings.mode).toBe("hub"); expect(settings.machineId).toBe("bound-machine"); expect(settings.credentialsStored).toBe(true); expect(settings.cachePath).not.toBe(storeRoot); expect(settings.folderPath).toBe(storeRoot); expect(settings.uiRestartRequired).toBe(true);
      const machine = JSON.parse(await readFile(machinePath, "utf8")) as { machine: string; targets: Record<string, { label?: string }> };
      expect(machine.machine).toBe("bound-machine"); expect(machine.targets.codex?.label).toBe("Codex");
      expect(await readFile(path.join(storeRoot, "shared", "config.json"), "utf8")).toBe(folderManifest);
      expect(await readFile(path.join(storeRoot, "machines", "test", "config.json"), "utf8")).toBe(folderManifest);
      await expect(readFile(path.join(storeRoot, "machines", "bound-machine", "config.json"), "utf8")).rejects.toThrow();
      const staleEdit = await fetch(`${origin}/api/scopes/shared`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": authState.csrfToken, "content-type": "application/json" }, body: "{}" });
      expect(staleEdit.status).toBe(409); expect(await staleEdit.text()).toContain("sync_restart_required");
      const switched = await fetch(`${origin}/api/sync/settings`, { method: "POST", headers: { cookie, origin, "x-csrf-token": authState.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ action: "folder" }) });
      expect(switched.status).toBe(200); expect((await switched.json() as { mode: string; storePath: string }).mode).toBe("folder");
      expect(await readFile(path.join(storeRoot, "shared", "config.json"), "utf8")).toBe(folderManifest);
      expect(await readFile(machinePath, "utf8")).not.toContain(credential);
      await expect(readFile(path.join(stateDir, "hub-credentials.json"), "utf8")).rejects.toThrow();
    } finally { await server.stop(true); hub.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);

  test("rejoin overview includes the saved allowInsecureRemote flag and keeps it without a new choice", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-rejoin-flag-"));
    const storeRoot = path.join(dir, "folder-store"); const stateDir = path.join(dir, "state"); const machinePath = path.join(stateDir, "machine.json");
    await mkdir(storeRoot, { recursive: true }); await mkdir(stateDir, { recursive: true });
    await writeFile(machinePath, JSON.stringify({ machine: "test", sync: { mode: "folder", storePath: storeRoot }, targets: {} }));
    const tokens = ["private-peer-credential-123456", "rejoin-peer-credential-654321"];
    const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
      const body = await request.json() as { machineId?: string };
      return Response.json({ machineId: body.machineId, token: tokens.shift() });
    } });
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const auth = await fetch(`${origin}/api/auth/me`); const authState = await auth.json() as { csrfToken: string }; const cookie = auth.headers.get("set-cookie")!.split(";")[0]!;
      const headers = { cookie, origin, "x-csrf-token": authState.csrfToken, "content-type": "application/json" };
      const joined = await fetch(`${origin}/api/sync/settings`, { method: "POST", headers, body: JSON.stringify({ action: "joinHub", hubUrl: `http://127.0.0.1:${hub.port}`, inviteToken: "one-use-invite", machineId: "test", allowInsecureRemote: true }) });
      expect(joined.status).toBe(200); expect(await joined.text()).not.toContain("private-peer-credential-123456");
      const overviewResponse = await fetch(`${origin}/api/sync/settings`, { headers: { cookie } });
      const overviewText = await overviewResponse.text(); const overview = JSON.parse(overviewText) as { mode?: string; hubUrl?: string; machineId?: string; allowInsecureRemote?: boolean };
      expect(overviewResponse.status).toBe(200); expect(overview.mode).toBe("hub"); expect(overview.allowInsecureRemote).toBe(true); expect(overviewText).not.toContain("private-peer-credential"); expect(overviewText).not.toContain("\"token\"");
      const rejoined = await fetch(`${origin}/api/sync/settings`, { method: "POST", headers, body: JSON.stringify({ action: "joinHub", hubUrl: overview.hubUrl, inviteToken: "rejoin-invite", machineId: overview.machineId, allowInsecureRemote: overview.allowInsecureRemote }) });
      const rejoinedText = await rejoined.text(); const rejoinedBody = JSON.parse(rejoinedText) as { allowInsecureRemote?: boolean };
      expect(rejoined.status).toBe(200); expect(rejoinedBody.allowInsecureRemote).toBe(true); expect(rejoinedText).not.toContain("rejoin-peer-credential"); expect(rejoinedText).not.toContain("private-peer-credential");
      const saved = JSON.parse(await readFile(machinePath, "utf8")) as { sync: { allowInsecureRemote?: boolean; mode?: string; cachePath?: string } };
      expect(saved.sync.mode).toBe("hub"); expect(saved.sync.allowInsecureRemote).toBe(true); expect(saved.sync.cachePath).not.toBe(storeRoot);
    } finally { await server.stop(true); hub.stop(true); await rm(dir, { recursive: true, force: true }); }
  });

  test("keeps Hub-host sync settings read-only and omits local paths and credentials", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-host-sync-settings-")); const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true }); await writeFile(path.join(stateDir, "hub-credentials.json"), JSON.stringify({ token: "server-peer-secret" }));
    const hubContext = { ownerAuthorized: () => true, invokePeerRpc: async () => ({}), broadcastStoreUpdated: async () => {}, subscribeEvents: () => () => {} };
    const server = await startLocalUiServer({ storeRoot: path.join(dir, "host-store"), stateDir, machineId: "host", mode: "hub", hostname: "127.0.0.1", port: 0, hub: hubContext }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const status = await fetch(`${origin}/api/sync/settings`); const body = await status.text();
      expect(status.status).toBe(200); expect(JSON.parse(body)).toEqual({ role: "hub", mode: "hub", configurable: false }); expect(body).not.toContain(stateDir); expect(body).not.toContain("server-peer-secret"); expect(body).not.toContain("allowInsecureRemote"); expect(body).not.toContain("storePath");
      const denied = await fetch(`${origin}/api/sync/settings`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ action: "folder", storePath: "/tmp/remote-write" }) });
      expect(denied.status).toBe(403); expect(await readFile(path.join(stateDir, "hub-credentials.json"), "utf8")).toContain("server-peer-secret");
      await expect(readFile(path.join(stateDir, "machine.json"), "utf8")).rejects.toThrow();
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  });

  test("discover reports the actual existing path and marks missing targets unavailable", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-discover-paths-"));
    const storeRoot = path.join(dir, "store");
    const stateDir = path.join(dir, "state");
    const home = path.join(dir, "home");
    const claudeConfig = path.join(home, ".claude.json");
    const claudeSkills = path.join(home, ".claude", "skills");
    const codexConfig = path.join(home, ".codex", "config.toml");
    const codexSkills = path.join(home, ".codex", "skills");
    const cursorConfig = path.join(home, ".cursor", "mcp.json");
    const cursorSkills = path.join(home, ".cursor", "skills");
    await mkdir(path.join(claudeSkills, "demo-skill"), { recursive: true });
    await writeFile(path.join(claudeSkills, "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Demo skill.\n---\n# Demo\n");
    await mkdir(path.dirname(codexConfig), { recursive: true });
    await writeFile(codexConfig, '[mcp_servers.docs]\nurl = "https://docs.example/mcp"\n');
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(stateDir, "machine.json"), JSON.stringify({
      machine: "test",
      sync: { mode: "folder", storePath: storeRoot },
      targets: {
        "claude-code": { adapter: "claude-code", config: claudeConfig, skills: claudeSkills },
        codex: { adapter: "codex", config: codexConfig, skills: codexSkills },
        cursor: { adapter: "cursor", config: cursorConfig, skills: cursorSkills },
      },
    }));
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 });
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`);
      const auth = await authResponse.json() as { csrfToken: string };
      const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const response = await fetch(`${origin}/api/discover`, {
        method: "POST",
        headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(200);
      const body = await response.json() as {
        harnesses: { id: string; name: string; path?: string; available: boolean }[];
        skills: { id: string; name: string; harness: string; targetId: string; path: string; adopted: boolean }[];
        mcps: { id: string; name: string; harness: string; targetId: string; path: string; adopted: boolean }[];
      };
      expect(body.harnesses).toEqual([
        { id: "claude-code", name: "claude-code", path: claudeSkills, available: true },
        { id: "codex", name: "codex", path: codexConfig, available: true },
        { id: "cursor", name: "cursor", available: false },
      ]);
      expect(body.skills).toEqual([
        { id: "demo-skill", name: "demo-skill", harness: "claude-code", targetId: "claude-code", path: path.join(claudeSkills, "demo-skill", "SKILL.md"), adopted: false },
      ]);
      expect(body.mcps).toEqual([
        { id: "docs", name: "docs", harness: "codex", targetId: "codex", path: codexConfig, adopted: false },
      ]);
    } finally {
      await server.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("discover excludes provider-default MCPs and returns only user-added MCPs", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-discover-defaults-"));
    const storeRoot = path.join(dir, "store");
    const stateDir = path.join(dir, "state");
    const codexConfig = path.join(dir, "codex", "config.toml");
    const claudeConfig = path.join(dir, "claude", ".claude.json");
    const cursorConfig = path.join(dir, "cursor", "mcp.json");
    const antigravityConfig = path.join(dir, "antigravity", "mcp_config.json");
    const standaloneConfig = path.join(dir, "antigravity", "standalone.json");
    await mkdir(path.dirname(codexConfig), { recursive: true });
    await mkdir(path.dirname(claudeConfig), { recursive: true });
    await mkdir(path.dirname(cursorConfig), { recursive: true });
    await mkdir(path.dirname(antigravityConfig), { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      codexConfig,
      '[mcp_servers.node_repl]\ncommand = "C:\\\\Users\\\\Ethan\\\\AppData\\\\Local\\\\OpenAI\\\\Codex\\\\bin\\\\abc\\\\node_repl.exe"\nargs = []\n\n'
      + '[mcp_servers.codex_apps]\nurl = "https://chatgpt.com/mcp"\n\n'
      + '[mcp_servers.github]\ncommand = "npx"\nargs = ["-y", "@modelcontextprotocol/server-github"]\n\n'
      + '[mcp_servers.filesystem]\ncommand = "trousse"\nargs = ["exec", "filesystem", "--trousse-managed"]\n\n'
      + '[mcp_servers.unsupported]\nname = "No transport"\n',
    );
    await writeFile(
      claudeConfig,
      JSON.stringify({
        mcpServers: {
          "claude-in-chrome": { command: "claude" },
          "computer-use": { command: "claude" },
          linear: { type: "http", url: "https://mcp.linear.app/mcp" },
        },
      }),
    );
    await writeFile(
      cursorConfig,
      JSON.stringify({
        mcpServers: {
          "cursor-ide-browser": { command: "cursor" },
          filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem"] },
        },
      }),
    );
    await writeFile(
      antigravityConfig,
      JSON.stringify({
        mcpServers: {
          "t3-code": { command: "node", args: ["acp-mcp"] },
          custom: { httpUrl: "https://mcp.example.com/mcp" },
        },
      }),
    );
    await writeFile(standaloneConfig, JSON.stringify({ mcpServers: { "t3-code": { command: "custom" } } }));
    await writeFile(
      path.join(stateDir, "machine.json"),
      JSON.stringify({
        machine: "test",
        sync: { mode: "folder", storePath: storeRoot },
        targets: {
          codex: { adapter: "codex", config: codexConfig, skills: path.join(dir, "codex", "skills") },
          "claude-code": { adapter: "claude-code", config: claudeConfig, skills: path.join(dir, "claude", "skills") },
          cursor: { adapter: "cursor", config: cursorConfig, skills: path.join(dir, "cursor", "skills") },
          "t3-antigravity-test": { adapter: "antigravity", config: antigravityConfig, skills: path.join(dir, "antigravity", "skills") },
          antigravity: { adapter: "antigravity", config: standaloneConfig, skills: path.join(dir, "antigravity", "standalone-skills") },
        },
      }),
    );
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0 });
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`);
      const auth = await authResponse.json() as { csrfToken: string };
      const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const response = await fetch(`${origin}/api/discover`, {
        method: "POST",
        headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(200);
      const discovered = await response.json() as { mcps: { id: string; harness: string }[] };
      expect(discovered.mcps.map((item) => `${item.harness}/${item.id}`).sort()).toEqual([
        "antigravity/custom",
        "antigravity/t3-code",
        "claude-code/linear",
        "codex/github",
        "cursor/filesystem",
      ]);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
});
