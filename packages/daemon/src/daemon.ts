import { randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { acquireFileLock, applyPlan, atomicWriteFile, containRoot, listApplications, planMachine, protectStateDirectory, readProxyEndpoint, rollbackApplication, runDoctor, StorageError, withStateLock, writeProxyEndpoint, type EngineContext, type FileLockHandle, type SyncModeConfig } from "@trousse/core";
import { HubPeerClient, syncConfigSignature, type HubPeerClientOptions } from "@trousse/sync";

export interface DaemonHttpServerOptions {
  readonly proxyPort?: number;
  readonly loopbackToken?: string;
  readonly extraRoutes?: (request: Request) => Promise<Response | undefined>;
}
const authorized = (request: Request, expected: string): boolean => {
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? request.headers.get("x-trousse-proxy-token") ?? "";
  const a = Buffer.from(supplied), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};
/**
 * The daemon's own loopback HTTP server. It exposes only liveness and
 * authenticated identity; MCP proxying no longer exists.
 */
export const startHttpServer = (options: DaemonHttpServerOptions = {}): ReturnType<typeof Bun.serve> => {
  const loopbackToken = options.loopbackToken ?? randomBytes(32).toString("base64url");
  if (!loopbackToken.trim()) throw new Error("loopbackToken must not be empty");
  return Bun.serve({
    hostname: "127.0.0.1",
    port: options.proxyPort ?? 0,
    idleTimeout: 255,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/health" && request.method === "GET") return Response.json({ status: "ok" });
      if (url.pathname === "/__trousse/identity" && request.method === "GET") {
        if (!authorized(request, loopbackToken)) return new Response("Unauthorized", { status: 401 });
        return Response.json({ status: "ok", pid: process.pid });
      }
      const extension = await options.extraRoutes?.(request);
      if (extension) return extension;
      return new Response("Not found", { status: 404 });
    },
  });
};

