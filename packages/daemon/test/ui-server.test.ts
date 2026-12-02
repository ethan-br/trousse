import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { computeStoreRevision } from "@trousse/core";
import { startLocalUiServer } from "../src/ui-server";

describe("local UI server", () => {
  test("redacts inline credentials, preserves redacted edits, and routes encoded machine scopes", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-redaction-")); const storeRoot = path.join(dir, "store"); await mkdir(path.join(storeRoot, "shared"), { recursive: true });
    const manifestPath = path.join(storeRoot, "shared", "config.json"); const source = { mcps: { private: { url: "https://example.test/mcp", headers: { Authorization: "Bearer inline-secret", "X-Mode": "safe" }, env: { API_SECRET: "env-secret", MODE: "safe" }, args: ["--token", "argv-secret", "--mode=safe"] }, overridden: { url: "https://example.test/mcp?api_key=url-secret", overrides: { codex: { args: ["--api-key=override-secret"] } } } } };
    await writeFile(manifestPath, JSON.stringify(source));
    const server = await startLocalUiServer({ storeRoot, stateDir: path.join(dir, "state"), machineId: "test", port: 0, webAssets: { "/index.html": { contentType: "text/html", base64: "", cacheControl: "no-cache" } } }); const origin = `http://127.0.0.1:${server.port}`;
    try {
      const authResponse = await fetch(`${origin}/api/auth/me`); const auth = await authResponse.json() as { csrfToken: string }; const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const inventoryResponse = await fetch(`${origin}/api/inventory`, { headers: { cookie } }); const inventory = await inventoryResponse.json() as { revision: string; scopes: { shared: unknown } };
      const printed = JSON.stringify(inventory); expect(printed).not.toContain("inline-secret"); expect(printed).not.toContain("env-secret"); expect(printed).not.toContain("argv-secret"); expect(printed).not.toContain("url-secret"); expect(printed).not.toContain("override-secret"); expect(printed).toContain("<redacted>"); expect(printed).toContain("safe");
      const update = await fetch(`${origin}/api/scopes/shared`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ manifest: inventory.scopes.shared, expectedRevision: inventory.revision }) }); if (update.status !== 200) throw new Error(`redacted round-trip failed (${update.status}): ${await update.text()}`); expect(update.status).toBe(200);
      const stored = await readFile(manifestPath, "utf8"); expect(stored).toContain("inline-secret"); expect(stored).toContain("env-secret");
      expect(stored).toContain("argv-secret"); expect(stored).toContain("url-secret"); expect(stored).toContain("override-secret");
      const rejected = await fetch(`${origin}/api/scopes/shared`, { method: "PUT", headers: { cookie, origin, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: JSON.stringify({ manifest: { mcps: { leaked: { url: "https://example.test/mcp", headers: { Authorization: "Bearer new-secret" } } } }, expectedRevision: (await (await fetch(`${origin}/api/inventory`, { headers: { cookie } })).json() as { revision: string }).revision }) }); expect(rejected.status).toBe(400); expect(await rejected.text()).not.toContain("new-secret");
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
      expect(failed.status).toBe(400); expect(await readFile(path.join(skillDir, "SKILL.md"), "utf8")).toBe(priorMarkdown); expect(await readFile(manifestFile, "utf8")).toBe(priorManifest); expect(writes).toBe(4);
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
      expect(failed.status).toBe(400); expect(await readFile(path.join(destination, "SKILL.md"), "utf8")).toBe(priorMarkdown); expect(await readFile(path.join(destination, "kept.txt"), "utf8")).toBe("keep"); expect(await readFile(manifestFile, "utf8")).toBe(priorManifest); expect(writes).toBe(4);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
});
