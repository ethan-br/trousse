import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { atomicWriteFile } from "@trousse/core";
import { startHttpProxy, type HttpProxyOptions } from "@trousse/proxy";

export interface DaemonOptions extends Omit<HttpProxyOptions, "loopbackToken"> { readonly stateDir: string; readonly proxyToken?: string; readonly beforeStart?: () => Promise<void>; readonly afterStop?: () => Promise<void>; readonly protectStateFile?: (path: string) => Promise<void>; readonly drainTimeoutMs?: number }
export interface DaemonHandle { readonly port: number; readonly proxyToken: string; readonly statePath: string; stop(): Promise<void> }
const protectWindowsState = async (file: string) => {
  const user = process.env.USERNAME ?? process.env.USER ?? ""; if (!user) return;
  const proc = Bun.spawn(["icacls", file, "/inheritance:r", "/grant:r", `${user}:(R,W)`], { stdout: "ignore", stderr: "ignore" }); await proc.exited;
};
export class TrousseDaemon {
  private handle?: DaemonHandle;
  private lifecycle: Promise<void> = Promise.resolve();
  constructor(private readonly options: DaemonOptions) {}
  private serialize<T>(fn: () => Promise<T>): Promise<T> { const result = this.lifecycle.then(fn); this.lifecycle = result.then(() => undefined, () => undefined); return result; }
  start(): Promise<DaemonHandle> { return this.serialize(() => this.startUnlocked()); }
  private async startUnlocked(): Promise<DaemonHandle> {
    if (this.handle) return this.handle;
    await this.options.beforeStart?.(); await fs.mkdir(this.options.stateDir, { recursive: true, mode: 0o700 });
    const proxyToken = this.options.proxyToken ?? randomBytes(32).toString("base64url");
    const server = startHttpProxy({ ...this.options, loopbackToken: proxyToken }); const statePath = path.join(this.options.stateDir, "daemon.json"); const port = server.port ?? this.options.proxyPort ?? 0;
    try {
      await atomicWriteFile(statePath, `${JSON.stringify({ pid: process.pid, port, proxyToken, startedAt: new Date().toISOString() }, null, 2)}\n`, 0o600);
      if (process.platform === "win32") { try { await (this.options.protectStateFile ?? protectWindowsState)(statePath); } catch { /* ACL support is best effort on mocked and restricted hosts. */ } }
    } catch (error) { await server.stop(true); throw error; }
    this.activeServer = server; const handle: DaemonHandle = { port, proxyToken, statePath, stop: () => this.stop() }; this.handle = handle; return handle;
  }
  stop(): Promise<void> { return this.serialize(() => this.stopUnlocked()); }
  private async stopUnlocked(): Promise<void> {
    const handle = this.handle; if (!handle) return;
    this.handle = undefined;
    // The server is held separately to ensure all concurrent stop calls share this serialized shutdown.
    const active = this.activeServer; this.activeServer = undefined;
    if (active) {
      let timer: ReturnType<typeof setTimeout> | undefined; let drained = false;
      try { drained = await Promise.race([active.stop(false).then(() => true, () => false), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), this.options.drainTimeoutMs ?? 5000); })]); } catch { drained = false; }
      if (timer) clearTimeout(timer); if (!drained) { try { await active.stop(true); } catch { /* shutdown still removes persistent state */ } }
    }
    await fs.rm(handle.statePath, { force: true }); await this.options.afterStop?.();
  }
  private activeServer?: ReturnType<typeof startHttpProxy>;
}
export const startTrousseDaemon = (options: DaemonOptions): Promise<DaemonHandle> => new TrousseDaemon(options).start();
