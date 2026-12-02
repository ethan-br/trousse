import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateVaultKey } from "@trousse/proxy";

const cli = path.resolve(import.meta.dir, "../src/index.ts");
const run = async (home: string, args: string[], input?: string, vaultKey?: string, extraEnv: Record<string, string> = {}) => {
  const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv, ...(vaultKey ? { TROUSSE_VAULT_KEY: vaultKey } : {}) }, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { stdout, stderr, exitCode };
};

describe("integrated CLI commands", () => {
  test("handles vault input, daemon status, Hub invites, and option validation", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "trousse-cli-integration-"));
    const vaultKey = generateVaultKey();
    try {
      const vault = await run(home, ["vault", "set", "API_KEY", "--store", path.join(home, "store"), "--state-dir", path.join(home, "state")], "secret-value\n", vaultKey);
      expect(vault.exitCode).toBe(0); expect(vault.stdout).not.toContain("secret-value");
      const listed = await run(home, ["vault", "list", "--store", path.join(home, "store"), "--state-dir", path.join(home, "state")], undefined, vaultKey); expect(listed.stdout).toContain("API_KEY"); expect(listed.stdout).not.toContain("secret-value");
      const status = await run(home, ["daemon", "status", "--state-dir", path.join(home, "missing-state")]); expect(status.exitCode).toBe(0); expect(status.stdout).toContain("false");
      const invite = await run(home, ["hub", "invite", "peer-a", "--db", path.join(home, "hub.sqlite")]); expect(invite.exitCode).toBe(0); expect(invite.stdout).toContain("token");
      const invalid = await run(home, ["ui", "--port", "70000"]); expect(invalid.exitCode).toBe(2); expect(invalid.stderr).toContain("--port");
      const badFlag = await run(home, ["serve", "--trust-proxy"]); expect(badFlag.exitCode).toBe(2); expect(badFlag.stderr).toContain("passphrase-env");
    } finally { await rm(home, { recursive: true, force: true }); }
  }, 30_000);

  test("joins a Hub using the invite token and persists only the peer credentials", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "trousse-cli-join-")); const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
      if (new URL(request.url).pathname !== "/api/hub/join") return new Response("no", { status: 404 });
      return Response.json({ hubUrl: "http://127.0.0.1", machineId: "joined", token: "peer-secret-token" });
    } });
    try {
      const result = await run(home, ["join", `http://127.0.0.1:${server.port}`, "--token-env", "TROUSSE_JOIN_TOKEN", "--machine", "joined"], undefined, undefined, { TROUSSE_JOIN_TOKEN: "invite-value" });
      expect(result.exitCode).toBe(0); expect(result.stdout).toContain("joined"); expect(result.stdout).not.toContain("peer-secret-token");
      const legacy = await run(home, ["join", `http://127.0.0.1:${server.port}`, "--token", "invite-value", "--machine", "joined"]); expect(legacy.exitCode).toBe(2); expect(legacy.stderr).toContain("option --token is not valid");
      const stored = await Bun.file(path.join(home, ".trousse", "state", "hub-credentials.json")).text(); expect(stored).toContain("peer-secret-token");
    } finally { server.stop(true); await rm(home, { recursive: true, force: true }); }
  }, 30_000);
});
