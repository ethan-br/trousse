import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { ADAPTER_REGISTRY } from "../src/adapters";
import { applyPlan, planMachine, rollbackApplication, runDoctor, type EngineContext } from "../src/engine";
import { DAEMON_PROXY_WARNING, defaultTroussePaths, shouldExecMcp, shouldProxyMcp, trousseExecArgs } from "../src/mcp-wire";
import { DEFAULT_PROXY_PORT, PROXY_STATE_FILENAME, PROXY_TOKEN_HEADER, ensureProxyEndpoint, readProxyEndpoint } from "../src/proxy-state";
import { createStore, withTempDir } from "./helpers";

const codexTarget = (directory: string) => ({
  id: "codex",
  adapter: "codex" as const,
  config: path.join(directory, "codex", "config.toml"),
  skills: path.join(directory, "codex", "skills"),
});

const antigravityTarget = (directory: string) => ({
  id: "antigravity",
  adapter: "antigravity" as const,
  config: path.join(directory, "antigravity", "mcp_config.json"),
  skills: path.join(directory, "antigravity", "skills"),
});

const contextFor = async (
  directory: string,
  mcps: Record<string, unknown>,
  targets: EngineContext["targets"],
): Promise<EngineContext> => {
  const store = path.join(directory, "store");
  const machineId = await createStore(store, { shared: { mcps: mcps as never } });
  return { storeRoot: store, stateDir: path.join(directory, "state"), machineId, targets };
};

const mcpActions = (actions: readonly { kind: string; action: string }[]) => actions.filter((action) => action.kind === "mcp");

