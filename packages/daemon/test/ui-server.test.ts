import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { computeStoreRevision } from "@trousse/core";
import { startLocalUiServer } from "../src/ui-server";

describe("local UI server", () => {
  test("issues a loopback session, enforces CSRF, serves inventory and static assets", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-ui-"));
    const server = await startLocalUiServer({ storeRoot: path.join(dir, "store"), stateDir: path.join(dir, "state"), machineId: "test", port: 0 });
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
});
