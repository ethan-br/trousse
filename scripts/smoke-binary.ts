import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const binary = Bun.argv[2] ?? process.env.TROUSSE_SMOKE_BINARY ?? path.join(root, "dist", process.platform === "win32" ? "trousse.exe" : "trousse");
const run = async (args: string[], cwd: string) => {
  const child = Bun.spawn([binary, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  if (code !== 0) throw new Error(`compiled binary failed (${code}): ${stderr || stdout}`);
  return stdout;
};
const temp = await mkdtemp(path.join(os.tmpdir(), "trousse-binary-smoke-"));
try {
  const help = await run(["--help"], temp); if (!help.includes("Commands:")) throw new Error("compiled binary help is missing");
  const result = await run(["init", "--json", "--store", path.join(temp, "store"), "--state-dir", path.join(temp, "state"), "--config-dir", temp], temp);
  if (!result.includes('"machineId"')) throw new Error("compiled binary init did not return JSON");
  const service = await run(["daemon", "install", "--dry-run", "--json", "--store", path.join(temp, "store"), "--state-dir", path.join(temp, "state")], temp);
  if (service.includes("/$bunfs/")) throw new Error("compiled binary service command contains an embedded filesystem path");
} finally { await rm(temp, { recursive: true, force: true }); }
