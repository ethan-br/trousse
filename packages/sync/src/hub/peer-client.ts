import path from "node:path";
import { Effect } from "effect";
import { atomicWriteFile, containRoot, isPortableRelativePath, MachineId } from "@trousse/core";
import { type SyncBackendShape, decodeSnapshot } from "../backend";
import { decodeHubMessage } from "./protocol";

export interface JoinHubOptions { readonly hubUrl: string; readonly inviteToken: string; readonly machineId: MachineId; readonly label?: string; }
export interface HubCredentials { readonly hubUrl: string; readonly machineId: MachineId; readonly token: string; }
export const joinHub = async (options: JoinHubOptions): Promise<HubCredentials> => {
  const response = await fetch(new URL("/api/hub/join", options.hubUrl), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ inviteToken: options.inviteToken, machineId: options.machineId, ...(options.label === undefined ? {} : { label: options.label }) }),
  });
  if (!response.ok) throw new Error(`hub join failed (${response.status})`);
  const body = await response.json() as { hubUrl: string; machineId: MachineId; token: string };
  return { hubUrl: body.hubUrl, machineId: body.machineId, token: body.token };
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
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private revision = "";
  constructor(readonly options: HubPeerClientOptions) {}

  private async request(pathname: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.options.token}`);
    if (init.body !== undefined) headers.set("content-type", "application/json");
    return fetch(new URL(pathname, this.options.hubUrl), { ...init, headers });
  }

  async pullSnapshot(): Promise<{ revision: string; conflicts: readonly string[]; syncedAt: string }> {
    const response = await this.request(`/api/sync/snapshot?machine=${encodeURIComponent(this.options.machineId)}`);
    if (!response.ok) throw new Error(`hub snapshot failed (${response.status})`);
    const snapshot = decodeSnapshot(await response.json());
    const guard = await containRoot(this.options.cachePath);
    for (const [relative, file] of Object.entries(snapshot.files)) {
      if (!isPortableRelativePath(relative)) throw new Error(`unsafe snapshot path: ${relative}`);
      const target = path.join(guard.root, ...relative.split("/")); await guard.assertContained(target);
      await atomicWriteFile(target, Buffer.from(file.bytes, "base64"), file.mode);
    }
    if (snapshot.vault !== undefined) {
      const vault = path.join(guard.root, "vault", "vault.enc.json"); await guard.assertContained(vault);
      await atomicWriteFile(vault, snapshot.vault, 0o600);
    }
    this.revision = snapshot.revision;
    return { revision: snapshot.revision, conflicts: [], syncedAt: new Date().toISOString() };
  }

  async pushManifest(scope: "shared" | { readonly machine: MachineId }, manifest: unknown, expectedRevision?: string): Promise<string> {
    const scopeId = typeof scope === "string" ? scope : scope.machine;
    const response = await this.request(`/api/sync/manifest/${encodeURIComponent(scopeId)}?machine=${encodeURIComponent(this.options.machineId)}`, {
      method: "PUT", body: JSON.stringify({ manifest, ...(expectedRevision === undefined ? {} : { expectedRevision }) }),
    });
    if (!response.ok) throw new Error(`hub manifest push failed (${response.status})`);
    const body = await response.json() as { revision: string }; this.revision = body.revision; return body.revision;
  }

  async pushVault(envelope: string, expectedRevision?: string): Promise<string> {
    const response = await this.request(`/api/sync/vault?machine=${encodeURIComponent(this.options.machineId)}`, { method: "PUT", body: JSON.stringify({ envelope, ...(expectedRevision === undefined ? {} : { expectedRevision }) }) });
    if (!response.ok) throw new Error(`hub vault push failed (${response.status})`);
    const body = await response.json() as { revision: string }; this.revision = body.revision; return body.revision;
  }
  async pullVault(): Promise<string | null> {
    const response = await this.request(`/api/sync/vault?machine=${encodeURIComponent(this.options.machineId)}`);
    if (!response.ok) throw new Error(`hub vault pull failed (${response.status})`);
    return (await response.json() as { envelope: string | null }).envelope;
  }

  async withOAuthRefreshLease<A>(mcpId: string, fn: () => Promise<A>): Promise<A> {
    const leaseUrl = `/api/sync/oauth-lease/${encodeURIComponent(mcpId)}`;
    let lease: { leaseToken: string } | null = null;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const response = await this.request(`${leaseUrl}/acquire?machine=${encodeURIComponent(this.options.machineId)}`, { method: "POST" });
      if (response.ok) { lease = await response.json() as { leaseToken: string }; break; }
      if (response.status !== 409) throw new Error(`OAuth lease acquire failed (${response.status})`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (lease === null) throw new Error("timed out waiting for OAuth refresh lease");
    try { return await fn(); }
    finally {
      await this.request(`${leaseUrl}/release?machine=${encodeURIComponent(this.options.machineId)}`, { method: "POST", body: JSON.stringify({ leaseToken: lease.leaseToken }) });
    }
  }

  start(): void { this.stopped = false; this.connect(); }
  stop(): void {
    this.stopped = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.heartbeat = null; this.reconnectTimer = null; this.socket?.close(); this.socket = null;
  }
  private connect(): void {
    if (this.stopped) return;
    const base = new URL("/ws/peer", this.options.hubUrl); base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
    base.searchParams.set("machine", this.options.machineId);
    // Bun supports request headers in the WebSocket constructor; the cast keeps the browser-compatible TS declaration usable.
    const socket = new WebSocket(base, { headers: { authorization: `Bearer ${this.options.token}` } } as unknown as string[]);
    this.socket = socket;
    socket.onopen = () => {
      socket.send(JSON.stringify({ type: "hello", machineId: this.options.machineId, label: this.options.machineId, revision: this.revision }));
      this.heartbeat = setInterval(() => socket.send(JSON.stringify({ type: "heartbeat", revision: this.revision })), this.options.heartbeatMs ?? 15_000);
    };
    socket.onmessage = (event) => { void this.handleMessage(String(event.data), socket); };
    socket.onclose = () => { if (this.heartbeat) clearInterval(this.heartbeat); this.heartbeat = null; this.socket = null; if (!this.stopped) this.reconnectTimer = setTimeout(() => this.connect(), 1_000); };
    socket.onerror = () => socket.close();
  }
  private async handleMessage(raw: string, socket: WebSocket): Promise<void> {
    try {
      const message = decodeHubMessage(JSON.parse(raw));
      if (message.type === "welcome") { this.revision = message.revision; await this.pullSnapshot(); }
      else if (message.type === "store_updated") { this.options.onStoreUpdated?.(message.revision); await this.pullSnapshot(); }
      else if (message.type === "rpc_request") {
        const handler = this.options.onRpc?.[message.method];
        try {
          if (!handler) throw new Error(`no handler registered for ${message.method}`);
          const result = await handler(message.input);
          socket.send(JSON.stringify({ type: "rpc_result", requestId: message.requestId, ok: true, result }));
        } catch (error) {
          socket.send(JSON.stringify({ type: "rpc_result", requestId: message.requestId, ok: false, error: error instanceof Error ? error.message : "remote operation failed" }));
        }
      }
    } catch { socket.close(1008, "invalid hub message"); }
  }
}

export const makeHubSyncBackend = (client: HubPeerClient): SyncBackendShape => ({
  mode: "hub",
  getRevision: (machineId?: string) => Effect.tryPromise({ try: async () => {
    if (machineId !== undefined && machineId !== client.options.machineId) throw new Error("hub client only provides its paired machine revision");
    return (await client.pullSnapshot()).revision;
  }, catch: (error) => error as Error }),
  pullStore: (machineId: MachineId) => Effect.tryPromise({ try: async () => {
    if (machineId !== client.options.machineId) throw new Error("hub client only provides its paired machine");
    return client.pullSnapshot();
  }, catch: (error) => error as Error }),
  pushScopeManifest: (scope, manifest, expectedRevision) => Effect.tryPromise({ try: () => client.pushManifest(scope, manifest, expectedRevision), catch: (error) => error as Error }),
  pushVaultBlob: (envelopeJson, expectedRevision) => Effect.tryPromise({ try: () => client.pushVault(envelopeJson, expectedRevision), catch: (error) => error as Error }),
  pullVaultBlob: () => Effect.tryPromise({ try: () => client.pullVault(), catch: (error) => error as Error }),
  listMachines: () => Effect.tryPromise({ try: async () => [client.options.machineId], catch: (error) => error as Error }),
});
