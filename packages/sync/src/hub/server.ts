import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  atomicWriteFile, canonicalJsonString, computeStoreRevision, containRoot, decodeScopeManifest,
  detectSyncConflicts, isPortableRelativePath,
} from "@trousse/core";
import { decodeVaultEnvelope } from "../backend";
import { HubDatabase } from "./db";
import { decodePeerMessage } from "./protocol";
import type { ServerWebSocket } from "bun";

interface PeerSocketData { machineId: string; }
interface PendingRpc { resolve: (value: unknown) => void; timer: ReturnType<typeof setTimeout>; }
export interface HubServerOptions {
  readonly storeRoot: string;
  readonly dbPath: string;
  readonly hostname?: string;
  readonly port?: number;
  readonly ownerPassphrase?: string;
  readonly trustLocalhost?: boolean;
  readonly rpcTimeoutMs?: number;
}
export interface HubServer {
  readonly server: ReturnType<typeof Bun.serve<PeerSocketData>>;
  readonly db: HubDatabase;
  close(): void;
}

const json = (body: unknown, status = 200, headers?: Record<string, string>): Response => Response.json(body, { status, headers });
const sessionCookie = (token: string): string => `trousse_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`;
const bearer = (request: Request): string | null => {
  const header = request.headers.get("authorization");
  return header?.startsWith("Bearer ") ? header.slice(7) : null;
};

