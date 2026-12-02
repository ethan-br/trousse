import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { atomicWriteFile, StorageError } from "@trousse/core";
import { startHttpProxy, type HttpProxyOptions } from "@trousse/proxy";

export interface DaemonOptions extends Omit<HttpProxyOptions, "loopbackToken"> { readonly stateDir: string; readonly proxyToken?: string; readonly beforeStart?: () => Promise<void>; readonly afterStop?: () => Promise<void>; readonly protectStateFile?: (path: string) => Promise<void>; readonly drainTimeoutMs?: number }
export interface DaemonHandle { readonly port: number; readonly proxyToken: string; readonly statePath: string; stop(): Promise<void> }
const protectWindowsState = async (file: string, directory = false) => {
  const who = Bun.spawn(["whoami.exe", "/user", "/fo", "csv", "/nh"], { stdout: "pipe", stderr: "ignore" }); const identity = await who.stdout.text(); const whoCode = await who.exited; const sid = identity.match(/S-1-\d+(?:-\d+)+/)?.[0];
  if (whoCode !== 0 || !sid) throw new StorageError({ message: "Unable to identify Windows user SID for daemon state ACL", path: file });
  const rights = directory ? `*${sid}:(OI)(CI)(F)` : `*${sid}:(R,W)`;
  const proc = Bun.spawn(["icacls.exe", file, "/inheritance:r", "/grant:r", rights], { stdout: "ignore", stderr: "ignore" }); const code = await proc.exited;
  if (code !== 0) throw new StorageError({ message: "Could not protect daemon state ACL", path: file });
};
const pathLocks = new Map<string, Promise<void>>();
const stateLock = async <T>(dir:string, fn:()=>Promise<T>):Promise<T>=>{await fs.mkdir(dir,{recursive:true,mode:0o700});const key=await fs.realpath(dir);const prev=pathLocks.get(key)??Promise.resolve();let done!:()=>void;const gate=new Promise<void>(r=>{done=r;});const queued=prev.then(()=>gate);pathLocks.set(key,queued);await prev;try{return await fn();}finally{done();if(pathLocks.get(key)===queued)pathLocks.delete(key);}};
export class TrousseDaemon {
  private handle?: DaemonHandle;
  private lifecycle: Promise<void> = Promise.resolve();
  private stateLockHandle?: Awaited<ReturnType<typeof fs.open>>;
  constructor(private readonly options: DaemonOptions) {}
  private serialize<T>(fn: () => Promise<T>): Promise<T> { const result = this.lifecycle.then(fn); this.lifecycle = result.then(() => undefined, () => undefined); return result; }
  start(): Promise<DaemonHandle> { return this.serialize(() => this.startUnlocked()); }
  private async startUnlocked(): Promise<DaemonHandle> {
    if (this.handle) return this.handle;
    return stateLock(this.options.stateDir, async()=>{
    await this.options.beforeStart?.(); await fs.mkdir(this.options.stateDir, { recursive: true, mode: 0o700 }); if (process.platform === "win32") await protectWindowsState(this.options.stateDir, true); const lockPath=path.join(path.resolve(this.options.stateDir),"daemon.lock");
    for(;;){try{this.stateLockHandle=await fs.open(lockPath,"wx",0o600);await this.stateLockHandle.writeFile(JSON.stringify({pid:process.pid,createdAt:Date.now()}));break;}catch(error){if((error as NodeJS.ErrnoException).code==="EEXIST"){try{const raw=await fs.readFile(lockPath,"utf8");let stale=false;if(!raw.trim()){const stat=await fs.stat(lockPath);stale=Date.now()-stat.mtimeMs>2000;}else{const owner=JSON.parse(raw) as {pid?:number};if(owner.pid&&Number.isInteger(owner.pid)){try{process.kill(owner.pid,0);}catch(probe){stale=(probe as NodeJS.ErrnoException).code==="ESRCH";}}}if(stale){const reclaim=`${lockPath}.reclaim-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;try{await fs.rename(lockPath,reclaim);await fs.rm(reclaim,{force:true});continue;}catch(reclaimError){if((reclaimError as NodeJS.ErrnoException).code==="ENOENT")continue;}}}catch(readError){if((readError as NodeJS.ErrnoException).code==="ENOENT")continue;}throw new StorageError({message:"A daemon already owns this state directory",path:lockPath});}await this.releaseStateLock();throw error;}}
    const proxyToken = this.options.proxyToken ?? randomBytes(32).toString("base64url");
    let server: ReturnType<typeof startHttpProxy>; try { server=startHttpProxy({ ...this.options, loopbackToken: proxyToken }); } catch(error) { await this.releaseStateLock(); throw error; } const statePath = path.join(this.options.stateDir, "daemon.json"); const port = server.port ?? this.options.proxyPort ?? 0;
    try {
      await atomicWriteFile(statePath, `${JSON.stringify({ pid: process.pid, port, proxyToken, startedAt: new Date().toISOString() }, null, 2)}\n`, 0o600);
    } catch (error) { await server.stop(true); await this.releaseStateLock(); throw error; }
    this.activeServer = server; const handle: DaemonHandle = { port, proxyToken, statePath, stop: () => this.stop() }; this.handle = handle; return handle;
    });
  }
  private async releaseStateLock(){const lockPath=path.join(path.resolve(this.options.stateDir),"daemon.lock");try{await this.stateLockHandle?.close();}finally{this.stateLockHandle=undefined;await fs.rm(lockPath,{force:true});}}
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
