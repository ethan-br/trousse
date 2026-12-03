import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir, chmod, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { computeStoreRevision, snapshotPath } from "@trousse/core";
import { recoverPendingUiTransactions, startLocalUiServer } from "../src/ui-server";

describe("local UI server", () => {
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

  test("serializes skill reads behind the complete skill save", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-skill-read-lock-")); const storeRoot = path.join(dir, "store"); const stateDir = path.join(dir, "state"); let signalWrite!: () => void; let releaseWrite!: () => void;
    const writeStarted = new Promise<void>(resolve => { signalWrite = resolve; }); const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; }); let first = true;
    let lockTail = Promise.resolve(); const runWriteLock = async <A>(fn: () => Promise<A>): Promise<A> => { const previous = lockTail; let unlock!: () => void; lockTail = new Promise(resolve => { unlock = resolve; }); await previous; try { return await fn(); } finally { unlock(); } };
    const hub = { ownerAuthorized: () => true, invokePeerRpc: async () => ({}), broadcastStoreUpdated: async () => {}, subscribeEvents: () => () => {}, runWriteLock };
    const server = await startLocalUiServer({ storeRoot, stateDir, machineId: "test", port: 0, hub, writeSkillFile: async (file, data) => { if (first) { first = false; signalWrite(); await writeGate; } await writeFile(file, data); } }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const revision = (await (await fetch(`${origin}/api/inventory`, { headers: { cookie } })).json() as { revision: string }).revision; const markdown = "---\nname: sample\ndescription: New.\n---\n# New\n";
      const put = fetch(`${origin}/api/scopes/shared/skills/sample`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ spec: { enabled: true }, markdown, expectedRevision: revision }) });
      await writeStarted; let readDone = false; const get = fetch(`${origin}/api/skills/shared/sample`, { headers: { cookie } }).then(async response => { readDone = true; return response.json(); }); await new Promise(resolve => setTimeout(resolve, 25)); expect(readDone).toBe(false);
      releaseWrite(); expect((await put).status).toBe(200); expect((await get as { skillMd: string }).skillMd).toBe(markdown);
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
});