export interface DaemonOptions {
  readonly stateDir: string;
  readonly machineId?: string;
  readonly proxyToken?: string;
  readonly proxyPort?: number;
  readonly port?: number;
  readonly hub?: HubPeerClientOptions;
  readonly syncConfig?: SyncModeConfig;
  readonly engineContext?: EngineContext;
  readonly beforeStart?: () => Promise<void>;
  readonly afterStop?: () => Promise<void>;
  readonly protectStateFile?: (path: string) => Promise<void>;
  readonly drainTimeoutMs?: number;
  readonly readProxyEndpoint?: typeof readProxyEndpoint;
  readonly startHttpServer?: typeof startHttpServer;
  readonly writeProxyEndpoint?: typeof writeProxyEndpoint;
  readonly extraRoutes?: (request: Request) => Promise<Response | undefined>;
}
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
  private connectionStatusWrite: Promise<void> = Promise.resolve();
  private syncSignature = "";
  constructor(private readonly options: DaemonOptions) {}
  private serialize<T>(fn: () => Promise<T>): Promise<T> { const result = this.lifecycle.then(fn); this.lifecycle = result.then(() => undefined, () => undefined); return result; }
  start(): Promise<DaemonHandle> { return this.serialize(() => this.startUnlocked()); }
  private async startUnlocked(): Promise<DaemonHandle> {
    if (this.handle) return this.handle;
    return stateLock(this.options.stateDir, async()=>{
    await this.options.beforeStart?.(); await fs.mkdir(this.options.stateDir, { recursive: true, mode: 0o700 }); if (process.platform === "win32") await protectWindowsState(this.options.stateDir); const lockPath=path.join(path.resolve(this.options.stateDir),"daemon.lock");
    let server: ReturnType<typeof startHttpServer> | undefined;
    try {
      try {
        this.stateLockHandle = await acquireFileLock(lockPath, { maxAttempts: 3, retryDelayMs: 25 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new StorageError({ message: "A daemon already owns this state directory", path: lockPath });
        throw error;
      }
      const explicitPort = this.options.proxyPort ?? this.options.port;
      const explicitToken = this.options.proxyToken;
      if (this.options.hub) {
        const hub = this.options.hub;
        const localMachineId = hub.machineId;
        this.syncSignature = syncConfigSignature(localMachineId, this.options.syncConfig ?? { mode: "hub", hubUrl: hub.hubUrl, cachePath: hub.cachePath });
        const context = this.options.engineContext ?? { storeRoot: hub.cachePath, stateDir: this.options.stateDir, machineId: hub.machineId };
        const allowInsecureRemote = this.options.syncConfig?.mode === "hub" ? this.options.syncConfig.allowInsecureRemote ?? hub.allowInsecureRemote : hub.allowInsecureRemote;
        this.peerClient = new HubPeerClient({ ...hub, allowInsecureRemote, onRpc: {
          plan: async (input) => (input as { checkReviewedOperations?: unknown } | null)?.checkReviewedOperations === true
            ? { planDigest: "", actions: [], reviewedOperations: true }
            : { ...await planMachine(context), reviewedOperations: true },
          history: async () => ({ applications: await listApplications(context) }),
          "apply-reviewed": async (input) => {
            const digest = (input as { expectedPlanDigest?: unknown } | null)?.expectedPlanDigest;
            if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw Object.assign(new Error("expectedPlanDigest must be a SHA-256 digest"), { code: "invalid_input" });
            return applyPlan(context, { expectedPlanDigest: digest, force: true });
          },
          apply: async (input) => {
            if (!input || typeof input !== "object" || Array.isArray(input)) throw Object.assign(new Error("apply input must be an object"), { code: "invalid_input" });
            const body = input as { expectedPlanDigest?: unknown; force?: unknown };
            if (body.force !== undefined && typeof body.force !== "boolean") throw Object.assign(new Error("force must be a boolean"), { code: "invalid_input" });
            const digest = typeof body.expectedPlanDigest === "string" ? body.expectedPlanDigest.trim() : "";
            if (body.force !== true && !digest) throw Object.assign(new Error("expectedPlanDigest is required unless force is true"), { code: "invalid_input" });
            if ((digest || body.expectedPlanDigest !== undefined) && !/^[a-f0-9]{64}$/i.test(digest)) throw Object.assign(new Error("expectedPlanDigest must be a SHA-256 digest"), { code: "invalid_input" });
            return applyPlan(context, { expectedPlanDigest: digest || undefined, force: body.force === true });
          },
          rollback: async (input) => { const body = input as { applicationId: string }; await rollbackApplication(context, body.applicationId); return { rolledBack: true }; },
          doctor: async () => runDoctor(context),
          ...hub.onRpc,
        }, onConnectionStatus: state => { this.writeConnectionStatus(state); hub.onConnectionStatus?.(state); } });
        this.peerClient.start();
      } else {
        const machineId = this.options.machineId ?? this.options.engineContext?.machineId ?? "default";
        const fallbackSync: SyncModeConfig = { mode: "folder", storePath: this.options.engineContext?.storeRoot ?? process.cwd() };
        this.syncSignature = syncConfigSignature(machineId, this.options.syncConfig ?? fallbackSync);
        await fs.rm(path.join(this.options.stateDir, "sync-connection.json"), { force: true }).catch(() => undefined);
      }
      const readEndpoint = this.options.readProxyEndpoint ?? readProxyEndpoint;
      const startServer = this.options.startHttpServer ?? startHttpServer;
      const writeEndpoint = this.options.writeProxyEndpoint ?? writeProxyEndpoint;
      const launch = (proxyPort: number, loopbackToken: string) => startServer({ proxyPort, loopbackToken, extraRoutes: this.options.extraRoutes });
      let proxyToken = "";
      let port = 0;
      // Read, bind, and persist under one state lock. The server either
      // listens or throws, so a failed port never replaces the saved endpoint.
      await withStateLock(this.options.stateDir, async () => {
        const stored = await readEndpoint(this.options.stateDir);
        proxyToken = explicitToken ?? stored?.proxyToken ?? randomBytes(32).toString("base64url");
        const bindPort = explicitPort !== undefined ? explicitPort : stored?.port ?? 0;
        server = launch(bindPort, proxyToken);
        port = server.port ?? bindPort;
        if (explicitPort === 0 && stored) return;
        if (port > 0 && (!stored || stored.port !== port || stored.proxyToken !== proxyToken)) {
          try { await writeEndpoint(this.options.stateDir, { port, proxyToken }); }
          catch (error) { await server.stop(true).catch(() => undefined); server = undefined; throw error; }
        }
      });
      const statePath = path.join(this.options.stateDir, "daemon.json");
      const syncMode = this.options.syncConfig?.mode ?? (this.options.hub ? "hub" : "folder");
      await atomicWriteFile(statePath, `${JSON.stringify({ pid: process.pid, port, proxyToken, startedAt: new Date().toISOString(), mode: syncMode, signature: this.syncSignature }, null, 2)}\n`, 0o600);
      this.activeServer = server; const handle: DaemonHandle = { port, proxyToken, statePath, stop: () => this.stop() }; this.handle = handle; return handle;
    } catch (error) {
      if (server) await server.stop(true).catch(() => undefined);
      await this.peerClient?.stop(); this.peerClient = undefined;
      await this.connectionStatusWrite.catch(() => undefined);
      if (this.stateLockHandle) await fs.rm(path.join(this.options.stateDir, "sync-connection.json"), { force: true }).catch(() => undefined);
      await this.releaseStateLock(); throw error;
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
    await this.connectionStatusWrite.catch(() => undefined);
    await fs.rm(path.join(this.options.stateDir, "sync-connection.json"), { force: true }).catch(() => undefined);
    try { await fs.rm(handle.statePath, { force: true }); await this.options.afterStop?.(); } finally { await this.releaseStateLock(); }
  }
  private activeServer?: ReturnType<typeof startHttpServer>;
  private writeConnectionStatus(state: "connecting" | "connected" | "disconnected"): void {
    const file = path.join(this.options.stateDir, "sync-connection.json");
    this.connectionStatusWrite = this.connectionStatusWrite.then(async () => {
      await (await containRoot(this.options.stateDir)).assertContained(file);
      await atomicWriteFile(file, `${JSON.stringify({ pid: process.pid, signature: this.syncSignature, state, updatedAt: new Date().toISOString() })}\n`, 0o600);
    }).catch(() => undefined);
  }
}
export const startTrousseDaemon = (options: DaemonOptions): Promise<DaemonHandle> => new TrousseDaemon(options).start();
