import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  ID_PATTERN, atomicWriteFile, canonicalJsonString, computeStoreRevision, containRoot, decodeScopeManifest,
  detectSyncConflicts, isPortableRelativePath, normalizeMachineDisplayName,
} from "@trousse/core";
import { decodeVaultEnvelope } from "../backend";
import { HubDatabase } from "./db";
import { decodePeerMessage, type PeerRpcMethod } from "./protocol";
import type { ServerWebSocket } from "bun";

interface PeerSocketData { machineId: string; }
type HubServerRef = { port?: number; requestIP: (request: Request) => { address: string } | null };
interface PendingRpc { resolve: (value: unknown) => void; reject: (reason: Error) => void; timer: ReturnType<typeof setTimeout>; ws: ServerWebSocket<PeerSocketData>; method: PeerRpcMethod; }
class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();
  async run<A>(fn: () => Promise<A>): Promise<A> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const previous = this.tail; this.tail = previous.then(() => next);
    await previous;
    try { return await fn(); } finally { release(); }
  }
}
export interface HubServerOptions {
  readonly storeRoot: string;
  readonly dbPath: string;
  readonly hostname?: string;
  readonly port?: number;
  readonly ownerPassphrase?: string;
  readonly trustLocalhost?: boolean;
  readonly publicOrigin?: string;
  readonly trustProxy?: boolean;
  readonly rpcTimeoutMs?: number;
  readonly publicUrl?: string;
  readonly allowInsecureRemoteLogin?: boolean;
  readonly fallbackHandler?: (request: Request, ctx: HubFallbackContext) => Promise<Response | undefined>;
}
export interface HubFallbackContext {
  readonly ownerAuthorized: (request: Request, modifying?: boolean) => boolean;
  readonly invokePeerRpc: (machineId: string, method: PeerRpcMethod, input?: unknown) => Promise<unknown>;
  readonly broadcastStoreUpdated: () => Promise<void>;
  readonly broadcastVaultUpdated: () => Promise<void>;
  readonly subscribeEvents: (listener: (event: unknown) => void) => () => void;
  readonly listPeers: () => ReturnType<HubDatabase["listPeers"]>;
  readonly runWriteLock: <A>(fn: () => Promise<A>) => Promise<A>;
  readonly sessionToken: (request: Request) => string | undefined;
  readonly sessionValid: (token: string) => boolean;
}
export interface HubServer {
  readonly server: ReturnType<typeof Bun.serve<PeerSocketData>>;
  readonly db: HubDatabase;
  readonly invokePeerRpc: HubFallbackContext["invokePeerRpc"];
  readonly broadcastStoreUpdated: HubFallbackContext["broadcastStoreUpdated"];
  readonly broadcastVaultUpdated: HubFallbackContext["broadcastVaultUpdated"];
  readonly subscribeEvents: HubFallbackContext["subscribeEvents"];
  readonly listPeers: HubFallbackContext["listPeers"];
  close(): void;
}

const json = (body: unknown, status = 200, headers?: Record<string, string>): Response => Response.json(body, { status, headers });
const sessionCookie = (token: string, secure: boolean): string => `trousse_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure ? "; Secure" : ""}`;
const bearer = (request: Request): string | null => {
  const header = request.headers.get("authorization");
  return header?.startsWith("Bearer ") ? header.slice(7) : null;
};
export const isValidPeerRpcResult = (method: PeerRpcMethod, result: unknown): boolean => {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const value = result as Record<string, unknown>;
  if (method === "plan") return typeof value.planDigest === "string" && Array.isArray(value.actions);
  if (method === "apply" || method === "apply-reviewed") return typeof value.applicationId === "string" && value.applicationId.trim().length > 0 && isValidPeerRpcResult("plan", value.plan);
  if (method === "history") return Array.isArray(value.applications) && value.applications.every((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const row = entry as Record<string, unknown>;
    return typeof row.id === "string" && /^[a-f0-9-]{8,64}$/.test(row.id) && typeof row.appliedAt === "string"
      && (row.appliedAt === "" || Number.isFinite(Date.parse(row.appliedAt))) && ["prepared", "applied", "rolling-back", "rolled-back"].includes(String(row.status));
  });
  if (method === "rollback") return value.rolledBack === true;
  return typeof value.ok === "boolean" && Array.isArray(value.findings);
};

