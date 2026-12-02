import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { atomicWriteFile } from "@trousse/core";
import { startHttpProxy, type HttpProxyOptions } from "@trousse/proxy";

export interface DaemonOptions extends Omit<HttpProxyOptions, "loopbackToken"> { readonly stateDir: string; readonly proxyToken?: string; readonly beforeStart?: () => Promise<void>; readonly afterStop?: () => Promise<void> }
export interface DaemonHandle { readonly port: number; readonly proxyToken: string; readonly statePath: string; stop(): Promise<void> }
export class TrousseDaemon {
  private handle?: DaemonHandle;
  constructor(private readonly options: DaemonOptions) {}
  async start(): Promise<DaemonHandle> {
    if (this.handle) return this.handle;
    await this.options.beforeStart?.(); await fs.mkdir(this.options.stateDir, { recursive: true, mode: 0o700 });
    const proxyToken = this.options.proxyToken ?? randomBytes(32).toString("base64url");
    const server = startHttpProxy({ ...this.options, loopbackToken: proxyToken });
    const statePath = path.join(this.options.stateDir, "daemon.json");
    const port = server.port ?? this.options.proxyPort ?? 0;
    try { await atomicWriteFile(statePath, `${JSON.stringify({ pid: process.pid, port, proxyToken, startedAt: new Date().toISOString() }, null, 2)}\n`, 0o600); }
    catch (error) { server.stop(true); throw error; }
    const handle: DaemonHandle = { port, proxyToken, statePath, stop: async () => {
      server.stop(true); await fs.rm(statePath, { force: true }); await this.options.afterStop?.(); this.handle = undefined;
    } };
    this.handle = handle; return handle;
  }
  async stop(): Promise<void> { await this.handle?.stop(); }
}
export const startTrousseDaemon = (options: DaemonOptions): Promise<DaemonHandle> => new TrousseDaemon(options).start();
