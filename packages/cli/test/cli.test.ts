import { expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const runCli = async (args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
  const child = Bun.spawn([process.execPath, path.resolve("packages/cli/src/index.ts"), ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
};

test("CLI initializes a store and emits JSON plan output", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "trousse-cli-test-"));
  try {
    const store = path.join(directory, "store");
    const state = path.join(directory, "state");
    const init = await runCli(["--store", store, "--state-dir", state, "--json", "init"]);
    expect(init.code).toBe(0);
    const plan = await runCli(["--store", store, "--state-dir", state, "--json", "plan"]);
    expect(plan.code).toBe(0);
    expect(JSON.parse(plan.stdout)).toHaveProperty("planDigest");
    await fs.writeFile(path.join(store, "shared", "conflict.sync-conflict-20260101-000000.json"), "{}\n");
    const blocked = await runCli(["--store", store, "--state-dir", state, "--json", "plan"]);
    expect(blocked.code).toBe(2);
    expect(JSON.parse(blocked.stderr)).toHaveProperty("error", "SyncConflictError");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
