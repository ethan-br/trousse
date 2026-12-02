import path from "node:path";
import { promises as fs } from "node:fs";
import { Effect } from "effect";
import { atomicWriteFile, computeStoreRevision, containRoot, isPortableRelativePath, MachineId } from "@trousse/core";
import { type SyncBackendShape, decodeSnapshot } from "../backend";
import { decodeHubMessage } from "./protocol";
import { withVaultLock } from "@trousse/proxy";

export interface JoinHubOptions { readonly hubUrl: string; readonly inviteToken: string; readonly machineId: MachineId; readonly label?: string; }
export interface HubCredentials { readonly hubUrl: string; readonly machineId: MachineId; readonly token: string; }
export const validateSnapshotPaths = (keys: readonly string[], machineId: string): void => {
  const prefix = `machines/${machineId}/`;
  const tree = new Map<string, { kind: "file" | "dir"; key: string }>();
  for (const key of keys) {
    if (!isPortableRelativePath(key) || !(key.startsWith("shared/") || key.startsWith(prefix))) throw new Error(`unsafe snapshot path: ${key}`);
    const components = key.split("/");
    for (let i = 0; i < components.length; i += 1) {
      const current = components.slice(0, i + 1).join("/");
      const normalized = current.normalize("NFC").toLocaleLowerCase("en-US");
      const kind = i === components.length - 1 ? "file" : "dir";
      const previous = tree.get(normalized);
      if (previous !== undefined) {
        if (previous.key !== current) throw new Error(`unicode/case-insensitive snapshot path collision: ${current}`);
        if (previous.kind !== kind || kind === "file") throw new Error(`snapshot file/directory collision: ${current}`);
      } else tree.set(normalized, { kind, key: current });
    }
  }
};
export const joinHub = async (options: JoinHubOptions): Promise<HubCredentials> => {
  const trustedHub = new URL(options.hubUrl);
  const response = await fetch(new URL("/api/hub/join", trustedHub), {
    method: "POST", redirect: "error", headers: { "content-type": "application/json" },
    body: JSON.stringify({ inviteToken: options.inviteToken, machineId: options.machineId, ...(options.label === undefined ? {} : { label: options.label }) }),
  });
  if (!response.ok) throw new Error(`hub join failed (${response.status})`);
  const body = await response.json() as { hubUrl?: string; machineId: MachineId; token: string };
  return { hubUrl: trustedHub.origin, machineId: body.machineId, token: body.token };
};

export interface HubPeerClientOptions extends HubCredentials {
  readonly cachePath: string;
  readonly heartbeatMs?: number;
  readonly onRpc?: Partial<Record<"plan" | "apply" | "rollback" | "doctor", (input: unknown) => Promise<unknown>>>;
  readonly onStoreUpdated?: (revision: string) => void;
}
export class HubPeerClient {
  private socket: WebSocket | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private stopped = true;
  private controller = new AbortController();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private revision = "";
  private installTail: Promise<void> = Promise.resolve();
  private installFailure: Error | null = null;
  private vaultWriteTail: Promise<void> = Promise.resolve();
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  private readyPromise: Promise<void> = this.newReadiness();
  private readonly activeTasks = new Set<Promise<void>>();
  constructor(readonly options: HubPeerClientOptions) {}