describe("proxy endpoint persistence", () => {
  test("creates a private stable endpoint and does not rotate it", async () => {
    await withTempDir(async (directory) => {
      const stateDir = path.join(directory, "state");
      const [first, second] = await Promise.all([ensureProxyEndpoint(stateDir), ensureProxyEndpoint(stateDir)]);
      expect(first.port).toBe(DEFAULT_PROXY_PORT);
      expect(first.proxyToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(second).toEqual(first);
      const file = path.join(stateDir, PROXY_STATE_FILENAME);
      const text = await fs.readFile(file, "utf8");
      expect(JSON.parse(text)).toEqual(first);
      expect(await ensureProxyEndpoint(stateDir)).toEqual(first);
      expect(await fs.readFile(file, "utf8")).toBe(text);
      if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      expect(await readProxyEndpoint(stateDir)).toEqual(first);
    });
  });

  test("repairs an unusable proxy file and refuses a symlinked endpoint", async () => {
    await withTempDir(async (directory) => {
      const stateDir = path.join(directory, "state");
      await fs.mkdir(stateDir, { recursive: true });
      const file = path.join(stateDir, PROXY_STATE_FILENAME);
      await fs.writeFile(file, "{not json");
      const repaired = await ensureProxyEndpoint(stateDir);
      expect(repaired.port).toBe(DEFAULT_PROXY_PORT);
      expect(await readProxyEndpoint(stateDir)).toEqual(repaired);
      if (process.platform === "win32") return;
      await fs.rm(file);
      await fs.symlink(path.join(directory, "outside"), file);
      await expect(ensureProxyEndpoint(stateDir)).rejects.toThrow(/symbolic link|junction/);
    });
  });
});

describe("MCP wiring decisions", () => {
  test("wraps every stdio env_refs command and proxies remote credential flows", () => {
    const codex = ADAPTER_REGISTRY.codex;
    const antigravity = ADAPTER_REGISTRY.antigravity;
    expect(shouldExecMcp({ command: "node", env_refs: ["TOKEN"] })).toBe(true);
    expect(shouldExecMcp({ command: "node" })).toBe(false);
    expect(shouldProxyMcp({ url: "https://mcp.example/mcp", oauth: { mode: "proxy" } }, codex)).toBe(true);
    expect(shouldProxyMcp({ url: "https://mcp.example/mcp", header_refs: { "x-api-key": "API_TOKEN" } }, codex)).toBe(true);
    expect(shouldProxyMcp({ url: "https://mcp.example/mcp", bearer_env: "API_TOKEN" }, codex)).toBe(true);
    expect(shouldProxyMcp({ url: "https://mcp.example/mcp", oauth: { mode: "auto" } }, antigravity)).toBe(true);
    expect(shouldProxyMcp({ url: "https://mcp.example/mcp", auth: "oauth" }, antigravity)).toBe(true);
    expect(shouldProxyMcp({ url: "https://mcp.example/mcp", oauth: { mode: "native" } }, antigravity)).toBe(false);
    expect(shouldProxyMcp({ url: "https://mcp.example/mcp", oauth: { mode: "auto" } }, codex)).toBe(false);
    const defaults = defaultTroussePaths();
    expect(trousseExecArgs("demo", { storeRoot: defaults.storeRoot, stateDir: defaults.stateDir, machineId: "default" })).toEqual(["exec", "demo"]);
  });
});

describe("plan apply rollback wiring", () => {
  test("wraps stdio env_refs with trousse exec and round-trips without drift", async () => {
    await withTempDir(async (directory) => {
      const target = codexTarget(directory);
      const ctx = await contextFor(directory, {
        demo: { command: "node", args: ["server.js"], env: { VISIBLE: "plain" }, env_refs: ["GITHUB_TOKEN"] },
      }, [target]);
      const plan = await planMachine(ctx);
      expect(JSON.stringify(plan)).not.toContain("super-secret-value");
      const applied = await applyPlan(ctx, { expectedPlanDigest: plan.planDigest });
      expect(applied.plan.planDigest).toBe(plan.planDigest);
      const rendered = await fs.readFile(target.config, "utf8");
      expect(rendered).toContain('command = "trousse"');
      expect(rendered).toContain('"exec"');
      expect(rendered).toContain('"demo"');
      expect(rendered).toContain("--store");
      expect(rendered).toContain("--state-dir");
      expect(rendered).toContain("--machine");
      expect(rendered).toContain("GITHUB_TOKEN");
      expect(rendered).toContain("plain");
      expect(rendered).not.toContain("super-secret-value");
      expect(rendered).not.toContain('command = "node"');
      await expect(fs.access(path.join(ctx.stateDir, PROXY_STATE_FILENAME))).rejects.toThrow();
      const again = await planMachine(ctx);
      expect(mcpActions(again.actions).every((action) => action.action === "unchanged")).toBe(true);
      expect(again.conflicts).toEqual([]);
      const doctor = await runDoctor(ctx);
      expect(doctor.findings.some((finding) => finding.message.includes("GITHUB_TOKEN"))).toBe(false);
      await rollbackApplication(ctx, applied.applicationId);
      await expect(fs.access(target.config)).rejects.toThrow();
      const restored = await planMachine(ctx);
      expect(restored.planDigest).toBe(plan.planDigest);
    });
  });

  test("routes proxy, header, and antigravity auto MCPs through the stable local proxy", async () => {
    await withTempDir(async (directory) => {
      const codex = codexTarget(directory);
      const antigravity = antigravityTarget(directory);
      const ctx = await contextFor(directory, {
        proxied: { url: "https://mcp.example/mcp", oauth: { mode: "proxy" }, targets: ["codex"] },
        keyed: { url: "https://keys.example/mcp", header_refs: { "x-api-key": "API_TOKEN" }, targets: ["codex"] },
        bearer: { url: "https://bearer.example/mcp", bearer_env: "API_TOKEN", targets: ["codex"] },
        gravity: { url: "https://gravity.example/mcp", oauth: { mode: "auto" }, targets: ["antigravity"] },
        native: { url: "https://native.example/mcp", oauth: { mode: "native" }, targets: ["antigravity"] },
      }, [codex, antigravity]);
      const endpoint = { port: 40111, proxyToken: "trousse_proxy_sentinel_token" };
      await fs.mkdir(ctx.stateDir, { recursive: true });
      await fs.writeFile(path.join(ctx.stateDir, PROXY_STATE_FILENAME), `${JSON.stringify(endpoint)}\n`);
      const plan = await planMachine(ctx);
      expect(JSON.stringify(plan)).not.toContain(endpoint.proxyToken);
      expect(plan.warnings.some((warning) => warning.includes("for native"))).toBe(true);
      expect(plan.warnings.some((warning) => /for (proxied|keyed|bearer|gravity)/.test(warning))).toBe(false);
      const applied = await applyPlan(ctx, { expectedPlanDigest: plan.planDigest });
      const codexText = await fs.readFile(codex.config, "utf8");
      expect(codexText).toContain(`http://127.0.0.1:${endpoint.port}/mcp/proxied`);
      expect(codexText).toContain(`http://127.0.0.1:${endpoint.port}/mcp/keyed`);
      expect(codexText).toContain(`http://127.0.0.1:${endpoint.port}/mcp/bearer`);
      expect(codexText).toContain(PROXY_TOKEN_HEADER);
      expect(codexText).toContain(endpoint.proxyToken);
      expect(codexText).not.toContain("https://mcp.example/mcp");
      expect(codexText).not.toContain("https://keys.example/mcp");
      expect(codexText).not.toContain("API_TOKEN");
      expect(codexText).not.toContain("bearer_token_env_var");
      const codexDoc = await ADAPTER_REGISTRY.codex.readDocument(codex.config);
      const keyed = codexDoc.readEntries().find((entry) => entry.id === "keyed")?.value;
      expect(keyed?.["http_headers"]).toEqual({ [PROXY_TOKEN_HEADER]: endpoint.proxyToken });
      expect(keyed?.["env_http_headers"] ?? {}).toEqual({});
      expect(keyed?.["bearer_token_env_var"]).toBeUndefined();
      const gravityText = await fs.readFile(antigravity.config, "utf8");
      expect(gravityText).toContain(`http://127.0.0.1:${endpoint.port}/mcp/gravity`);
      expect(gravityText).toContain(endpoint.proxyToken);
      expect(gravityText).not.toContain("https://gravity.example/mcp");
      expect(gravityText).not.toContain("oauth");
      expect(gravityText).toContain("https://native.example/mcp");
      expect(gravityText).not.toContain("/mcp/native");
      const again = await planMachine(ctx);
      expect(mcpActions(again.actions).every((action) => action.action === "unchanged")).toBe(true);
      expect(again.conflicts).toEqual([]);
      const doctor = await runDoctor(ctx);
      expect(doctor.findings.map((finding) => finding.message)).toContain(DAEMON_PROXY_WARNING);
      expect(doctor.findings.some((finding) => finding.message.includes("API_TOKEN"))).toBe(false);
      expect(doctor.findings.some((finding) => finding.message.includes(endpoint.proxyToken))).toBe(false);
      await fs.writeFile(path.join(ctx.stateDir, "daemon.json"), JSON.stringify({ pid: process.pid, port: 1, proxyToken: "closed-port-token-value", startedAt: new Date().toISOString() }));
      expect((await runDoctor(ctx)).findings.map((finding) => finding.message)).toContain(DAEMON_PROXY_WARNING);
      await rollbackApplication(ctx, applied.applicationId);
      await expect(fs.access(codex.config)).rejects.toThrow();
      const restored = await planMachine(ctx);
      expect(restored.planDigest).toBe(plan.planDigest);
      expect(await readProxyEndpoint(ctx.stateDir)).toEqual(endpoint);
    });
  });

  test("still warns when an adapter cannot interpolate literal environment placeholders", async () => {
    await withTempDir(async (directory) => {
      const target = antigravityTarget(directory);
      const ctx = await contextFor(directory, {
        demo: { command: "tool", env: { MODE: "${HOME}" }, targets: ["antigravity"] },
      }, [target]);
      const plan = await planMachine(ctx);
      expect(plan.warnings.some((warning) => warning.includes("does not interpolate environment variables"))).toBe(true);
    });
  });

  test("does not warn about vault env refs that trousse exec resolves", async () => {
    await withTempDir(async (directory) => {
      const target = antigravityTarget(directory);
      const ctx = await contextFor(directory, {
        demo: { command: "tool", env_refs: ["TROUSSE_UNSET_ENV_REF_ZZ"], targets: ["antigravity"] },
      }, [target]);
      const plan = await planMachine(ctx);
      expect(plan.warnings.some((warning) => warning.includes("does not interpolate"))).toBe(false);
      const doctor = await runDoctor(ctx);
      expect(doctor.findings.some((finding) => finding.message.includes("TROUSSE_UNSET_ENV_REF_ZZ"))).toBe(false);
    });
  });
});