export const startHubServer = async (options: HubServerOptions): Promise<HubServer> => {
  const normalizeHost = (host: string): string => host.toLowerCase().replace(/^\[|\]$/g, "");
  const isLoopback = (host: string): boolean => ["127.0.0.1", "::1", "localhost"].includes(normalizeHost(host)) || normalizeHost(host).startsWith("::ffff:127.");
  const publicOrigin = options.publicOrigin === undefined ? undefined : new URL(options.publicOrigin);
  let publicUrl: URL | undefined;
  if (options.publicUrl !== undefined) {
    try { publicUrl = new URL(options.publicUrl); } catch { /* validated below */ }
    if (!publicUrl || !["http:", "https:"].includes(publicUrl.protocol) || publicUrl.username || publicUrl.password) {
      throw new Error("publicUrl must be an HTTP or HTTPS URL without credentials");
    }
  }
  if (options.trustLocalhost === true && !isLoopback(options.hostname ?? "0.0.0.0")) throw new Error("trustLocalhost requires a loopback-bound listener");
  if (options.trustLocalhost === true && (options.publicOrigin !== undefined || options.trustProxy === true)) throw new Error("trustLocalhost cannot be combined with publicOrigin or trustProxy");
  const guard = await containRoot(options.storeRoot);
  await fs.mkdir(path.dirname(path.resolve(options.dbPath)), { recursive: true });
  const db = new HubDatabase(options.dbPath);
  if (options.ownerPassphrase !== undefined && !db.hasOwner()) db.setOwnerPassphrase(options.ownerPassphrase);
  const peers = new Map<string, ServerWebSocket<PeerSocketData>>();
  const reviewedOperationsPeers = new WeakSet<ServerWebSocket<PeerSocketData>>();
  const eventListeners = new Set<(event: unknown) => void>();
  const publishEvent = (event: unknown): void => { for (const listener of eventListeners) { try { listener(event); } catch { /* A disconnected event consumer must not affect Hub requests. */ } } };
  const rpc = new Map<string, PendingRpc>();
  const rejectSocketRpcs = (socket: ServerWebSocket<PeerSocketData>, reason: string): void => {
    for (const [id, pending] of rpc) if (pending.ws === socket) { clearTimeout(pending.timer); rpc.delete(id); pending.reject(new Error(reason)); }
  };
  const writes = new AsyncMutex();
  const getRevision = () => computeStoreRevision(guard.root);
  const snapshotRevision = (files: Record<string, { bytes: string; mode: number }>, machineId: string): string => {
    const hash = createHash("sha256");
    for (const scope of ["shared", `machines/${machineId}`]) {
      const entries = Object.entries(files).filter(([key]) => key.startsWith(`${scope}/`)).sort(([a], [b]) => {
        const left = a.slice(scope.length + 1).split("/"); const right = b.slice(scope.length + 1).split("/");
        for (let i = 0; i < Math.min(left.length, right.length); i += 1) if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
        return left.length - right.length;
      });
      for (const [key, file] of entries) {
        const relative = key.slice(scope.length + 1);
        hash.update(scope); hash.update("\0"); hash.update(relative); hash.update("\0");
        hash.update(createHash("sha256").update(Buffer.from(file.bytes, "base64")).digest("hex")); hash.update("\n");
      }
      hash.update(`scope:${scope}\0`);
    }
    return hash.digest("hex");
  };
  const getVaultRevision = async (): Promise<string> => {
    const target = path.join(guard.root, "vault", "vault.enc.json"); await guard.assertContained(target);
    let bytes: Buffer; try { bytes = await fs.readFile(target); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "empty"; throw error; }
    return createHash("sha256").update(bytes).digest("hex");
  };
  const broadcast = async () => {
    const revision = await getRevision();
    const event = { type: "store_updated", revision, vaultRevision: await getVaultRevision() };
    const payload = JSON.stringify(event);
    publishEvent(event);
    for (const [machineId, peer] of peers) {
      if (db.peer(machineId)?.revoked_at !== null) { peers.delete(machineId); peer.close(4001, "revoked"); rejectSocketRpcs(peer, "peer revoked"); continue; }
      try { peer.send(payload); } catch { /* closed socket */ }
    }
  };
  const authenticatedPeer = (request: Request, machineId: string): boolean => {
    const supplied = bearer(request);
    return supplied !== null && db.peerForToken(machineId, supplied);
  };
  const requestBoundary = (request: Request, serverRef: HubServerRef): boolean => {
    const url = new URL(request.url); const host = request.headers.get("host"); const origin = request.headers.get("origin");
    const socketIp = serverRef.requestIP(request)?.address ?? "";
    const listenPort = serverRef.port ?? options.port ?? 0;
    const hasForwarding = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"].some((name) => request.headers.has(name));
    if (options.trustLocalhost === true) {
      if (hasForwarding || !isLoopback(socketIp) || host === null) return false;
      const allowed = [`127.0.0.1:${listenPort}`, `localhost:${listenPort}`, `[::1]:${listenPort}`];
      if (!allowed.includes(host.toLowerCase())) return false;
      if (origin === null) return request.method === "GET";
      try { const parsed = new URL(origin); return origin === parsed.origin && parsed.origin === `${url.protocol}//${host}` && allowed.includes(parsed.host.toLowerCase()); } catch { return false; }
    }
    if (host === null) return false;
    if (publicOrigin !== undefined) {
      if (host.toLowerCase() !== publicOrigin.host.toLowerCase() || origin !== null && origin !== publicOrigin.origin) return false;
    } else if (host.toLowerCase() !== url.host.toLowerCase() || origin !== null && origin !== url.origin) return false;
    const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    if (forwardedProto === "https" && (options.trustProxy !== true || !isLoopback(socketIp))) return false;
    if (forwardedProto !== undefined && forwardedProto !== null && forwardedProto !== "https") return false;
    if (origin === null && request.method !== "GET") return false;
    if (publicOrigin === undefined && Number(url.port || (url.protocol === "https:" ? 443 : 80)) !== listenPort) return false;
    return true;
  };
  const ownerAuthorized = (request: Request, serverRef: HubServerRef, modifying = false): boolean => {
    const url = new URL(request.url); const host = request.headers.get("host");
    if (!requestBoundary(request, serverRef) || host === null) return false;
    const localHost = options.trustLocalhost === true && isLoopback(url.hostname);
    const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)trousse_session=([^;]+)/)?.[1];
    if (localHost && !modifying) return true;
    if (cookie === undefined || !db.verifySession(decodeURIComponent(cookie))) return false;
    if (!modifying) return true;
    const csrf = request.headers.get("x-csrf-token");
    return csrf !== null && db.verifySession(decodeURIComponent(cookie), csrf);
  };
  const invokePeerRpc: HubFallbackContext["invokePeerRpc"] = async (machineId, method, input) => {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(machineId)) throw new Error("invalid machine id");
    if (!db.peer(machineId) || db.peer(machineId)?.revoked_at !== null) { const stale = peers.get(machineId); if (stale) { peers.delete(machineId); stale.close(4001, "revoked"); rejectSocketRpcs(stale, "peer revoked"); } throw new Error("peer offline"); }
    const socket = peers.get(machineId);
    if (!socket || socket.readyState !== 1) throw new Error("peer offline");
    if ((method === "history" || method === "apply-reviewed") && !reviewedOperationsPeers.has(socket)) {
      await invokePeerRpc(machineId, "plan", { checkReviewedOperations: true });
      if (peers.get(machineId) !== socket || socket.readyState !== 1) throw new Error("peer disconnected");
      if (!reviewedOperationsPeers.has(socket)) throw Object.assign(new Error("peer needs an update"), { code: "peer_upgrade_required" });
    }
    const requestId = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => { rpc.delete(requestId); reject(new Error("rpc timeout")); }, options.rpcTimeoutMs ?? 30_000);
      rpc.set(requestId, { resolve, reject, timer, ws: socket, method });
      try {
        if (socket.send(JSON.stringify({ type: "rpc_request", requestId, method, ...(input === undefined ? {} : { input }) })) === 0) {
          clearTimeout(timer); rpc.delete(requestId); reject(new Error("RPC send dropped"));
        }
      } catch (error) { clearTimeout(timer); rpc.delete(requestId); reject(error instanceof Error ? error : new Error("RPC send failed")); }
    });
  };
  const fallbackContext: HubFallbackContext = {
    ownerAuthorized: (request, modifying = false) => ownerAuthorized(request, server, modifying),
    invokePeerRpc,
    broadcastStoreUpdated: broadcast,
    broadcastVaultUpdated: async () => publishEvent({ type: "vault_updated", revision: await getRevision(), vaultRevision: await getVaultRevision() }),
    subscribeEvents: (listener) => { eventListeners.add(listener); return () => eventListeners.delete(listener); },
    listPeers: () => db.listPeers(),
    runWriteLock: <A>(fn: () => Promise<A>) => writes.run(fn),
    sessionToken: (request) => { const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)trousse_session=([^;]+)/)?.[1]; return cookie ? decodeURIComponent(cookie) : undefined; },
    sessionValid: (token) => db.verifySession(token),
  };

  const server = Bun.serve<PeerSocketData>({
    hostname: options.hostname ?? "0.0.0.0",
    port: options.port ?? 0,
    fetch: async (request, serverRef): Promise<Response | undefined> => {
      const url = new URL(request.url);
      if (url.pathname === "/ws/peer" && request.method === "GET") {
        const machineId = url.searchParams.get("machine") ?? "";
        if (!authenticatedPeer(request, machineId)) return json({ error: "unauthorized" }, 401);
        if (serverRef.upgrade(request, { data: { machineId } })) return undefined;
        return json({ error: "websocket upgrade failed" }, 400);
      }
      const isTransportSecure = (req: Request, ref: HubServerRef, reqUrl: URL): boolean =>
        reqUrl.protocol === "https:" ||
        (options.trustProxy === true &&
          isLoopback(ref.requestIP(req)?.address ?? "") &&
          req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() === "https");

      if (url.pathname === "/api/auth/login" && request.method === "POST") {
        if (!requestBoundary(request, serverRef)) return json({ error: "invalid host or origin" }, 403);
        const secure = isTransportSecure(request, serverRef, url);
        const remote = publicOrigin !== undefined ? !isLoopback(publicOrigin.hostname) : !isLoopback(url.hostname);
        if (!secure && (remote || publicOrigin?.protocol === "https:") && options.allowInsecureRemoteLogin !== true) return json({ error: "HTTPS required" }, 400);
        let body: { passphrase?: unknown };
        try { body = await request.json() as typeof body; } catch { return json({ error: "invalid request" }, 400); }
        if (typeof body.passphrase !== "string" || !db.verifyOwnerPassphrase(body.passphrase)) return json({ error: "unauthorized" }, 401);
        const session = db.createSession();
        return json({ authenticated: true, mode: "hub", csrfToken: session.csrfToken, expiresAt: session.expiresAt }, 200, { "set-cookie": sessionCookie(session.token, secure), "x-trousse-csrf": session.csrfToken });
      }
      if (url.pathname === "/api/auth/logout" && request.method === "POST") {
        const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)trousse_session=([^;]+)/)?.[1];
        if (!ownerAuthorized(request, serverRef, true)) {
          if (cookie && requestBoundary(request, serverRef) && db.verifySession(decodeURIComponent(cookie))) return json({ error: "CSRF token mismatch", code: "csrf_mismatch" }, 403);
          return json({ error: "unauthorized" }, 401);
        }
        if (cookie) db.deleteSession(decodeURIComponent(cookie));
        const secure = isTransportSecure(request, serverRef, url);
        return json({ ok: true }, 200, { "set-cookie": `trousse_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? "; Secure" : ""}` });
      }
      if (url.pathname === "/api/auth/me" && request.method === "GET") {
        if (!ownerAuthorized(request, serverRef, false)) return json({ authenticated: false, mode: "hub" }, 401);
        const existingCookie = request.headers.get("cookie")?.match(/(?:^|;\s*)trousse_session=([^;]+)/)?.[1];
        const validExisting = existingCookie === undefined ? null : db.getSessionCsrfToken(decodeURIComponent(existingCookie));
        if (options.trustLocalhost === true && validExisting === null) {
          const session = db.createSession(); const secure = url.protocol === "https:";
          return json({ authenticated: true, mode: "hub", csrfToken: session.csrfToken }, 200, { "set-cookie": sessionCookie(session.token, secure), "x-trousse-csrf": session.csrfToken });
        }
        return json({ authenticated: true, mode: "hub", ...(validExisting ? { csrfToken: validExisting } : {}) }, 200, validExisting ? { "x-trousse-csrf": validExisting } : undefined);
      }

      if (url.pathname === "/api/hub/join" && request.method === "POST") {
        let body: { inviteToken?: unknown; machineId?: unknown; label?: unknown };
        try { body = await request.json() as typeof body; } catch { return json({ error: "invalid request" }, 400); }
        if (typeof body.inviteToken !== "string" || typeof body.machineId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(body.machineId)) return json({ error: "invalid request" }, 400);
        const joined = db.consumeInvite(body.inviteToken, body.machineId, normalizeMachineDisplayName(body.label) ?? db.peer(body.machineId)?.label ?? body.machineId);
        if (!joined) return json({ error: "invalid or expired invite" }, 401);
        const oldSocket = peers.get(joined.machineId); if (oldSocket) { peers.delete(joined.machineId); oldSocket.close(4001, "peer re-paired"); rejectSocketRpcs(oldSocket, "peer re-paired"); }
        publishEvent({ type: "peer_updated", machineId: joined.machineId, online: false });
        return json({ ...(options.publicUrl === undefined ? {} : { hubUrl: options.publicUrl }), machineId: joined.machineId, token: joined.bearerToken });
      }

      const snapshotMatch = url.pathname === "/api/sync/snapshot" && request.method === "GET";
      if (snapshotMatch) {
        const machineId = url.searchParams.get("machine") ?? "";
        if (!authenticatedPeer(request, machineId)) return json({ error: "unauthorized" }, 401);
        return writes.run(async () => {
        const conflicts = await detectSyncConflicts(guard.root);
        if (conflicts.length) return json({ error: "sync conflicts", files: conflicts }, 409);
        const files: Record<string, { bytes: string; mode: number }> = Object.create(null) as Record<string, { bytes: string; mode: number }>;
        let nonportable: string | null = null;
        for (const prefix of ["shared", `machines/${machineId}`]) {
          const root = path.join(guard.root, ...prefix.split("/"));
          await guard.assertContained(root);
          const walk = async (dir: string, rel: string): Promise<void> => {
            let entries;
            try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
            for (const entry of entries) {
              if (entry.name === ".git" || entry.name === "node_modules") continue;
              const child = path.join(dir, entry.name); await guard.assertContained(child);
              const childRel = rel ? `${rel}/${entry.name}` : entry.name;
              if (entry.isDirectory()) { await walk(child, childRel); if (nonportable !== null) return; }
              else if (entry.isFile()) {
                if (!isPortableRelativePath(childRel)) { nonportable = `${prefix}/${childRel}`; return; }
                const info = await fs.stat(child);
                Object.defineProperty(files, `${prefix}/${childRel}`, {
                  value: { bytes: (await fs.readFile(child)).toString("base64"), mode: info.mode & 0o777 },
                  enumerable: true, writable: true, configurable: true,
                });
              }
            }
          };
          await walk(root, "");
          if (nonportable !== null) return json({ error: "nonportable store path", path: nonportable }, 409);
        }
        const vaultPath = path.join(guard.root, "vault", "vault.enc.json");
        await guard.assertContained(vaultPath);
        let vaultBytes: Buffer | undefined;
        try { vaultBytes = await fs.readFile(vaultPath); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
        const vault = vaultBytes?.toString("utf8");
        const vaultRevision = vaultBytes === undefined ? "empty" : createHash("sha256").update(vaultBytes).digest("hex");
        return json({ revision: snapshotRevision(files, machineId), vaultRevision, files, ...(vault === undefined ? {} : { vault }) });
        });
      }

      const manifestMatch = /^\/api\/sync\/manifest\/(shared|[a-z0-9][a-z0-9_-]{0,63})$/.exec(url.pathname);
      if (manifestMatch && request.method === "PUT") {
        const scopeId = manifestMatch[1]!; const bodyMachine = url.searchParams.get("machine") ?? (scopeId === "shared" ? "" : scopeId);
        if (!authenticatedPeer(request, bodyMachine)) return json({ error: "unauthorized" }, 401);
        if (scopeId !== "shared" && scopeId !== bodyMachine) return json({ error: "forbidden" }, 403);
        return writes.run(async () => {
        const conflicts = await detectSyncConflicts(guard.root);
        if (conflicts.length) return json({ error: "sync conflicts", files: conflicts }, 409);
        let body: { manifest?: unknown; expectedRevision?: unknown };
        try { body = await request.json() as typeof body; } catch { return json({ error: "invalid request" }, 400); }
        const revision = await computeStoreRevision(guard.root, bodyMachine || undefined);
        if (typeof body.expectedRevision === "string" && body.expectedRevision !== revision) return json({ error: "revision conflict", revision }, 409);
        let manifest;
        try { manifest = decodeScopeManifest(body.manifest); } catch { return json({ error: "invalid manifest" }, 400); }
        const relative = scopeId === "shared" ? "shared/config.json" : `machines/${scopeId}/config.json`;
        const target = path.join(guard.root, ...relative.split("/")); await guard.assertContained(target);
        await atomicWriteFile(target, canonicalJsonString(manifest));
        const nextRevision = await computeStoreRevision(guard.root, bodyMachine || undefined);
        db.recordRevision(nextRevision, bodyMachine, `manifest update ${scopeId}`); await broadcast();
        return json({ revision: nextRevision, vaultRevision: await getVaultRevision() });
        });
      }

      if (url.pathname === "/api/sync/vault" && request.method === "GET") {
        const machineId = url.searchParams.get("machine") ?? "";
        if (!authenticatedPeer(request, machineId)) return json({ error: "unauthorized" }, 401);
        const vaultPath = path.join(guard.root, "vault", "vault.enc.json"); await guard.assertContained(vaultPath);
        return writes.run(async () => {
          let bytes: Buffer | null = null;
          try { bytes = await fs.readFile(vaultPath); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
          return json({ envelope: bytes?.toString("utf8") ?? null, vaultRevision: bytes === null ? "empty" : createHash("sha256").update(bytes).digest("hex") });
        });
      }
      if (url.pathname === "/api/sync/vault" && request.method === "PUT") {
        const machineId = url.searchParams.get("machine") ?? "";
        if (!authenticatedPeer(request, machineId)) return json({ error: "unauthorized" }, 401);
        let body: { envelope?: unknown; expectedRevision?: unknown; oauthLease?: { mcpId?: unknown; leaseToken?: unknown } };
        try { body = await request.json() as typeof body; } catch { return json({ error: "invalid request" }, 400); }
        if (typeof body.envelope !== "string") return json({ error: "invalid envelope" }, 400);
        try { decodeVaultEnvelope(JSON.parse(body.envelope)); } catch { return json({ error: "invalid envelope" }, 400); }
        return writes.run(async () => {
          const conflicts = await detectSyncConflicts(guard.root);
          if (conflicts.length) return json({ error: "sync conflicts", files: conflicts }, 409);
          if (body.oauthLease !== undefined) {
            const { mcpId, leaseToken } = body.oauthLease;
            if (typeof mcpId !== "string" || typeof leaseToken !== "string" || !db.isOAuthLeaseActive(mcpId, machineId, leaseToken)) return json({ error: "OAuth lease lost" }, 409);
          }
          const revision = await getVaultRevision();
          if (typeof body.expectedRevision === "string" && body.expectedRevision !== revision) return json({ error: "revision conflict", vaultRevision: revision }, 409);
          const target = path.join(guard.root, "vault", "vault.enc.json"); await guard.assertContained(target);
          await atomicWriteFile(target, `${body.envelope}\n`, 0o600);
          const nextRevision = await getVaultRevision(); db.recordRevision(await computeStoreRevision(guard.root, machineId), machineId, "vault update"); await broadcast();
          return json({ vaultRevision: nextRevision });
        });
      }

      const leaseMatch = /^\/api\/sync\/oauth-lease\/([^/]+)\/(acquire|renew|release)$/.exec(url.pathname);
      if (leaseMatch && request.method === "POST") {
        const machineId = url.searchParams.get("machine") ?? "";
        if (!authenticatedPeer(request, machineId)) return json({ error: "unauthorized" }, 401);
        const mcpId = decodeURIComponent(leaseMatch[1]!);
        if (leaseMatch[2] === "acquire") return writes.run(async () => { const lease = db.acquireOAuthLease(mcpId, machineId); return lease ? json(lease) : json({ error: "lease held" }, 409); });
        let body: { leaseToken?: unknown }; try { body = await request.json() as typeof body; } catch { return json({ error: "invalid request" }, 400); }
        if (typeof body.leaseToken !== "string") return json({ error: "invalid request" }, 400);
        const leaseToken = body.leaseToken;
        return writes.run(async () => leaseMatch[2] === "renew"
          ? db.renewOAuthLease(mcpId, machineId, leaseToken) ? json({ renewed: true }) : json({ error: "lease lost" }, 409)
          : json({ released: db.releaseOAuthLease(mcpId, machineId, leaseToken) }));
      }

      if (url.pathname.startsWith("/api/hub/") && !ownerAuthorized(request, serverRef, request.method !== "GET")) {
        const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)trousse_session=([^;]+)/)?.[1];
        if (request.method !== "GET" && cookie && requestBoundary(request, serverRef) && db.verifySession(decodeURIComponent(cookie))) return json({ error: "CSRF token mismatch", code: "csrf_mismatch" }, 403);
        return json({ error: "unauthorized" }, 401);
      }
      if (url.pathname === "/api/hub/invites" && request.method === "POST") {
        const body = await request.json().catch(() => null) as { machineId?: unknown; preventExisting?: unknown } | null;
        if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "invalid request" }, 400);
        if (body.preventExisting !== undefined && typeof body.preventExisting !== "boolean") return json({ code: "invalid_request", message: "preventExisting must be a boolean" }, 400);
        const preventExisting = body.preventExisting === true;
        if ((body.machineId !== undefined && (typeof body.machineId !== "string" || !ID_PATTERN.test(body.machineId))) || (preventExisting && (typeof body.machineId !== "string" || !isPortableRelativePath(body.machineId)))) return json({ code: "invalid_machine_id", message: "A valid machine ID is required" }, 400);
        const machineId = typeof body.machineId === "string" ? body.machineId : null;
        const invite = await writes.run(async () => {
          if (preventExisting && machineId && db.peer(machineId)?.revoked_at === null) return null;
          return db.createInvite(machineId, 10 * 60 * 1000, { allowExisting: !preventExisting });
        });
        if (!invite) return json({ code: "machine_already_connected", message: "A machine with this ID is already connected. Choose a different ID." }, 409);
        const requestOrigin = isTransportSecure(request, serverRef, url) ? `https://${url.host}` : url.origin;
        return json(preventExisting ? { ...invite, hubUrl: publicUrl?.origin ?? publicOrigin?.origin ?? requestOrigin } : invite);
      }
      if (url.pathname === "/api/hub/peers" && request.method === "GET") return json({ peers: db.listPeers() });
      const renameMatch = /^\/api\/hub\/peers\/([^/]+)\/name$/.exec(url.pathname);
      if (renameMatch && request.method === "PUT") {
        let machineId: string;
        try { machineId = decodeURIComponent(renameMatch[1]!); } catch { return json({ code: "invalid_machine_id", message: "Invalid machine ID" }, 400); }
        const body = await request.json().catch(() => null) as { displayName?: unknown; expectedName?: unknown } | null;
        if (!body || typeof body !== "object" || Array.isArray(body)) return json({ code: "invalid_request", message: "Invalid request" }, 400);
        const displayName = normalizeMachineDisplayName(body.displayName);
        if (!ID_PATTERN.test(machineId) || !displayName || typeof body.expectedName !== "string") return json({ code: "invalid_machine_name", message: "Enter a valid display name" }, 400);
        const outcome = await writes.run(async () => {
          const peer = db.peer(machineId);
          if (!peer || peer.revoked_at !== null) return "missing" as const;
          if ((normalizeMachineDisplayName(peer.label) ?? machineId) !== body.expectedName) return "conflict" as const;
          if (!db.renamePeer(machineId, displayName, peer.label)) return "conflict" as const;
          publishEvent({ type: "peer_updated", machineId, label: displayName });
          return "renamed" as const;
        });
        if (outcome === "missing") return json({ code: "machine_not_registered", message: "This machine is no longer connected" }, 404);
        if (outcome === "conflict") return json({ code: "machine_name_conflict", message: "The machine name changed. Reload and try again." }, 409);
        return json({ machineId, displayName });
      }
      const revokeMatch = /^\/api\/hub\/peers\/([^/]+)\/revoke$/.exec(url.pathname);
      if (revokeMatch && request.method === "POST") {
        const machineId = decodeURIComponent(revokeMatch[1]!); db.revokePeer(machineId);
        const socket = peers.get(machineId); if (socket) { peers.delete(machineId); socket.close(4001, "revoked"); rejectSocketRpcs(socket, "peer revoked"); }
        publishEvent({ type: "peer_updated", machineId, online: false });
        return json({ revoked: true });
      }
      const rpcMatch = /^\/api\/hub\/peers\/([^/]+)\/rpc$/.exec(url.pathname);
      if (rpcMatch && request.method === "POST") {
        const machineId = decodeURIComponent(rpcMatch[1]!);
        if (!ID_PATTERN.test(machineId)) return json({ error: "invalid machine id", code: "invalid_machine_id" }, 400);
        let body: { method?: unknown; input?: unknown }; try { body = await request.json() as typeof body; } catch { return json({ error: "invalid request" }, 400); }
        if (!["plan", "apply", "rollback", "doctor"].includes(String(body.method))) return json({ error: "invalid method", code: "invalid_method" }, 400);
        let result: unknown;
        try { result = await invokePeerRpc(machineId, body.method as "plan" | "apply" | "rollback" | "doctor", body.input); }
        catch (error) { const message = error instanceof Error ? error.message : ""; return json({ code: message.includes("timeout") ? "rpc_timeout" : message.includes("offline") || message.includes("disconnected") ? "peer_offline" : "peer_error", error: message.includes("timeout") ? "Peer request timed out" : message.includes("offline") || message.includes("disconnected") ? "Peer is unavailable" : "Peer request failed" }, message.includes("timeout") ? 504 : message.includes("offline") || message.includes("disconnected") ? 409 : 502); }
        const envelope = result as { ok?: boolean; error?: string };
        if (envelope.ok === false) return json({ code: envelope.error === "invalid_peer_response" ? "malformed_peer_response" : envelope.error?.startsWith("stale_plan:") ? "stale_plan" : envelope.error?.startsWith("invalid_input:") ? "invalid_input" : "peer_error", error: envelope.error === "invalid_peer_response" ? "malformed peer response" : envelope.error?.startsWith("stale_plan:") ? "Plan changed; review it before applying" : envelope.error?.startsWith("invalid_input:") ? "Invalid peer request" : "Peer request failed" }, envelope.error === "invalid_peer_response" ? 502 : envelope.error?.startsWith("stale_plan:") ? 409 : envelope.error?.startsWith("invalid_input:") ? 400 : 502);
        const payload = envelope && typeof envelope === "object" ? envelope as { result?: unknown } : {};
        const value = payload.result;
        const valid = isValidPeerRpcResult(body.method as "plan" | "apply" | "rollback" | "doctor", value);
        if (envelope.ok !== true || !valid) return json({ error: "malformed peer response", code: "malformed_peer_response" }, 502);
        return json(result);
      }
      if (url.pathname.startsWith("/api/")) {
        const modifying = !["GET", "HEAD", "OPTIONS"].includes(request.method);
        if (modifying) {
          const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)trousse_session=([^;]+)/)?.[1];
          if (cookie && requestBoundary(request, serverRef) && db.verifySession(decodeURIComponent(cookie)) && !ownerAuthorized(request, serverRef, true)) return json({ error: "CSRF token mismatch", code: "csrf_mismatch" }, 403);
        }
        if (!ownerAuthorized(request, serverRef, modifying)) return json({ error: "unauthorized" }, 401);
      }
      const fallback = await options.fallbackHandler?.(request, fallbackContext);
      if (fallback) return fallback;
      return json({ error: "not found" }, 404);
    },
    websocket: {
      open(socket) {
        const previous = peers.get(socket.data.machineId);
        if (previous && previous !== socket) { peers.delete(socket.data.machineId); previous.close(4001, "superseded"); rejectSocketRpcs(previous, "peer connection superseded"); }
        peers.set(socket.data.machineId, socket); db.setPeerState(socket.data.machineId, { online: true }); publishEvent({ type: "peer_updated", machineId: socket.data.machineId, online: true });
        void Promise.all([getRevision(), getVaultRevision()]).then(([revision, vaultRevision]) => {
          if (peers.get(socket.data.machineId) === socket) socket.send(JSON.stringify({ type: "welcome", revision, vaultRevision, machineId: socket.data.machineId }));
        });
      },
      message(socket, message) {
        if (peers.get(socket.data.machineId) !== socket) return;
        if (!db.peer(socket.data.machineId) || db.peer(socket.data.machineId)?.revoked_at !== null) { peers.delete(socket.data.machineId); socket.close(4001, "revoked"); rejectSocketRpcs(socket, "peer revoked"); return; }
        try {
          const data = JSON.parse(String(message)); const parsed = decodePeerMessage(data);
          if (parsed.type === "hello") {
            if (parsed.machineId !== socket.data.machineId) { socket.close(1008, "machine identity mismatch"); return; }
            db.setPeerState(socket.data.machineId, { online: true, appliedRevision: parsed.revision, driftSummary: parsed.driftSummary });
            publishEvent({ type: "peer_updated", machineId: socket.data.machineId, online: true, revision: parsed.revision });
          }
          else if (parsed.type === "heartbeat") { db.setPeerState(socket.data.machineId, { online: true, appliedRevision: parsed.revision, driftSummary: parsed.driftSummary }); publishEvent({ type: "peer_updated", machineId: socket.data.machineId, online: true, revision: parsed.revision }); socket.send(JSON.stringify({ type: "pong", at: new Date().toISOString() })); }
          else {
            const pending = rpc.get(parsed.requestId);
            if (pending?.ws !== socket) return;
            clearTimeout(pending.timer);
            rpc.delete(parsed.requestId);
            const valid = parsed.ok && isValidPeerRpcResult(pending.method, parsed.result);
            if (valid && pending.method === "plan" && (parsed.result as { reviewedOperations?: unknown }).reviewedOperations === true) reviewedOperationsPeers.add(socket);
            pending.resolve(valid ? { ok: true, result: parsed.result } : parsed.ok ? { ok: false, error: "invalid_peer_response" } : { ok: false, error: parsed.error });
          }
        } catch { socket.close(1008, "invalid message"); }
      },
      close(socket) {
        if (peers.get(socket.data.machineId) === socket) { peers.delete(socket.data.machineId); db.setPeerState(socket.data.machineId, { online: false }); publishEvent({ type: "peer_updated", machineId: socket.data.machineId, online: false }); }
        rejectSocketRpcs(socket, "peer disconnected");
      },
    },
  });
  return { server, db, invokePeerRpc, broadcastStoreUpdated: broadcast, broadcastVaultUpdated: async () => publishEvent({ type: "vault_updated", revision: await getRevision(), vaultRevision: await getVaultRevision() }), subscribeEvents: (listener) => { eventListeners.add(listener); return () => eventListeners.delete(listener); }, listPeers: () => db.listPeers(), close: () => { eventListeners.clear(); for (const pending of rpc.values()) { clearTimeout(pending.timer); pending.reject(new Error("server closed")); } rpc.clear(); server.stop(true); db.close(); } };
};