  private newReadiness(): Promise<void> { const promise = new Promise<void>((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; }); promise.catch(() => {}); return promise; }
  private async withVaultWriteLock<A>(fn: () => Promise<A>): Promise<A> {
    const previous = this.vaultWriteTail; let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); this.vaultWriteTail = previous.then(() => gate); await previous;
    try { return await fn(); } finally { release(); }
  }

  private async request(pathname: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.options.token}`);
    if (init.body !== undefined) headers.set("content-type", "application/json");
    const signal = init.signal ? AbortSignal.any([init.signal, this.controller.signal]) : this.controller.signal;
    return fetch(new URL(pathname, this.options.hubUrl), { ...init, headers, signal });
  }

  async pullSnapshot(): Promise<{ revision: string; conflicts: readonly string[]; syncedAt: string }> {
    let release!: () => void; const next = new Promise<void>((resolve) => { release = resolve; }); const previous = this.installTail; this.installTail = previous.then(() => next);
    await previous;
    try {
      const response = await this.request(`/api/sync/snapshot?machine=${encodeURIComponent(this.options.machineId)}`);
      if (!response.ok) throw new Error(`hub snapshot failed (${response.status})`);
      const snapshot = decodeSnapshot(await response.json());
      const keys = Object.keys(snapshot.files);
      validateSnapshotPaths(keys, this.options.machineId);
      const guard = await containRoot(this.options.cachePath);
      const expected = new Set(keys);
      for (const managedRoot of ["shared", `machines/${this.options.machineId}`]) {
        const root = path.join(guard.root, ...managedRoot.split("/")); await guard.assertContained(root);
        const walk = async (directory: string, relative: string): Promise<void> => {
          let entries; try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
          for (const entry of entries) {
            const child = path.join(directory, entry.name); await guard.assertContained(child); const childRelative = `${relative}/${entry.name}`;
            if (entry.isDirectory()) { await walk(child, childRelative); try { await fs.rmdir(child); } catch { /* non-empty */ } }
            else if (entry.isFile() && !expected.has(childRelative)) await fs.rm(child);
          }
        };
        await walk(root, managedRoot);
      }
      for (const [relative, file] of Object.entries(snapshot.files)) {
        const target = path.join(guard.root, ...relative.split("/")); await guard.assertContained(target);
        await atomicWriteFile(target, Buffer.from(file.bytes, "base64"), file.mode);
      }
      const vault = path.join(guard.root, "vault", "vault.enc.json"); await guard.assertContained(vault);
      await this.withVaultWriteLock(() => withVaultLock(vault, async () => {
        if (this.controller.signal.aborted) throw this.controller.signal.reason ?? new Error("peer stopped");
        if (snapshot.vault !== undefined) await atomicWriteFile(vault, snapshot.vault, 0o600);
        else await fs.rm(vault, { force: true });
      }));
      this.revision = snapshot.revision;
      this.installFailure = null;
      return { revision: snapshot.revision, conflicts: [], syncedAt: new Date().toISOString() };
    } catch (error) { this.installFailure = error instanceof Error ? error : new Error("snapshot installation failed"); throw error; }
    finally { release(); }
  }

  async pushManifest(scope: "shared" | { readonly machine: MachineId }, manifest: unknown, expectedRevision?: string): Promise<string> {
    const scopeId = typeof scope === "string" ? scope : scope.machine;
    const response = await this.request(`/api/sync/manifest/${encodeURIComponent(scopeId)}?machine=${encodeURIComponent(this.options.machineId)}`, {
      method: "PUT", body: JSON.stringify({ manifest, ...(expectedRevision === undefined ? {} : { expectedRevision }) }),
    });
    if (!response.ok) throw new Error(`hub manifest push failed (${response.status})`);
    const body = await response.json() as { revision: string }; this.revision = body.revision; return body.revision;
  }

  async pushVault(envelope: string, expectedRevision?: string, oauthLease?: { mcpId: string; leaseToken: string }): Promise<string> {
    const response = await this.request(`/api/sync/vault?machine=${encodeURIComponent(this.options.machineId)}`, { method: "PUT", body: JSON.stringify({ envelope, ...(expectedRevision === undefined ? {} : { expectedRevision }), ...(oauthLease === undefined ? {} : { oauthLease }) }) });
    if (!response.ok) throw new Error(`hub vault push failed (${response.status})`);
    const body = await response.json() as { vaultRevision: string }; return body.vaultRevision;
  }
  async pullVault(): Promise<string | null> {
    const response = await this.request(`/api/sync/vault?machine=${encodeURIComponent(this.options.machineId)}`);
    if (!response.ok) throw new Error(`hub vault pull failed (${response.status})`);
    return (await response.json() as { envelope: string | null }).envelope;
  }
  async pullVaultState(): Promise<{ envelope: string | null; revision: string }> {
    const response = await this.request(`/api/sync/vault?machine=${encodeURIComponent(this.options.machineId)}`);
    if (!response.ok) throw new Error(`hub vault pull failed (${response.status})`);
    const body = await response.json() as { envelope: string | null; vaultRevision: string };
    return { envelope: body.envelope, revision: body.vaultRevision };
  }

  async acquireOAuthLease(mcpId: string): Promise<string | undefined> {
    const response = await this.request(`/api/sync/oauth-lease/${encodeURIComponent(mcpId)}/acquire?machine=${encodeURIComponent(this.options.machineId)}`, { method: "POST" });
    if (response.status === 409) return undefined;
    if (!response.ok) throw new Error(`OAuth lease acquire failed (${response.status})`);
    return (await response.json() as { leaseToken: string }).leaseToken;
  }
  async releaseOAuthLease(mcpId: string, leaseToken: string): Promise<void> {
    const response = await this.request(`/api/sync/oauth-lease/${encodeURIComponent(mcpId)}/release?machine=${encodeURIComponent(this.options.machineId)}`, { method: "POST", body: JSON.stringify({ leaseToken }) });
    if (!response.ok) throw new Error(`OAuth lease release failed (${response.status})`);
  }

  async withOAuthRefreshLease<A>(mcpId: string, fn: (lease: { leaseToken: string; signal: AbortSignal; commitVault: (envelopeJson: string, expectedRevision?: string) => Promise<string> }) => Promise<A>): Promise<A> {
    const leaseUrl = `/api/sync/oauth-lease/${encodeURIComponent(mcpId)}`;
    let lease: { leaseToken: string } | null = null;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const response = await this.request(`${leaseUrl}/acquire?machine=${encodeURIComponent(this.options.machineId)}`, { method: "POST" });
      if (response.ok) { lease = await response.json() as { leaseToken: string }; break; }
      if (response.status !== 409) throw new Error(`OAuth lease acquire failed (${response.status})`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (lease === null) throw new Error("timed out waiting for OAuth refresh lease");
    const controller = new AbortController();
    let renewal: ReturnType<typeof setInterval> | null = setInterval(() => {
      void this.request(`${leaseUrl}/renew?machine=${encodeURIComponent(this.options.machineId)}`, { method: "POST", body: JSON.stringify({ leaseToken: lease!.leaseToken }) }).then((response) => {
        if (!response.ok) controller.abort(new Error("OAuth refresh lease lost"));
      }).catch(() => controller.abort(new Error("OAuth refresh lease renewal failed")));
    }, 15_000);
    let failure: unknown;
    try {
      return await this.withVaultWriteLock(async () => {
        const authoritative = await this.pullVaultState();
        const vaultPath = path.join(this.options.cachePath, "vault", "vault.enc.json"); const guard = await containRoot(this.options.cachePath); await guard.assertContained(vaultPath);
        await withVaultLock(vaultPath, async () => { if (authoritative.envelope === null) await fs.rm(vaultPath, { force: true }); else await atomicWriteFile(vaultPath, authoritative.envelope, 0o600); });
        if (controller.signal.aborted) throw controller.signal.reason ?? new Error("OAuth refresh lease lost");
        return await fn({ leaseToken: lease.leaseToken, signal: controller.signal, commitVault: (envelopeJson, expectedRevision = authoritative.revision) => { if (controller.signal.aborted) return Promise.reject(controller.signal.reason ?? new Error("OAuth refresh lease lost")); return this.pushVault(envelopeJson, expectedRevision, { mcpId, leaseToken: lease!.leaseToken }); } });
      });
    } catch (error) { failure = error; throw error; }
    finally {
      if (renewal) clearInterval(renewal); renewal = null;
      try { const response = await this.request(`${leaseUrl}/release?machine=${encodeURIComponent(this.options.machineId)}`, { method: "POST", body: JSON.stringify({ leaseToken: lease.leaseToken }) }); if (!response.ok) throw new Error(`OAuth lease release failed (${response.status})`); }
      catch (error) { if (failure === undefined) throw error; }
    }
  }

  start(): void { this.controller = new AbortController(); this.stopped = false; this.connect(); }
  async stop(): Promise<void> {
    this.stopped = true;
    this.controller.abort(new Error("peer stopped"));
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.heartbeat = null; this.reconnectTimer = null; this.readyReject(new Error("peer stopped")); this.socket?.close(); this.socket = null;
    await Promise.allSettled([...this.activeTasks, this.installTail]);
  }
  private connect(): void {
    if (this.stopped) return;
    this.readyPromise = this.newReadiness();
    const base = new URL("/ws/peer", this.options.hubUrl); base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
    base.searchParams.set("machine", this.options.machineId);
    // Bun supports request headers in the WebSocket constructor; the cast keeps the browser-compatible TS declaration usable.
    const socket = new WebSocket(base, { headers: { authorization: `Bearer ${this.options.token}` } } as unknown as string[]);
    this.socket = socket;
    socket.onopen = () => {
      socket.send(JSON.stringify({ type: "hello", machineId: this.options.machineId, label: this.options.machineId, revision: this.revision }));
      this.heartbeat = setInterval(() => socket.send(JSON.stringify({ type: "heartbeat", revision: this.revision })), this.options.heartbeatMs ?? 15_000);
    };
    socket.onmessage = (event) => { const task = this.handleMessage(String(event.data), socket).finally(() => this.activeTasks.delete(task)); this.activeTasks.add(task); };
    socket.onclose = () => { if (this.heartbeat) clearInterval(this.heartbeat); this.heartbeat = null; this.socket = null; this.readyReject(new Error("peer connection closed before snapshot readiness")); if (!this.stopped) this.reconnectTimer = setTimeout(() => this.connect(), 1_000); };
    socket.onerror = () => socket.close();
  }
  private async handleMessage(raw: string, socket: WebSocket): Promise<void> {
    try {
      const message = decodeHubMessage(JSON.parse(raw));
      if (message.type === "welcome") { this.revision = message.revision; try { await this.pullSnapshot(); if (this.stopped) throw new Error("peer stopped"); this.readyResolve(); } catch (error) { this.readyReject(error instanceof Error ? error : new Error("snapshot installation failed")); socket.close(1011, "snapshot installation failed"); throw error; } }
      else if (message.type === "store_updated") { this.options.onStoreUpdated?.(message.revision); await this.pullSnapshot(); }
      else if (message.type === "rpc_request") {
        if (this.stopped) { try { socket.send(JSON.stringify({ type: "rpc_result", requestId: message.requestId, ok: false, error: "peer_stopped: peer is shutting down" })); } catch {} return; }
        await this.readyPromise;
        await this.installTail;
        if (this.installFailure) throw this.installFailure;
        if (this.stopped) return;
        const handler = this.options.onRpc?.[message.method];
        try {
          if (!handler) throw new Error(`no handler registered for ${message.method}`);
          const result = await handler(message.input);
          socket.send(JSON.stringify({ type: "rpc_result", requestId: message.requestId, ok: true, result }));
        } catch (error) {
          const tagged = error as { code?: string; _tag?: string; message?: string };
          const code = tagged?.code === "invalid_input" ? "invalid_input" : tagged?._tag === "ConflictError" || (tagged?.message ?? "").toLowerCase().includes("plan changed") ? "stale_plan" : "peer_error";
          socket.send(JSON.stringify({ type: "rpc_result", requestId: message.requestId, ok: false, error: `${code}: remote operation failed` }));
        }
      }
    } catch { socket.close(1008, "invalid hub message"); }
  }
}

export const makeHubSyncBackend = (client: HubPeerClient): SyncBackendShape => ({
  mode: "hub",
  getRevision: (machineId?: string) => Effect.tryPromise({ try: async () => {
    if (machineId !== undefined && machineId !== client.options.machineId) throw new Error("hub client only provides its paired machine revision");
    return computeStoreRevision(client.options.cachePath, client.options.machineId);
  }, catch: (error) => error as Error }),
  pullStore: (machineId: MachineId) => Effect.tryPromise({ try: async () => {
    if (machineId !== client.options.machineId) throw new Error("hub client only provides its paired machine");
    return client.pullSnapshot();
  }, catch: (error) => error as Error }),
  pushScopeManifest: (scope, manifest, expectedRevision) => Effect.tryPromise({ try: () => client.pushManifest(scope, manifest, expectedRevision), catch: (error) => error as Error }),
  pushVaultBlob: (envelopeJson, options) => Effect.tryPromise({ try: () => client.pushVault(envelopeJson, options?.expectedRevision, options?.oauthLease), catch: (error) => error as Error }),
  pullVaultBlob: () => Effect.tryPromise({ try: () => client.pullVault(), catch: (error) => error as Error }),
  listMachines: () => Effect.tryPromise({ try: async () => [client.options.machineId], catch: (error) => error as Error }),
});
