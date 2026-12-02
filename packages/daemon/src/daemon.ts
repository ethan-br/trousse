import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { atomicWriteFile, StorageError } from "@trousse/core";
import { acquireFileLock, startHttpProxy, type FileLockHandle, type HttpProxyOptions } from "@trousse/proxy";

export interface DaemonOptions extends Omit<HttpProxyOptions, "loopbackToken"> { readonly stateDir: string; readonly proxyToken?: string; readonly beforeStart?: () => Promise<void>; readonly afterStop?: () => Promise<void>; readonly protectStateFile?: (path: string) => Promise<void>; readonly drainTimeoutMs?: number }
export interface DaemonHandle { readonly port: number; readonly proxyToken: string; readonly statePath: string; stop(): Promise<void> }
const protectWindowsState = async (dirPath: string) => {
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
    let server: ReturnType<typeof startHttpProxy>; try { server=startHttpProxy({ ...this.options, loopbackToken: proxyToken }); } catch(error) { await this.releaseStateLock(); throw error; } const statePath = path.join(this.options.stateDir, "daemon.json"); const port = server.port ?? this.options.proxyPort ?? 0;
    try {
      await atomicWriteFile(statePath, `${JSON.stringify({ pid: process.pid, port, proxyToken, startedAt: new Date().toISOString() }, null, 2)}\n`, 0o600);
    } catch (error) { await server.stop(true); await this.releaseStateLock(); throw error; }
    this.activeServer = server; const handle: DaemonHandle = { port, proxyToken, statePath, stop: () => this.stop() }; this.handle = handle; return handle;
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
    try { await fs.rm(handle.statePath, { force: true }); await this.options.afterStop?.(); } finally { await this.releaseStateLock(); }
  }
  private activeServer?: ReturnType<typeof startHttpProxy>;
}
export const startTrousseDaemon = (options: DaemonOptions): Promise<DaemonHandle> => new TrousseDaemon(options).start();