export const startHubServer = async (options: HubServerOptions): Promise<HubServer> => {
  const guard = await containRoot(options.storeRoot);
  await fs.mkdir(path.dirname(path.resolve(options.dbPath)), { recursive: true });
  const db = new HubDatabase(options.dbPath);
  if (options.ownerPassphrase !== undefined && !db.hasOwner()) db.setOwnerPassphrase(options.ownerPassphrase);
  const peers = new Map<string, ServerWebSocket<PeerSocketData>>();
  const rpc = new Map<string, PendingRpc>();
  const getRevision = () => computeStoreRevision(guard.root);
  const broadcast = async () => {
    const revision = await getRevision();
    const payload = JSON.stringify({ type: "store_updated", revision });
    for (const peer of peers.values()) { try { peer.send(payload); } catch { /* closed socket */ } }
  };
  const authenticatedPeer = (request: Request, machineId: string): boolean => {
    const supplied = bearer(request);
    return supplied !== null && db.peerForToken(machineId, supplied);
  };
  const ownerAuthorized = (request: Request, modifying = false, remoteAddress?: string): boolean => {
    const localHost = options.trustLocalhost === true && remoteAddress !== undefined &&
      (remoteAddress === "127.0.0.1" || remoteAddress === "::1" || remoteAddress.startsWith("::ffff:127."));
    if (localHost) return true;
    const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)trousse_session=([^;]+)/)?.[1];
    if (cookie === undefined || !db.verifySession(decodeURIComponent(cookie))) return false;
    if (!modifying) return true;
    const csrf = request.headers.get("x-csrf-token");
    return csrf !== null && db.verifySession(decodeURIComponent(cookie), csrf);
  };

  const server = Bun.serve<PeerSocketData>({
    hostname: options.hostname ?? "0.0.0.0",
    port: options.port ?? 0,
    fetch: async (request, serverRef) => {
      const url = new URL(request.url);
      if (url.pathname === "/ws/peer" && request.method === "GET") {
        const machineId = url.searchParams.get("machine") ?? "";
        if (!authenticatedPeer(request, machineId)) return json({ error: "unauthorized" }, 401);
        if (serverRef.upgrade(request, { data: { machineId } })) return undefined;
        return json({ error: "websocket upgrade failed" }, 400);
      }
      if (url.pathname === "/api/auth/login" && request.method === "POST") {
        let body: { passphrase?: unknown };
        try { body = await request.json() as typeof body; } catch { return json({ error: "invalid request" }, 400); }
        if (typeof body.passphrase !== "string" || !db.verifyOwnerPassphrase(body.passphrase)) return json({ error: "unauthorized" }, 401);
        const session = db.createSession();
        return json({ csrfToken: session.csrfToken, expiresAt: session.expiresAt }, 200, { "set-cookie": sessionCookie(session.token) });
      }
      if (url.pathname === "/api/auth/logout" && request.method === "POST") {
        if (!ownerAuthorized(request, true, serverRef.requestIP(request)?.address)) return json({ error: "unauthorized" }, 401);
        const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)trousse_session=([^;]+)/)?.[1];
        if (cookie) db.deleteSession(decodeURIComponent(cookie));
        return json({ ok: true }, 200, { "set-cookie": "trousse_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" });
      }
      if (url.pathname === "/api/auth/me" && request.method === "GET") {
        return ownerAuthorized(request, false, serverRef.requestIP(request)?.address) ? json({ authenticated: true }) : json({ authenticated: false }, 401);
      }

      if (url.pathname === "/api/hub/join" && request.method === "POST") {
        let body: { inviteToken?: unknown; machineId?: unknown; label?: unknown };
        try { body = await request.json() as typeof body; } catch { return json({ error: "invalid request" }, 400); }
        if (typeof body.inviteToken !== "string" || typeof body.machineId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(body.machineId)) return json({ error: "invalid request" }, 400);
        const joined = db.consumeInvite(body.inviteToken, body.machineId);
        if (!joined) return json({ error: "invalid or expired invite" }, 401);
        const peer = db.db.query("UPDATE peers SET label=? WHERE machine_id=?").run(typeof body.label === "string" ? body.label.slice(0, 128) : body.machineId, body.machineId);
        void peer;
        return json({ hubUrl: `${url.protocol}//${url.host}`, machineId: joined.machineId, token: joined.bearerToken });
      }

      const snapshotMatch = url.pathname === "/api/sync/snapshot" && request.method === "GET";
      if (snapshotMatch) {
        const machineId = url.searchParams.get("machine") ?? "";
        if (!authenticatedPeer(request, machineId)) return json({ error: "unauthorized" }, 401);
        const conflicts = await detectSyncConflicts(guard.root);
        if (conflicts.length) return json({ error: "sync conflicts", files: conflicts }, 409);
        const files: Record<string, { bytes: string; mode: number }> = Object.create(null) as Record<string, { bytes: string; mode: number }>;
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
              if (entry.isDirectory()) await walk(child, childRel);
              else if (entry.isFile() && isPortableRelativePath(childRel)) {
                const info = await fs.stat(child);
                files[`${prefix}/${childRel}`] = { bytes: (await fs.readFile(child)).toString("base64"), mode: info.mode & 0o777 };
              }
            }
          };
          await walk(root, "");
        }
        const vaultPath = path.join(guard.root, "vault", "vault.enc.json");
        await guard.assertContained(vaultPath);
        let vault: string | undefined;
        try { vault = await fs.readFile(vaultPath, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
        return json({ revision: await computeStoreRevision(guard.root, machineId), files, ...(vault === undefined ? {} : { vault }) });
      }

      const manifestMatch = /^\/api\/sync\/manifest\/(shared|[a-z0-9][a-z0-9_-]{0,63})$/.exec(url.pathname);
      if (manifestMatch && request.method === "PUT") {
        const scopeId = manifestMatch[1]!; const bodyMachine = url.searchParams.get("machine") ?? (scopeId === "shared" ? "" : scopeId);
        if (!authenticatedPeer(request, bodyMachine)) return json({ error: "unauthorized" }, 401);
        if (scopeId !== "shared" && scopeId !== bodyMachine) return json({ error: "forbidden" }, 403);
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
        return json({ revision: nextRevision });
      }

      if (url.pathname === "/api/sync/vault" && request.method === "GET") {
        const machineId = url.searchParams.get("machine") ?? "";
        if (!authenticatedPeer(request, machineId)) return json({ error: "unauthorized" }, 401);
        const vaultPath = path.join(guard.root, "vault", "vault.enc.json"); await guard.assertContained(vaultPath);
        try { return json({ envelope: await fs.readFile(vaultPath, "utf8") }); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return json({ envelope: null }); throw e; }
      }
      if (url.pathname === "/api/sync/vault" && request.method === "PUT") {
        const machineId = url.searchParams.get("machine") ?? "";
        if (!authenticatedPeer(request, machineId)) return json({ error: "unauthorized" }, 401);
        let body: { envelope?: unknown; expectedRevision?: unknown };
        try { body = await request.json() as typeof body; } catch { return json({ error: "invalid request" }, 400); }
        if (typeof body.envelope !== "string") return json({ error: "invalid envelope" }, 400);
        try { decodeVaultEnvelope(JSON.parse(body.envelope)); } catch { return json({ error: "invalid envelope" }, 400); }
        const revision = await computeStoreRevision(guard.root, machineId);
        if (typeof body.expectedRevision === "string" && body.expectedRevision !== revision) return json({ error: "revision conflict", revision }, 409);
        const target = path.join(guard.root, "vault", "vault.enc.json"); await guard.assertContained(target);
        await atomicWriteFile(target, `${body.envelope}\n`, 0o600);
        const nextRevision = await computeStoreRevision(guard.root, machineId); db.recordRevision(nextRevision, machineId, "vault update"); await broadcast();
        return json({ revision: nextRevision });
      }

      const leaseMatch = /^\/api\/sync\/oauth-lease\/([^/]+)\/(acquire|release)$/.exec(url.pathname);
      if (leaseMatch && request.method === "POST") {
        const machineId = url.searchParams.get("machine") ?? "";
        if (!authenticatedPeer(request, machineId)) return json({ error: "unauthorized" }, 401);
        const mcpId = decodeURIComponent(leaseMatch[1]!);
        if (leaseMatch[2] === "acquire") {
          const lease = db.acquireOAuthLease(mcpId, machineId);
          return lease ? json(lease) : json({ error: "lease held" }, 409);
        }
        let body: { leaseToken?: unknown }; try { body = await request.json() as typeof body; } catch { return json({ error: "invalid request" }, 400); }
        return json({ released: typeof body.leaseToken === "string" && db.releaseOAuthLease(mcpId, body.leaseToken) });
      }

      if (url.pathname.startsWith("/api/hub/") && !ownerAuthorized(request, request.method !== "GET", serverRef.requestIP(request)?.address)) return json({ error: "unauthorized" }, 401);
      if (url.pathname === "/api/hub/invites" && request.method === "POST") {
        let body: { machineId?: unknown }; try { body = await request.json() as typeof body; } catch { return json({ error: "invalid request" }, 400); }
        const invite = db.createInvite(typeof body.machineId === "string" ? body.machineId : null); return json(invite);
      }
      if (url.pathname === "/api/hub/peers" && request.method === "GET") return json({ peers: db.listPeers() });
      const revokeMatch = /^\/api\/hub\/peers\/([^/]+)\/revoke$/.exec(url.pathname);
      if (revokeMatch && request.method === "POST") {
        const machineId = decodeURIComponent(revokeMatch[1]!); db.revokePeer(machineId);
        const socket = peers.get(machineId); if (socket) { socket.close(4001, "revoked"); peers.delete(machineId); }
        return json({ revoked: true });
      }
      const rpcMatch = /^\/api\/hub\/peers\/([^/]+)\/rpc$/.exec(url.pathname);
      if (rpcMatch && request.method === "POST") {
        const machineId = decodeURIComponent(rpcMatch[1]!); const socket = peers.get(machineId);
        if (!socket) return json({ error: "peer offline" }, 409);
        let body: { method?: unknown; input?: unknown }; try { body = await request.json() as typeof body; } catch { return json({ error: "invalid request" }, 400); }
        if (!["plan", "apply", "rollback", "doctor"].includes(String(body.method))) return json({ error: "invalid method" }, 400);
        const requestId = randomUUID();
        const result = await new Promise<unknown>((resolve) => {
          const timer = setTimeout(() => { rpc.delete(requestId); resolve({ error: "rpc timeout" }); }, options.rpcTimeoutMs ?? 30_000);
          rpc.set(requestId, { resolve, timer });
          socket.send(JSON.stringify({ type: "rpc_request", requestId, method: body.method, ...(body.input === undefined ? {} : { input: body.input }) }));
        });
        return json(result);
      }
      return json({ error: "not found" }, 404);
    },
    websocket: {
      open(socket) {
        peers.set(socket.data.machineId, socket); db.setPeerState(socket.data.machineId, { online: true });
        void getRevision().then((revision) => socket.send(JSON.stringify({ type: "welcome", revision, machineId: socket.data.machineId })));
      },
      message(socket, message) {
        try {
          const data = JSON.parse(String(message)); const parsed = decodePeerMessage(data);
          if (parsed.type === "hello") {
            if (parsed.machineId !== socket.data.machineId) { socket.close(1008, "machine identity mismatch"); return; }
            db.setPeerState(socket.data.machineId, { online: true, appliedRevision: parsed.revision, driftSummary: parsed.driftSummary });
          }
          else if (parsed.type === "heartbeat") { db.setPeerState(socket.data.machineId, { online: true, appliedRevision: parsed.revision, driftSummary: parsed.driftSummary }); socket.send(JSON.stringify({ type: "pong", at: new Date().toISOString() })); }
          else {
            const pending = rpc.get(parsed.requestId); if (pending) { clearTimeout(pending.timer); rpc.delete(parsed.requestId); pending.resolve(parsed.ok ? { ok: true, result: parsed.result } : { ok: false, error: parsed.error }); }
          }
        } catch { socket.close(1008, "invalid message"); }
      },
      close(socket) { if (peers.get(socket.data.machineId) === socket) peers.delete(socket.data.machineId); db.setPeerState(socket.data.machineId, { online: false }); },
    },
  });
  return { server, db, close: () => { for (const pending of rpc.values()) { clearTimeout(pending.timer); pending.resolve({ error: "server closed" }); } rpc.clear(); server.stop(true); db.close(); } };
};
