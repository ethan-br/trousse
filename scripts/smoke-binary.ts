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
  const parsed = JSON.parse(service) as { command?: unknown };
  if (!Array.isArray(parsed.command) || parsed.command.some(part => typeof part !== "string")) throw new Error("daemon install did not return a service command");
  const child = Bun.spawn(parsed.command as string[], { cwd: temp, stdout: "ignore", stderr: "ignore" });
  try {
    let running = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const statusText = await run(["daemon", "status", "--json", "--store", path.join(temp, "store"), "--state-dir", path.join(temp, "state")], temp);
      const status = JSON.parse(statusText) as { running?: boolean; proxyToken?: unknown };
      if (status.proxyToken !== undefined) throw new Error("daemon status leaked proxyToken");
      if (status.running === true) { running = true; break; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!running) throw new Error("emitted daemon service command did not start");
    const stopped = await run(["daemon", "stop", "--json", "--store", path.join(temp, "store"), "--state-dir", path.join(temp, "state")], temp);
    if (!(JSON.parse(stopped) as { stopped?: boolean }).stopped) throw new Error("daemon stop did not stop the emitted service command");
    await Promise.race([child.exited, new Promise((_, reject) => setTimeout(() => reject(new Error("daemon process did not exit after stop")), 5000))]);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
  }
} finally { await rm(temp, { recursive: true, force: true }); }
