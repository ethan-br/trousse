import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { applyPlan, atomicWriteFile, containRoot, planMachine, rollbackApplication, runDoctor, StorageError, type EngineContext } from "@trousse/core";
import { acquireFileLock, startHttpProxy, takeCommittedOAuthEnvelope, withVaultLock, type FileLockHandle, type HttpProxyOptions } from "@trousse/proxy";
import type { RefreshLease } from "@trousse/proxy";
import { HubPeerClient, type HubPeerClientOptions } from "@trousse/sync";
import { Effect } from "effect";
import type { VaultApi } from "@trousse/proxy";

export interface DaemonOptions extends Omit<HttpProxyOptions, "loopbackToken"> { readonly stateDir: string; readonly proxyToken?: string; readonly hub?: HubPeerClientOptions; readonly engineContext?: EngineContext; readonly beforeStart?: () => Promise<void>; readonly afterStop?: () => Promise<void>; readonly protectStateFile?: (path: string) => Promise<void>; readonly drainTimeoutMs?: number }
export interface DaemonHandle { readonly port: number; readonly proxyToken: string; readonly statePath: string; stop(): Promise<void> }
export const protectWindowsState = async (dirPath: string) => {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$p = [Console]::In.ReadLine()",
    "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$acl = [IO.Directory]::GetAccessControl($p, [Security.AccessControl.AccessControlSections]::Access)",
    "$acl.SetAccessRuleProtection($true, $false)",
    "foreach ($existing in @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))) { [void]$acl.RemoveAccessRuleSpecific($existing) }",
    "$inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit",
    "$prop = [Security.AccessControl.PropagationFlags]::None",
    "$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::FullControl, $inherit, $prop, [Security.AccessControl.AccessControlType]::Allow)",
    "$acl.SetAccessRule($rule)",
    "[IO.Directory]::SetAccessControl($p, $acl)",
  ].join("; ");
  const proc = Bun.spawn(
    ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { stdin: Buffer.from(`${dirPath}\n`), stdout: "ignore", stderr: "pipe" },
  );
  const [stderr, code] = await Promise.all([proc.stderr.text(), proc.exited]);
  if (code !== 0) throw new StorageError({ message: `Could not protect daemon state ACL${stderr.trim() ? `: ${stderr.trim()}` : ""}`, path: dirPath });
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
    try {
      this.stateLockHandle = await acquireFileLock(lockPath, { maxAttempts: 3, retryDelayMs: 25 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new StorageError({ message: "A daemon already owns this state directory", path: lockPath });
      throw error;
    }
    const proxyToken = this.options.proxyToken ?? randomBytes(32).toString("base64url");
    let server: ReturnType<typeof startHttpProxy> | undefined;
    try {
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
      server = startHttpProxy({ ...this.options, refreshLease: this.peerClient ? createHubRefreshLease(this.peerClient, this.options.vault) : this.options.refreshLease, loopbackToken: proxyToken });
      const statePath = path.join(this.options.stateDir, "daemon.json"); const port = server.port ?? this.options.proxyPort ?? 0;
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
    afterCommit: async () => {
      const vaultPath = path.join(client.options.cachePath, "vault", "vault.enc.json");
      if (lease.signal.aborted) throw lease.signal.reason ?? new Error("OAuth refresh lease lost");
      const contents = (vault ? takeCommittedOAuthEnvelope(vault, mcpId) : undefined) ?? await withVaultLock(vaultPath, async () => fs.readFile(vaultPath, "utf8"));
      if (lease.signal.aborted) throw lease.signal.reason ?? new Error("OAuth refresh lease lost");
      try { await lease.commitVault(contents); }
      catch (error) {
        if (!vault || !(error instanceof Error) || !error.message.includes("(409)")) throw error;
        const refreshed = await Effect.runPromise(vault.getOAuthToken(mcpId));
        if (!refreshed) throw error;
        const authoritative = await client.pullVaultState();
        const guard = await containRoot(client.options.cachePath);
        await guard.assertContained(vaultPath);
        await withVaultLock(vaultPath, async () => { if (lease.signal.aborted) throw lease.signal.reason ?? new Error("OAuth refresh lease lost"); if (authoritative.envelope === null) await fs.rm(vaultPath, { force: true }); else await atomicWriteFile(vaultPath, authoritative.envelope, 0o600); });
        await Effect.runPromise(vault.setOAuthToken(mcpId, refreshed));
        const retryEnvelope = takeCommittedOAuthEnvelope(vault, mcpId) ?? await withVaultLock(vaultPath, async () => fs.readFile(vaultPath, "utf8"));
        await lease.commitVault(retryEnvelope, authoritative.revision);
      }
    },
  })),
});
