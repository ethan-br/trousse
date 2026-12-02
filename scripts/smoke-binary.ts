import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const binary = path.resolve(Bun.argv[2] ?? process.env.TROUSSE_SMOKE_BINARY ?? path.join(root, "dist", process.platform === "win32" ? "trousse.exe" : "trousse"));
type Child = { exitCode: number | null; kill: (signal?: NodeJS.Signals) => void; exited: Promise<number> };
const stopChild = async (child: Child): Promise<void> => {
  const signal = (name: NodeJS.Signals) => {
    if (child.exitCode !== null) return;
    try { child.kill(name); } catch { /* already exited */ }
  };
  const wait = async (timeoutMs: number): Promise<boolean> => {
    if (child.exitCode !== null) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = await Promise.race([
      child.exited.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
    if (timer) clearTimeout(timer);
    return stopped || child.exitCode !== null;
  };
  if (child.exitCode === null) {
    signal("SIGTERM");
    if (!(await wait(5_000))) signal("SIGKILL");
  }
  await child.exited;
};
const run = async (args: string[], cwd: string) => {
  const child = Bun.spawn([binary, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  if (code !== 0) throw new Error(`compiled binary failed (${code}): ${stderr || stdout}`);
  return stdout;
};
const readAll = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) text += decoder.decode(value, { stream: true });
    }
  } catch { /* closed when the process exits */ }
  finally { try { reader.releaseLock(); } catch { /* already released */ } }
  return text + decoder.decode();
};
const readListenUrl = async (stdout: ReadableStream<Uint8Array>, exited: Promise<number>): Promise<string> => {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + 20_000;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for the ui listen url\n${buffer}`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pending = reader.read().then(
        (result) => ({ type: "data" as const, result }),
        (error: unknown) => ({ type: "read-error" as const, error }),
      );
      const outcome = await Promise.race([
        pending,
        new Promise<{ type: "timeout" }>((resolve) => { timer = setTimeout(() => resolve({ type: "timeout" }), remaining); }),
        exited.then((code) => ({ type: "exit" as const, code })),
      ]);
      if (timer) clearTimeout(timer);
      if (outcome.type === "timeout") throw new Error(`timed out waiting for the ui listen url\n${buffer}`);
      if (outcome.type === "read-error") throw outcome.error;
      if (outcome.type === "exit") {
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        const drained = await Promise.race([
          pending,
          new Promise<{ type: "read-error"; error: Error }>((resolve) => { drainTimer = setTimeout(() => resolve({ type: "read-error", error: new Error("stdout drain timed out") }), 250); }),
        ]);
        if (drainTimer) clearTimeout(drainTimer);
        if (drained.type === "data" && drained.result.value) buffer += decoder.decode(drained.result.value);
        throw new Error(`ui exited (${outcome.code}) before printing a listen url\n${buffer}`);
      }
      if (outcome.result.done) throw new Error(`ui stdout closed before printing a listen url\n${buffer}`);
      buffer += decoder.decode(outcome.result.value, { stream: true });
      const match = buffer.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match?.[0]) return match[0];
    }
  } finally { await reader.cancel().catch(() => undefined); }
};
const assertEmbeddedUi = async (url: string): Promise<void> => {
  const home = await fetch(`${url}/`, { signal: AbortSignal.timeout(20_000) });
  const html = await home.text();
  if (home.status !== 200 || (!html.includes('<div id="root"') && !html.includes("<title>"))) throw new Error(`GET / did not return the Trousse SPA (${home.status})`);
  const me = await fetch(`${url}/api/auth/me`, { signal: AbortSignal.timeout(20_000) });
  const auth = await me.json() as { authenticated?: unknown; csrfToken?: unknown };
  const setCookies = typeof me.headers.getSetCookie === "function" ? me.headers.getSetCookie() : [];
  const setCookie = setCookies.find((value) => value.toLowerCase().includes("trousse_ui=")) ?? me.headers.get("set-cookie") ?? "";
  if (me.status !== 200 || auth.authenticated !== true || typeof auth.csrfToken !== "string" || auth.csrfToken.length === 0 || !setCookie.toLowerCase().includes("trousse_ui=")) throw new Error(`GET /api/auth/me did not establish a session (${me.status})`);
  const inventoryResponse = await fetch(`${url}/api/inventory`, { headers: { cookie: setCookie.split(";")[0] ?? "" }, signal: AbortSignal.timeout(20_000) });
  const inventory = await inventoryResponse.json() as { mode?: unknown };
  if (inventoryResponse.status !== 200 || inventory.mode !== "folder") throw new Error(`GET /api/inventory did not return folder mode (${inventoryResponse.status}, mode=${String(inventory.mode)})`);
};
const temp = await mkdtemp(path.join(os.tmpdir(), "trousse-binary-smoke-"));
let daemonProcess: Child | undefined;
let uiProcess: Child | undefined;
try {
  const help = await run(["--help"], temp); if (!help.includes("Commands:")) throw new Error("compiled binary help is missing");
  const result = await run(["init", "--json", "--store", path.join(temp, "store"), "--state-dir", path.join(temp, "state"), "--config-dir", temp], temp);
  if (!result.includes('"machineId"')) throw new Error("compiled binary init did not return JSON");
  const service = await run(["daemon", "install", "--dry-run", "--json", "--store", path.join(temp, "store"), "--state-dir", path.join(temp, "state")], temp);
  if (service.includes("/$bunfs/")) throw new Error("compiled binary service command contains an embedded filesystem path");
  const parsed = JSON.parse(service) as { command?: unknown };
  if (!Array.isArray(parsed.command) || parsed.command.some(part => typeof part !== "string")) throw new Error("daemon install did not return a service command");
  daemonProcess = Bun.spawn(parsed.command as string[], { cwd: temp, stdout: "ignore", stderr: "ignore" });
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exited = await Promise.race([
      daemonProcess.exited.then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 5_000); }),
    ]);
    if (timer) clearTimeout(timer);
    if (!exited && daemonProcess.exitCode === null) throw new Error("daemon process did not exit after stop");
  } finally {
    await stopChild(daemonProcess);
  }
  const ui = Bun.spawn([binary, "ui", "--port", "0", "--store", path.join(temp, "store"), "--state-dir", path.join(temp, "state"), "--config-dir", temp], { cwd: temp, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  uiProcess = ui;
  if (!ui.stdout || !ui.stderr) throw new Error("ui pipes were not created");
  const stderrText = readAll(ui.stderr);
  try {
    const url = await readListenUrl(ui.stdout, ui.exited);
    await assertEmbeddedUi(url);
  } catch (error) {
    await stopChild(ui);
    const stderr = await stderrText.catch(() => "");
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(stderr ? `${message}\n${stderr}` : message);
  } finally {
    await stopChild(ui);
    await stderrText.catch(() => undefined);
  }
} finally {
  try {
    if (daemonProcess) await stopChild(daemonProcess);
    if (uiProcess) await stopChild(uiProcess);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
