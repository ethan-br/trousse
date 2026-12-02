import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { applyPlan, planMachine, type EngineContext } from "@trousse/core";
import { generateVaultKey, makeVaultService } from "@trousse/proxy";
import { TrousseDaemon } from "../src/daemon";
import { startLocalUiServer } from "../src/ui-server";

describe("proxied MCP end to end", () => {
  test("serves the encoded loopback URL when the harness presents the proxy token", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-proxy-e2e-"));
    const store = path.join(dir, "store");
    const stateDir = path.join(dir, "state");
    const config = path.join(dir, "codex", "config.toml");
    const secret = "upstream-header-secret";
    let seen = "";
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      seen = request.headers.get("x-api-key") ?? "";
      return new Response("proxied-ok");
    } });
    const vault = makeVaultService(path.join(dir, "vault"), generateVaultKey());
    await Effect.runPromise(vault.setSecret("API_TOKEN", secret));
    const mcp = { url: `http://127.0.0.1:${upstream.port}/mcp`, header_refs: { "x-api-key": "API_TOKEN" }, oauth: { mode: "proxy" as const } };
    await mkdir(path.join(store, "shared"), { recursive: true });
    await mkdir(path.join(store, "machines", "m1"), { recursive: true });
    await writeFile(path.join(store, "shared", "config.json"), JSON.stringify({ mcps: { demo: { ...mcp, targets: ["codex"] } } }));
    await writeFile(path.join(store, "machines", "m1", "config.json"), "{}\n");
    const ctx: EngineContext = { storeRoot: store, stateDir, machineId: "m1", targets: [{ id: "codex", adapter: "codex", config, skills: path.join(dir, "codex", "skills") }] };
    const daemon = new TrousseDaemon({ stateDir, mcps: { demo: mcp }, vault });
    try {
      const handle = await daemon.start();
      const plan = await planMachine(ctx);
      await applyPlan(ctx, { expectedPlanDigest: plan.planDigest });
      const rendered = await readFile(config, "utf8");
      expect(rendered).toContain(`http://127.0.0.1:${handle.port}/mcp/codex/demo`);
      expect(rendered).toContain(handle.proxyToken);
      expect(JSON.stringify(plan)).not.toContain(handle.proxyToken);
      const response = await fetch(`http://127.0.0.1:${handle.port}/mcp/codex/demo`, {
        method: "POST",
        headers: { "x-trousse-proxy-token": handle.proxyToken, "content-type": "application/json", accept: "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("proxied-ok");
      expect(seen).toBe(secret);
      const again = await planMachine(ctx);
      expect(again.actions.filter((action) => action.kind === "mcp").every((action) => action.action === "unchanged")).toBe(true);
    } finally { await daemon.stop(); upstream.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 20_000);

  test("does not return the proxy token from the plan API", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-proxy-ui-"));
    const store = path.join(dir, "store");
    const stateDir = path.join(dir, "state");
    const config = path.join(dir, "codex", "config.toml");
    await mkdir(path.join(store, "shared"), { recursive: true });
    await mkdir(path.join(store, "machines", "test"), { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(store, "shared", "config.json"), JSON.stringify({ mcps: { demo: { url: "https://mcp.example/mcp", oauth: { mode: "proxy" }, targets: ["codex"] } } }));
    await writeFile(path.join(store, "machines", "test", "config.json"), "{}\n");
    await writeFile(path.join(stateDir, "machine.json"), JSON.stringify({ machine: "test", sync: { mode: "folder", storePath: store }, targets: { codex: { adapter: "codex", config, skills: path.join(dir, "skills") } } }));
    const server = await startLocalUiServer({ storeRoot: store, stateDir, machineId: "test", port: 0, webAssets: { "/index.html": { contentType: "text/html", base64: "", cacheControl: "no-cache" } } });
    try {
      const authResponse = await fetch(`http://127.0.0.1:${server.port}/api/auth/me`);
      const auth = await authResponse.json() as { csrfToken: string };
      const cookie = authResponse.headers.get("set-cookie")!.split(";")[0]!;
      const planResponse = await fetch(`http://127.0.0.1:${server.port}/api/plan`, { method: "POST", headers: { cookie, origin: `http://127.0.0.1:${server.port}`, "x-csrf-token": auth.csrfToken, "content-type": "application/json" }, body: "{}" });
      const body = await planResponse.text();
      expect(planResponse.status).toBe(200);
      const endpoint = JSON.parse(await readFile(path.join(stateDir, "proxy.json"), "utf8")) as { proxyToken: string };
      expect(endpoint.proxyToken.length).toBeGreaterThan(16);
      expect(body).not.toContain(endpoint.proxyToken);
      const doctor = await fetch(`http://127.0.0.1:${server.port}/api/doctor`, { headers: { cookie } });
      const diagnostics = await doctor.text();
      expect(diagnostics).toContain("trousse daemon start");
      expect(diagnostics).not.toContain(endpoint.proxyToken);
    } finally { await server.stop(true); await rm(dir, { recursive: true, force: true }); }
  }, 15_000);
});
