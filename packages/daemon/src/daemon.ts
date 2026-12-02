import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { applyPlan, atomicWriteFile, containRoot, planMachine, protectStateDirectory, readProxyEndpoint, rollbackApplication, runDoctor, StorageError, withStateLock, writeProxyEndpoint, type EngineContext } from "@trousse/core";
import { acquireFileLock, startHttpProxy, type FileLockHandle, type HttpProxyOptions } from "@trousse/proxy";
import type { RefreshLease } from "@trousse/proxy";
import { HubPeerClient, type HubPeerClientOptions } from "@trousse/sync";
import type { VaultApi } from "@trousse/proxy";

export interface DaemonOptions extends Omit<HttpProxyOptions, "loopbackToken"> { readonly stateDir: string; readonly proxyToken?: string; readonly hub?: HubPeerClientOptions; readonly engineContext?: EngineContext; readonly beforeStart?: () => Promise<void>; readonly afterStop?: () => Promise<void>; readonly protectStateFile?: (path: string) => Promise<void>; readonly drainTimeoutMs?: number }
export interface DaemonHandle { readonly port: number; readonly proxyToken: string; readonly statePath: string; stop(): Promise<void> }
export const protectWindowsState = async (dirPath: string): Promise<void> => {
  await protectStateDirectory(dirPath);
};
const pathLocks = new Map<string, Promise<void>>();
const stateLock = async <T>(dir:string, fn:()=>Promise<T>):Promise<T>=>{await fs.mkdir(dir,{recursive:true,mode:0o700});const key=await fs.realpath(dir);const prev=pathLocks.get(key)??Promise.resolve();let done!:()=>void;const gate=new Promise<void>(r=>{done=r;});const queued=prev.then(()=>gate);pathLocks.set(key,queued);await prev;try{return await fn();}finally{done();if(pathLocks.get(key)===queued)pathLocks.delete(key);}};
export class TrousseDaemon {
  private handle?: DaemonHandle;
  private lifecycle: Promise<void> = Promise.resolve();
  private stateLockHandle?: FileLockHandle;
  private peerClient?: HubPeerClient;
  constructor(private readonly options: DaemonOptions) {}
  private serialize<T>(fn: () => Promise<T>): Promise<T> { const result = this.lifecycle.then(fn); this.lifecycle = result.then(() => undefined, () => undefined); return result; }
  start(): Promise<DaemonHandle> { return this.serialize(() => this.startUnlocked()); }
  private async startUnlocked(): Promise<DaemonHandle> {
    if (this.handle) return this.handle;
    return stateLock(this.options.stateDir, async()=>{
    await this.options.beforeStart?.(); await fs.mkdir(this.options.stateDir, { recursive: true, mode: 0o700 }); if (process.platform === "win32") await protectWindowsState(this.options.stateDir); const lockPath=path.join(path.resolve(this.options.stateDir),"daemon.lock");
    let server: ReturnType<typeof startHttpProxy> | undefined;
    try {
      try {
        this.stateLockHandle = await acquireFileLock(lockPath, { maxAttempts: 3, retryDelayMs: 25 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new StorageError({ message: "A daemon already owns this state directory", path: lockPath });
        throw error;
      }
      const explicitPort = this.options.proxyPort;
      const explicitToken = this.options.proxyToken;
      // Same state lock as plan/apply so a concurrent apply's proxy token is kept.
      const selected = await withStateLock(this.options.stateDir, async () => {
        const stored = await readProxyEndpoint(this.options.stateDir);
        const proxyToken = explicitToken ?? stored?.proxyToken ?? randomBytes(32).toString("base64url");
        const bindPort = explicitPort !== undefined ? explicitPort : stored?.port ?? 0;
        if (explicitPort !== undefined && explicitPort > 0 && (!stored || stored.port !== explicitPort || stored.proxyToken !== proxyToken)) {
          await writeProxyEndpoint(this.options.stateDir, { port: explicitPort, proxyToken });
        }
        return { proxyToken, bindPort, stored };
      });
      let proxyToken = selected.proxyToken;
      let bindPort = selected.bindPort;
      if (this.options.hub) {
        const hub = this.options.hub;
        const context = this.options.engineContext ?? { storeRoot: hub.cachePath, stateDir: this.options.stateDir, machineId: hub.machineId };
        this.peerClient = new HubPeerClient({ ...hub, onRpc: {
          plan: async () => planMachine(context),
          apply: async (input) => {
            if (!input || typeof input !== "object" || Array.isArray(input)) throw Object.assign(new Error("apply input must be an object"), { code: "invalid_input" });
            const body = input as { expectedPlanDigest?: unknown; force?: unknown };
            if (body.force !== undefined && typeof body.force !== "boolean") throw Object.assign(new Error("force must be a boolean"), { code: "invalid_input" });
            const digest = typeof body.expectedPlanDigest === "string" ? body.expectedPlanDigest.trim() : "";
            if (body.force !== true && !digest) throw Object.assign(new Error("expectedPlanDigest is required unless force is true"), { code: "invalid_input" });
            if (body.force !== true && !/^[a-f0-9]{64}$/i.test(digest)) throw Object.assign(new Error("expectedPlanDigest must be a SHA-256 digest"), { code: "invalid_input" });
            return applyPlan(context, { expectedPlanDigest: body.force === true ? undefined : digest, force: body.force === true });
          },
          rollback: async (input) => { const body = input as { applicationId: string }; await rollbackApplication(context, body.applicationId); return { rolledBack: true }; },
          doctor: async () => runDoctor(context),
          ...hub.onRpc,
        } });
        this.peerClient.start();
      }
      const refreshLease = this.peerClient ? createHubRefreshLease(this.peerClient, this.options.vault) : this.options.refreshLease;
      const launch = (proxyPort: number, loopbackToken: string) => startHttpProxy({ ...this.options, refreshLease, proxyPort, loopbackToken });
      server = launch(bindPort, proxyToken);
      let port = server.port ?? bindPort;
      // Explicit port 0 is ephemeral and must not replace a saved port. An omitted
      // port records the bound port unless another operation published proxy.json first.
      if (explicitPort !== 0 || selected.stored === undefined) {
        const adopted = await withStateLock(this.options.stateDir, async () => {
          const stored = await readProxyEndpoint(this.options.stateDir);
          if (explicitPort !== undefined && explicitPort > 0) return undefined;
          if (explicitPort === 0 && stored) return stored;
          if (stored && explicitToken === undefined && (stored.proxyToken !== proxyToken || stored.port !== port)) return stored;
          if (port > 0 && (!stored || stored.port !== port || stored.proxyToken !== proxyToken)) await writeProxyEndpoint(this.options.stateDir, { port, proxyToken });
          return undefined;
        });
        if (adopted && explicitPort !== 0 && (adopted.proxyToken !== proxyToken || adopted.port !== port)) {
          await server.stop(true);
          server = undefined;
          proxyToken = adopted.proxyToken;
          server = launch(adopted.port, proxyToken);
          port = server.port ?? adopted.port;
        }
      }
      const statePath = path.join(this.options.stateDir, "daemon.json");
      await atomicWriteFile(statePath, `${JSON.stringify({ pid: process.pid, port, proxyToken, startedAt: new Date().toISOString() }, null, 2)}\n`, 0o600);
      this.activeServer = server; const handle: DaemonHandle = { port, proxyToken, statePath, stop: () => this.stop() }; this.handle = handle; return handle;
    } catch (error) {
      if (server) await server.stop(true).catch(() => undefined);
      await this.peerClient?.stop(); this.peerClient = undefined; await this.releaseStateLock(); throw error;
    }
    });
  }
  private async releaseStateLock(){const handle=this.stateLockHandle;this.stateLockHandle=undefined;if(handle)await handle.release();}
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
    await this.peerClient?.stop(); this.peerClient = undefined;
    try { await fs.rm(handle.statePath, { force: true }); await this.options.afterStop?.(); } finally { await this.releaseStateLock(); }
  }
  private activeServer?: ReturnType<typeof startHttpProxy>;
}
export const startTrousseDaemon = (options: DaemonOptions): Promise<DaemonHandle> => new TrousseDaemon(options).start();

export const createHubRefreshLease = (client: HubPeerClient, vault?: VaultApi): RefreshLease => ({
  acquire: (mcpId) => client.acquireOAuthLease(mcpId),
  release: (mcpId, leaseToken) => client.releaseOAuthLease(mcpId, leaseToken),
  withLease: (mcpId, fn) => client.withOAuthRefreshLease(mcpId, async lease => fn({
    signal: lease.signal,
    beforeRefresh: async () => {},
    afterCommit: async (envelopeJson, committed) => {
      if (!envelopeJson || !committed) return;
      const vaultPath = path.join(client.options.cachePath, "vault", "vault.enc.json");
      if (lease.signal.aborted) throw lease.signal.reason ?? new Error("OAuth refresh lease lost");
      try { await lease.commitVault(envelopeJson); }
      catch (error) {
        if (!vault || !(error instanceof Error) || !error.message.includes("(409)")) throw error;
        const authoritative = await client.pullVaultState(lease.signal);
        const guard = await containRoot(client.options.cachePath);
        await guard.assertContained(vaultPath);
        if (!vault.commitOAuthTokenFromEnvelope) throw error;
        const outcome = await vault.commitOAuthTokenFromEnvelope(mcpId, committed.expected, committed.token, authoritative.envelope, async retryEnvelope => {
          if (lease.signal.aborted) throw lease.signal.reason ?? new Error("OAuth refresh lease lost");
          await lease.commitVault(retryEnvelope, authoritative.revision);
        });
        if (outcome.replaced) return outcome.token;
      }
    },
  })),
});
