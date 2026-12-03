import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { ADAPTER_REGISTRY } from "../src/adapters";
import { adoptItems, applyPlan, planMachine, rollbackApplication, runDoctor, type EngineContext } from "../src/engine";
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

const grokTarget = (directory: string) => ({
  id: "grok",
  adapter: "grok" as const,
  config: path.join(directory, ".grok", "config.toml"),
  skills: path.join(directory, ".grok", "skills"),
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

  test("rejects an invalid proxy file, tightens loose permissions, and refuses a symlink", async () => {
    await withTempDir(async (directory) => {
      const stateDir = path.join(directory, "state");
      await fs.mkdir(stateDir, { recursive: true });
      const file = path.join(stateDir, PROXY_STATE_FILENAME);
      await fs.writeFile(file, "{not json");
      await expect(readProxyEndpoint(stateDir)).rejects.toThrow(/invalid/);
      const token = "a".repeat(32);
      await fs.writeFile(file, `${JSON.stringify({ port: DEFAULT_PROXY_PORT, proxyToken: token })}\n`);
      if (process.platform !== "win32") {
        await fs.chmod(stateDir, 0o755);
        await fs.chmod(file, 0o644);
        expect(await readProxyEndpoint(stateDir)).toEqual({ port: DEFAULT_PROXY_PORT, proxyToken: token });
        expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
        expect((await fs.stat(stateDir)).mode & 0o077).toBe(0);
      }
      if (process.platform === "win32") return;
      await fs.rm(file);
      await fs.symlink(path.join(directory, "outside"), file);
      await expect(readProxyEndpoint(stateDir)).rejects.toThrow(/symbolic link|junction|regular file/);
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
    expect(shouldProxyMcp({ url: "https://mcp.example/mcp", auth: "oauth" }, antigravity)).toBe(false);
    expect(shouldProxyMcp({ url: "https://mcp.example/mcp", oauth: { mode: "native" } }, antigravity)).toBe(false);
    expect(shouldProxyMcp({ url: "https://mcp.example/mcp", oauth: { mode: "auto" } }, codex)).toBe(false);
    const defaults = defaultTroussePaths();
    expect(trousseExecArgs("demo", { storeRoot: defaults.storeRoot, stateDir: defaults.stateDir, machineId: "default" }, "codex")).toEqual(["exec", "demo", "--trousse-managed", "--adapter", "codex"]);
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
      expect(rendered).toContain("--adapter");
      expect(rendered).toContain("--store");
      expect(rendered).toContain("--state-dir");
      expect(rendered).toContain("--machine");
      expect(rendered).toContain("GITHUB_TOKEN");
      expect(rendered).not.toContain("plain");
      expect(rendered).not.toContain("cwd");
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
      await fs.mkdir(antigravity.skills, { recursive: true });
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
      expect(codexText).toContain(`http://127.0.0.1:${endpoint.port}/mcp/codex/proxied`);
      expect(codexText).toContain(`http://127.0.0.1:${endpoint.port}/mcp/codex/keyed`);
      expect(codexText).toContain(`http://127.0.0.1:${endpoint.port}/mcp/codex/bearer`);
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
      expect(gravityText).toContain(`http://127.0.0.1:${endpoint.port}/mcp/antigravity/gravity`);
      expect(gravityText).toContain(endpoint.proxyToken);
      expect(gravityText).not.toContain("https://gravity.example/mcp");
      expect(gravityText).not.toContain("oauth");
      expect(gravityText).toContain("https://native.example/mcp");
      expect(gravityText).not.toContain("/mcp/antigravity/native");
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

  test("Grok Build proxy writes TOML and readback never treats proxy credentials as adoptable config", async () => {
    await withTempDir(async (directory) => {
      const target = grokTarget(directory);
      const ctx = await contextFor(directory, {
        proxied: { url: "https://mcp.example/mcp", oauth: { mode: "proxy" }, targets: ["grok"] },
      }, [target]);
      const endpoint = { port: 40142, proxyToken: "grok-proxy-fixture-token" };
      await fs.mkdir(ctx.stateDir, { recursive: true });
      await fs.writeFile(path.join(ctx.stateDir, PROXY_STATE_FILENAME), `${JSON.stringify(endpoint)}\n`);
      const plan = await planMachine(ctx);
      expect(JSON.stringify(plan)).not.toContain(endpoint.proxyToken);
      await applyPlan(ctx, { expectedPlanDigest: plan.planDigest });
      const doc = await ADAPTER_REGISTRY.grok.readDocument(target.config);
      const entry = doc.readEntries().find((item) => item.id === "proxied")?.value;
      expect(entry?.["url"]).toBe(`http://127.0.0.1:${endpoint.port}/mcp/grok/proxied`);
      expect(entry?.["headers"]).toEqual({ [PROXY_TOKEN_HEADER]: endpoint.proxyToken });
      expect(entry?.["enabled"]).toBe(true);
      const fresh = path.join(directory, "fresh");
      const machineId = await createStore(fresh, {});
      const adopted = await adoptItems({ storeRoot: fresh, stateDir: path.join(directory, "adopt-state"), machineId, targets: [target] });
      expect(adopted.adopted).toEqual([]);
      expect(adopted.skipped).toContain("grok/proxied: already managed by Trousse proxy/exec");
      const manifest = await fs.readFile(path.join(fresh, "machines", machineId, "config.json"), "utf8");
      expect(manifest).not.toContain(endpoint.proxyToken);
    });
  });

  test("still warns when an adapter cannot interpolate literal environment placeholders", async () => {
    await withTempDir(async (directory) => {
      const target = antigravityTarget(directory);
      await fs.mkdir(target.skills, { recursive: true });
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

  test("does not expose the proxy token on any plan property", async () => {
    await withTempDir(async (directory) => {
      const target = codexTarget(directory);
      const ctx = await contextFor(directory, { demo: { url: "https://mcp.example/mcp", oauth: { mode: "proxy" }, targets: ["codex"] } }, [target]);
      const plan = await planMachine(ctx);
      const token = (await readProxyEndpoint(ctx.stateDir))!.proxyToken;
      const names = Object.getOwnPropertyNames(plan);
      expect(names).not.toContain("plannedOutputs");
      for (const name of names) {
        const value = (plan as unknown as Record<string, unknown>)[name];
        expect(JSON.stringify(value) ?? "").not.toContain(token);
      }
      for (const symbol of Object.getOwnPropertySymbols(plan)) {
        const value = (plan as unknown as Record<symbol, unknown>)[symbol];
        expect(JSON.stringify(value) ?? "").not.toContain(token);
      }
    });
  });

  test("adopt skips generated proxy and exec entries", async () => {
    await withTempDir(async (directory) => {
      const target = codexTarget(directory);
      const ctx = await contextFor(directory, {
        wrapped: { command: "node", args: ["server.js"], env_refs: ["GITHUB_TOKEN"], targets: ["codex"] },
        proxied: { url: "https://mcp.example/mcp", oauth: { mode: "proxy" }, targets: ["codex"] },
      }, [target]);
      await fs.mkdir(ctx.stateDir, { recursive: true });
      const token = "b".repeat(32);
      await fs.writeFile(path.join(ctx.stateDir, PROXY_STATE_FILENAME), `${JSON.stringify({ port: 40123, proxyToken: token })}\n`);
      await applyPlan(ctx);
      const fresh = path.join(directory, "fresh");
      const machineId = await createStore(fresh, {});
      const adopted = await adoptItems({ storeRoot: fresh, stateDir: path.join(directory, "adopt-state"), machineId, targets: [target] });
      expect(adopted.adopted).toEqual([]);
      expect(adopted.skipped.filter((item) => item.includes("already managed by Trousse proxy/exec"))).toHaveLength(2);
      const manifest = await fs.readFile(path.join(fresh, "machines", machineId, "config.json"), "utf8");
      expect(manifest).not.toContain(token);
      expect(manifest).not.toContain("exec");
    });
  });

  test("applies a relative cwd once through the adapter-specific exec spec", async () => {
    await withTempDir(async (directory) => {
      await fs.mkdir(path.join(directory, "child"), { recursive: true });
      await fs.mkdir(path.join(directory, "codex-dir"), { recursive: true });
      const target = codexTarget(directory);
      const ctx = await contextFor(directory, {
        demo: {
          command: process.execPath,
          args: ["-e", "process.stdout.write(process.cwd())"],
          cwd: "child",
          env: { VISIBLE: "plain" },
          env_refs: ["GITHUB_TOKEN"],
          overrides: { codex: { cwd: "codex-dir" } },
        },
      }, [target]);
      await applyPlan(ctx);
      const rendered = await fs.readFile(target.config, "utf8");
      expect(rendered).toContain("--adapter");
      expect(rendered).toContain("codex");
      expect(rendered).not.toContain("codex-dir");
      expect(rendered).not.toContain("child");
      expect(rendered).not.toContain("plain");
      const { resolveScope } = await import("../src/resolver");
      const scope = await resolveScope(ctx.storeRoot, ctx.machineId);
      const spec = scope.mcps["demo"]!.specs.codex!;
      expect(spec.cwd).toBe("codex-dir");
      const code = `import { execStdioMcp } from ${JSON.stringify(path.resolve("packages/proxy/src/exec.ts"))};\nconst result = await execStdioMcp({ command: ${JSON.stringify(process.execPath)}, args: ["-e", "process.stdout.write(process.cwd())"], cwd: ${JSON.stringify(spec.cwd)}, env_refs: ["GITHUB_TOKEN"] }, { secrets: { GITHUB_TOKEN: "x" } }, { stdio: "pipe", baseEnv: process.env });\nprocess.stdout.write(typeof result === "number" ? String(result) : result.stdout);\n`;
      const child = Bun.spawn([process.execPath, "-e", code], { cwd: directory, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(exitCode, stderr).toBe(0);
      expect(await fs.realpath(stdout)).toBe(await fs.realpath(path.join(directory, "codex-dir")));
    });
  });

  test("refuses to proxy legacy SSE and leaves bare oauth auth on the harness", async () => {
    await withTempDir(async (directory) => {
      const target = codexTarget(directory);
      const sse = await contextFor(directory, { demo: { url: "https://mcp.example/mcp", transport: "sse", header_refs: { "x-api-key": "API_TOKEN" }, targets: ["codex"] } }, [target]);
      await expect(planMachine(sse)).rejects.toThrow(/legacy SSE/);
      const native = await contextFor(path.join(directory, "native"), { demo: { url: "https://mcp.example/mcp", auth: "oauth", targets: ["antigravity"] } }, [antigravityTarget(path.join(directory, "native"))]);
      await applyPlan(native);
      const rendered = await fs.readFile(antigravityTarget(path.join(directory, "native")).config, "utf8");
      expect(rendered).toContain("https://mcp.example/mcp");
      expect(rendered).not.toContain("127.0.0.1");
    });
  });

  test("doctor ignores a null daemon record and reports an invalid proxy file", async () => {
    await withTempDir(async (directory) => {
      const target = codexTarget(directory);
      const ctx = await contextFor(directory, { demo: { url: "https://mcp.example/mcp", oauth: { mode: "proxy" }, targets: ["codex"] } }, [target]);
      await fs.mkdir(ctx.stateDir, { recursive: true });
      await fs.writeFile(path.join(ctx.stateDir, "daemon.json"), "null");
      await fs.writeFile(path.join(ctx.stateDir, PROXY_STATE_FILENAME), "{");
      const doctor = await runDoctor(ctx);
      expect(doctor.findings.map((finding) => finding.message)).toContain(DAEMON_PROXY_WARNING);
      expect(doctor.findings.some((finding) => finding.message.includes("proxy.json"))).toBe(true);
    });
  });

  test("adopt skips generated wrappers for arbitrary executable names and keeps unrelated commands", async () => {
    await withTempDir(async (directory) => {
      const target = codexTarget(directory);
      const ctx = await contextFor(directory, {
        wrapped: { command: "node", args: ["server.js"], env_refs: ["GITHUB_TOKEN"], targets: ["codex"] },
      }, [target]);
      await applyPlan({ ...ctx, trousseExecutable: "/opt/bin/mcp-launcher" });
      const rendered = await fs.readFile(target.config, "utf8");
      expect(rendered).toContain('command = "/opt/bin/mcp-launcher"');
      expect(rendered).toContain("--trousse-managed");
      await fs.appendFile(
        target.config,
        '\n[mcp_servers.foreign]\ncommand = "my-mcp-cli"\nargs = ["exec", "demo", "--adapter", "codex"]\n'
        + '\n[mcp_servers.trousse_tools]\ncommand = "trousse-tools"\nargs = ["exec", "demo", "--adapter", "codex"]\n',
      );
      const fresh = path.join(directory, "fresh");
      const machineId = await createStore(fresh, {});
      const adopted = await adoptItems({ storeRoot: fresh, stateDir: path.join(directory, "adopt-state"), machineId, targets: [target] });
      expect(adopted.adopted).toContain("codex/foreign");
      expect(adopted.adopted).toContain("codex/trousse_tools");
      expect(adopted.skipped.some((item) => item.includes("wrapped") && item.includes("already managed by Trousse proxy/exec"))).toBe(true);
      expect(adopted.skipped.some((item) => item.includes("foreign") || item.includes("trousse_tools"))).toBe(false);
      const manifest = await fs.readFile(path.join(fresh, "machines", machineId, "config.json"), "utf8");
      expect(manifest).toContain("my-mcp-cli");
      expect(manifest).toContain("trousse-tools");
      expect(manifest).not.toContain("mcp-launcher");
    });
  });
});
