import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateVaultKey, parseVaultKey, encryptVaultPayload, decryptVaultPayload, saveVault, loadVault, makeVaultService, type VaultPayload } from "../src/vault";
import { makeLiveKeychain } from "../src/keychain";
import { resolveStdioEnv } from "../src/exec";
import { startHttpProxy } from "../src/http-proxy";
import { authorizeOAuth, ensureFreshToken, registerOAuthClient, type RefreshLease } from "../src/oauth";
import { Effect } from "effect";

describe("encrypted vault", () => {
  test("round-trips secrets including __proto__, rejects wrong key and tampering", async () => {
    const key = generateVaultKey(); expect(parseVaultKey(key)).toHaveLength(32);
    const secrets = Object.create(null) as Record<string, string>; secrets.__proto__ = "safe";
    const payload: VaultPayload = { secrets, oauth: Object.create(null) as VaultPayload["oauth"] };
    const env = await encryptVaultPayload(key, payload, { vaultId: "vault-a", revision: 4 });
    expect((await decryptVaultPayload(key, env)).secrets["__proto__"]).toBe("safe");
    await expect(decryptVaultPayload(generateVaultKey(), env)).rejects.toThrow();
    await expect(decryptVaultPayload(key, { ...env, revision: 5 })).rejects.toThrow();
    await expect(decryptVaultPayload(key, { ...env, ciphertext: `${env.ciphertext.slice(0, -1)}A` })).rejects.toThrow();
  });
  test("writes with 0600 and enforces optimistic revisions", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-vault-")); const file = path.join(dir, "vault.enc.json"); const key = generateVaultKey();
    try {
      const first = await saveVault(file, key, { secrets: { token: "value" }, oauth: {} });
      expect((await stat(file)).mode & 0o777).toBe(0o600); expect((await loadVault(file, key)).payload.secrets.token).toBe("value");
      await expect(saveVault(file, key, first.payload, { expectedRevision: 0 })).rejects.toThrow("revision conflict");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test("service names never expose secret values", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-service-")); const key = generateVaultKey(); const svc = makeVaultService(path.join(dir, "vault"), key);
    try { await Effect.runPromise(svc.setSecret("token", "super-secret")); expect(await Effect.runPromise(svc.listSecretNames())).toEqual(["token"]); } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("keychain and stdio", () => {
  test("uses env key and rejects permissive Linux keyfiles", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-keychain-")); const key = generateVaultKey();
    try {
      const env = makeLiveKeychain({ configDir: dir, platform: "linux", env: { TROUSSE_VAULT_KEY: key } }); expect(await env.getVaultKey()).toBe(key);
      const fallback = makeLiveKeychain({ configDir: dir, platform: "linux", env: {}, commandRunner: async () => { throw new Error("no keyring"); } });
      await fallback.setVaultKey(key); expect(await fallback.getVaultKey()).toBe(key);
      const fs = await import("node:fs/promises"); await fs.chmod(path.join(dir, "vault.key"), 0o644); await expect(fallback.getVaultKey()).rejects.toThrow("permissions");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test("routes platform operations through the injectable runner", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "trousse-os-keychain-")); const key = generateVaultKey(); const seen: string[] = [];
    try {
      const mac = makeLiveKeychain({ configDir: dir, platform: "darwin", env: {}, commandRunner: async (cmd, args) => { seen.push(`${cmd} ${args[0]}`); return { code: 0, stdout: args[0] === "find-generic-password" ? `${key}\n` : "", stderr: "" }; } });
      expect(await mac.getVaultKey()).toBe(key); await mac.setVaultKey(key); expect(seen).toEqual(["security find-generic-password", "security add-generic-password"]);
      const linux = makeLiveKeychain({ configDir: dir, platform: "linux", env: {}, commandRunner: async (cmd, args) => { seen.push(`${cmd} ${args[0]}`); return { code: 0, stdout: `${key}\n`, stderr: "" }; } });
      expect(await linux.getVaultKey()).toBe(key); expect(seen.at(-1)).toBe("secret-tool lookup");
      await Bun.write(path.join(dir, "vault.dpapi"), "protected");
      const windows = makeLiveKeychain({ configDir: dir, platform: "win32", env: {}, commandRunner: async (cmd) => { seen.push(cmd); return { code: 0, stdout: `${key}\n`, stderr: "" }; } });
      expect(await windows.getVaultKey()).toBe(key); expect(seen.at(-1)).toBe("powershell");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test("resolves required MCP refs and fails closed when missing", () => {
    expect(resolveStdioEnv({ command: "x", env_refs: ["TOKEN"] }, { secrets: {} }, { TOKEN: "base" }).TOKEN).toBe("base");
    expect(() => resolveStdioEnv({ command: "x", env_refs: ["TOKEN"] }, { secrets: {} }, {})).toThrow();
  });
  test("executes a real Bun stdio command with vault-injected environment", async () => {
    const code = await (await import("../src/exec")).execStdioMcp({ command: process.execPath, args: ["-e", "process.exit(process.env.MCP_SECRET === 'resolved' ? 0 : 9)"], env_refs: ["MCP_SECRET"] }, { secrets: { MCP_SECRET: "resolved" } }, { stdio: "pipe" });
    expect(code).toBe(0);
  });
});

describe("local HTTP proxy", () => {
  test("enforces loopback bearer and forwards MCP calls", async () => {
    const svc = makeVaultService(path.join(os.tmpdir(), `proxy-${crypto.randomUUID()}`), generateVaultKey());
    const server = startHttpProxy({ mcps: { demo: { url: "https://mcp.example/mcp" } }, vault: svc, loopbackToken: "test-token", fetcher: async (_input, init) => new Response(JSON.stringify({ auth: new Headers(init?.headers).get("authorization") }), { headers: { "content-type": "application/json" } }) });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      expect((await fetch(`${base}/mcp/demo`)).status).toBe(401);
      expect((await fetch(`${base}/mcp/demo`, { headers: { authorization: "Bearer test-token", origin: "https://example.com" } })).status).toBe(403);
      const response = await fetch(`${base}/mcp/demo`, { headers: { authorization: "Bearer test-token" } }); expect(response.status).toBe(200);
    } finally { server.stop(true); }
  });
  test("injects vault header references and preserves event-stream responses", async () => {
    const file = path.join(os.tmpdir(), `proxy-${crypto.randomUUID()}`); const vault = makeVaultService(file, generateVaultKey()); await Effect.runPromise(vault.setSecret("API_TOKEN", "secret-value"));
    const server = startHttpProxy({ mcps: { demo: { url: "https://mcp.example/mcp", header_refs: { "x-api-key": "API_TOKEN" } } }, vault, loopbackToken: "auth", fetcher: async (_input, init) => {
      expect(new Headers(init?.headers).get("x-api-key")).toBe("secret-value"); return new Response("data: hello\n\n", { headers: { "content-type": "text/event-stream" } });
    } });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/mcp/demo`, { headers: { authorization: "Bearer auth" } }); expect(response.headers.get("content-type")).toBe("text/event-stream"); expect(await response.text()).toContain("data: hello");
    } finally { server.stop(true); await rm(file, { force: true }); }
  });
  test("refreshes an OAuth token once after an upstream 401", async () => {
    let mcpCalls = 0; let refreshCalls = 0; let port = 0;
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/token") { refreshCalls += 1; return Response.json({ access_token: "fresh-token", refresh_token: "refresh-2", expires_in: 3600 }); }
      mcpCalls += 1; return request.headers.get("authorization") === "Bearer fresh-token" ? new Response("ok") : new Response("unauthorized", { status: 401 });
    } }); port = upstream.port!;
    const directory = await mkdtemp(path.join(os.tmpdir(), "trousse-refresh-")); const vault = makeVaultService(path.join(directory, "vault"), generateVaultKey());
    await Effect.runPromise(vault.setOAuthToken("demo", { accessToken: "old-token", refreshToken: "refresh", tokenType: "Bearer", expiresAt: new Date(Date.now() + 60_000).toISOString(), tokenEndpoint: `http://127.0.0.1:${port}/token`, registrationMode: "dcr", updatedAt: new Date().toISOString() }));
    const proxy = startHttpProxy({ mcps: { demo: { url: `http://127.0.0.1:${port}/mcp`, oauth: { mode: "proxy" } }, }, vault, loopbackToken: "local-token" });
    try { const response = await fetch(`http://127.0.0.1:${proxy.port}/mcp/demo`, { headers: { authorization: "Bearer local-token" } }); expect(response.status).toBe(200); expect(mcpCalls).toBe(2); expect(refreshCalls).toBe(1); }
    finally { proxy.stop(true); upstream.stop(true); await rm(directory, { recursive: true, force: true }); }
  });
});

describe("OAuth flow", () => {
  test("discovers metadata, registers with PKCE, receives callback and stores tokens", async () => {
    const urls: string[] = []; let port = 0; let authUrl = "";
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
      const url = new URL(request.url); urls.push(url.pathname);
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ authorization_servers: [`http://127.0.0.1:${port}`] });
      if (url.pathname === "/.well-known/oauth-authorization-server") return Response.json({ registration_endpoint: `http://127.0.0.1:${port}/register`, authorization_endpoint: `http://127.0.0.1:${port}/authorize`, token_endpoint: `http://127.0.0.1:${port}/token` });
      if (url.pathname === "/register") return Response.json({ client_id: "client-1" }, { status: 201 });
      if (url.pathname === "/token") return Response.json({ access_token: "access", refresh_token: "refresh", token_type: "Bearer", expires_in: 3600 });
      return new Response("Not found", { status: 404 });
    } }); port = server.port!;
    const directory = await mkdtemp(path.join(os.tmpdir(), "trousse-oauth-")); const vault = makeVaultService(path.join(directory, "vault"), generateVaultKey());
    try {
      const token = await authorizeOAuth("demo", `http://127.0.0.1:${port}/mcp`, vault, { callbackTimeoutMs: 1000, openAuthorizationUrl: async (url) => {
        authUrl = url; const parsed = new URL(url); const callback = new URL(parsed.searchParams.get("redirect_uri")!); callback.searchParams.set("state", parsed.searchParams.get("state")!); callback.searchParams.set("code", "auth-code"); await fetch(callback);
      } });
      if ("status" in token) throw new Error("unexpected OAuth fallback");
      expect(token.accessToken).toBe("access"); expect(new URL(authUrl).searchParams.get("code_challenge_method")).toBe("S256"); expect(urls).toContain("/register");
      const calls: string[] = []; const lease: RefreshLease = { acquire: async () => "lease", release: async (_id, t) => { calls.push(t); } };
      const refreshed = await ensureFreshToken("demo", vault, { lease, fetcher: async () => Response.json({ access_token: "fresh", expires_in: 3600 }) }); expect(refreshed.accessToken).toBe("access");
      await Effect.runPromise(vault.setOAuthToken("demo", { ...token, expiresAt: new Date(0).toISOString() }));
      const renewed = await ensureFreshToken("demo", vault, { lease, fetcher: async () => Response.json({ access_token: "fresh", refresh_token: "refresh-2", expires_in: 3600 }) }); expect(renewed.accessToken).toBe("fresh"); expect(calls).toEqual(["lease"]);
    } finally { server.stop(true); await rm(directory, { recursive: true, force: true }); }
  });
  test("returns a typed native fallback when DCR is forbidden", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: "invalid_client_metadata" }, { status: 403 }) });
    try { const result = await registerOAuthClient({ registration_endpoint: `http://127.0.0.1:${server.port}/register` }, "http://127.0.0.1:1234/callback"); expect("status" in result && result.status).toBe("native-fallback"); }
    finally { server.stop(true); }
  });
});
