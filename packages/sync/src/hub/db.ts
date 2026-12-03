import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync } from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const fixedEqual = (left: string, right: string): boolean => {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
};
const token = (bytes = 32): string => randomBytes(bytes).toString("base64url");

export interface HubPeer {
  machine_id: string;
  label: string;
  created_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
  applied_revision: string | null;
  drift_summary_json: string | null;
  online: number;
}

export class HubDatabase {
  readonly db: Database;
  private readonly now: () => number;

  constructor(filePath: string, options: { readonly now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
    const absolute = path.resolve(filePath);
    this.db = new Database(absolute, { create: true, strict: true });
    if (process.platform !== "win32") chmodSync(absolute, 0o600);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS owner_auth (id INTEGER PRIMARY KEY CHECK(id = 1), salt TEXT NOT NULL, hash TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS hub_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS web_sessions (token_hash TEXT PRIMARY KEY, csrf_hash TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invite_tokens (token_hash TEXT PRIMARY KEY, machine_id TEXT, expires_at TEXT NOT NULL, used_at TEXT, revoked_at TEXT, allow_existing INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS peers (machine_id TEXT PRIMARY KEY, label TEXT NOT NULL, token_hash TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT, last_seen_at TEXT, applied_revision TEXT, drift_summary_json TEXT, online INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS revisions (id INTEGER PRIMARY KEY AUTOINCREMENT, revision TEXT NOT NULL, actor TEXT NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS oauth_leases (mcp_id TEXT PRIMARY KEY, lease_token TEXT NOT NULL, holder_machine_id TEXT NOT NULL, expires_at TEXT NOT NULL);
    `);
    this.db.transaction(() => {
      const inviteColumns = this.db.query("PRAGMA table_info(invite_tokens)").all() as { name: string }[];
      if (!inviteColumns.some(column => column.name === "allow_existing")) {
        this.db.exec("ALTER TABLE invite_tokens ADD COLUMN allow_existing INTEGER NOT NULL DEFAULT 1");
      }
    }).immediate();
    this.db.query("INSERT OR IGNORE INTO hub_meta(key,value) VALUES('server_secret',?)").run(randomBytes(32).toString("hex"));
  }

  close(): void { this.db.close(); }

  setOwnerPassphrase(passphrase: string): void {
    const salt = randomBytes(16).toString("hex");
    const hash = scryptSync(passphrase, salt, 32).toString("hex");
    this.db.query("INSERT INTO owner_auth(id,salt,hash,updated_at) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET salt=excluded.salt, hash=excluded.hash, updated_at=excluded.updated_at").run(salt, hash, new Date().toISOString());
  }

  verifyOwnerPassphrase(passphrase: string): boolean {
    const row = this.db.query("SELECT salt, hash FROM owner_auth WHERE id=1").get() as { salt: string; hash: string } | null;
    if (row === null) return false;
    return fixedEqual(scryptSync(passphrase, row.salt, 32).toString("hex"), row.hash);
  }

  hasOwner(): boolean { return this.db.query("SELECT 1 AS value FROM owner_auth WHERE id=1").get() !== null; }

  createSession(ttlMs = 30 * 24 * 60 * 60 * 1000): { token: string; csrfToken: string; expiresAt: string } {
    const sessionToken = token(); const csrfToken = this.deriveCsrf(sessionToken); const now = this.now();
    const expiresAt = new Date(now + ttlMs).toISOString();
    this.db.query("INSERT INTO web_sessions(token_hash,csrf_hash,created_at,expires_at) VALUES(?,?,?,?)").run(sha256(sessionToken), sha256(csrfToken), new Date(now).toISOString(), expiresAt);
    return { token: sessionToken, csrfToken, expiresAt };
  }

  private deriveCsrf(sessionToken: string): string {
    const row = this.db.query("SELECT value FROM hub_meta WHERE key='server_secret'").get() as { value: string } | null;
    if (row === null) throw new Error("Hub server secret is missing");
    return createHmac("sha256", Buffer.from(row.value, "hex")).update(sessionToken).digest("base64url");
  }

  getSessionCsrfToken(sessionToken: string): string | null {
    if (!this.verifySession(sessionToken)) return null;
    const csrfToken = this.deriveCsrf(sessionToken);
    const row = this.db.query("SELECT csrf_hash FROM web_sessions WHERE token_hash=?").get(sha256(sessionToken)) as { csrf_hash: string } | null;
    if (row === null) return null;
    const csrfHash = sha256(csrfToken);
    if (!fixedEqual(csrfHash, row.csrf_hash)) this.db.query("UPDATE web_sessions SET csrf_hash=? WHERE token_hash=?").run(csrfHash, sha256(sessionToken));
    return csrfToken;
  }

  verifySession(sessionToken: string, csrfToken?: string): boolean {
    const row = this.db.query("SELECT token_hash, csrf_hash, expires_at FROM web_sessions WHERE token_hash=?").get(sha256(sessionToken)) as { token_hash: string; csrf_hash: string; expires_at: string } | null;
    if (row === null || Date.parse(row.expires_at) <= this.now() || !fixedEqual(sha256(sessionToken), row.token_hash)) return false;
    return csrfToken === undefined || fixedEqual(sha256(csrfToken), row.csrf_hash);
  }

  deleteSession(sessionToken: string): void { this.db.query("DELETE FROM web_sessions WHERE token_hash=?").run(sha256(sessionToken)); }

  createInvite(machineId: string | null = null, ttlMs = 10 * 60 * 1000, options: { readonly allowExisting?: boolean } = {}): { token: string; expiresAt: string } {
    const invite = token(24); const expiresAt = new Date(this.now() + ttlMs).toISOString();
    this.db.query("INSERT INTO invite_tokens(token_hash,machine_id,expires_at,allow_existing) VALUES(?,?,?,?)").run(sha256(invite), machineId, expiresAt, Number(options.allowExisting !== false));
    return { token: invite, expiresAt };
  }

  consumeInvite(invite: string, machineId: string, label = machineId): { machineId: string; bearerToken: string } | null {
    const now = new Date(this.now()).toISOString(); const bearerToken = token();
    return this.db.transaction(() => {
      const row = this.db.query("UPDATE invite_tokens SET used_at=? WHERE token_hash=? AND used_at IS NULL AND revoked_at IS NULL AND expires_at>? AND (machine_id IS NULL OR machine_id=?) RETURNING allow_existing").get(now, sha256(invite), now, machineId) as { allow_existing: number } | null;
      if (row === null) return null;
      if (row.allow_existing === 0 && this.db.query("SELECT 1 FROM peers WHERE machine_id=? AND revoked_at IS NULL").get(machineId)) return null;
      this.db.query("INSERT INTO peers(machine_id,label,token_hash,created_at) VALUES(?,?,?,?) ON CONFLICT(machine_id) DO UPDATE SET label=excluded.label,token_hash=excluded.token_hash,created_at=excluded.created_at,revoked_at=NULL,online=0").run(machineId, label.slice(0, 128), sha256(bearerToken), now);
      return { machineId, bearerToken };
    })();
  }

  peerForToken(machineId: string, bearer: string): boolean {
    const row = this.db.query("SELECT token_hash,revoked_at FROM peers WHERE machine_id=?").get(machineId) as { token_hash: string; revoked_at: string | null } | null;
    return row !== null && row.revoked_at === null && fixedEqual(sha256(bearer), row.token_hash);
  }

  peer(machineId: string): HubPeer | null { return this.db.query("SELECT machine_id,label,created_at,revoked_at,last_seen_at,applied_revision,drift_summary_json,online FROM peers WHERE machine_id=?").get(machineId) as HubPeer | null; }
  listPeers(): readonly HubPeer[] { return this.db.query("SELECT machine_id,label,created_at,revoked_at,last_seen_at,applied_revision,drift_summary_json,online FROM peers ORDER BY machine_id").all() as HubPeer[]; }
  renamePeer(machineId: string, label: string, expectedLabel: string): boolean {
    return this.db.query("UPDATE peers SET label=? WHERE machine_id=? AND revoked_at IS NULL AND label=? RETURNING machine_id").get(label, machineId, expectedLabel) !== null;
  }
  setPeerState(machineId: string, state: { online?: boolean; appliedRevision?: string; driftSummary?: unknown }): void {
    this.db.query("UPDATE peers SET online=COALESCE(?,online),last_seen_at=COALESCE(?,last_seen_at),applied_revision=COALESCE(?,applied_revision),drift_summary_json=COALESCE(?,drift_summary_json) WHERE machine_id=?").run(
      state.online === undefined ? null : Number(state.online), state.online ? new Date().toISOString() : null,
      state.appliedRevision ?? null, state.driftSummary === undefined ? null : JSON.stringify(state.driftSummary), machineId,
    );
  }
  revokePeer(machineId: string): void { this.db.query("UPDATE peers SET revoked_at=?,online=0 WHERE machine_id=?").run(new Date(this.now()).toISOString(), machineId); }

  acquireOAuthLease(mcpId: string, machineId: string, ttlMs = 60_000): { leaseToken: string; expiresAt: string } | null {
    const leaseToken = token(24); const expiresAt = new Date(this.now() + ttlMs).toISOString(); const now = new Date(this.now()).toISOString();
    const row = this.db.query("INSERT INTO oauth_leases(mcp_id,lease_token,holder_machine_id,expires_at) VALUES(?,?,?,?) ON CONFLICT(mcp_id) DO UPDATE SET lease_token=excluded.lease_token,holder_machine_id=excluded.holder_machine_id,expires_at=excluded.expires_at WHERE oauth_leases.expires_at<=? RETURNING lease_token,expires_at").get(mcpId, leaseToken, machineId, expiresAt, now) as { lease_token: string; expires_at: string } | null;
    return row === null ? null : { leaseToken: row.lease_token, expiresAt: row.expires_at };
  }
  releaseOAuthLease(mcpId: string, holderMachineId: string, leaseToken: string): boolean {
    const result = this.db.query("DELETE FROM oauth_leases WHERE mcp_id=? AND holder_machine_id=? AND lease_token=? RETURNING mcp_id").get(mcpId, holderMachineId, leaseToken);
    return result !== null;
  }
  renewOAuthLease(mcpId: string, holderMachineId: string, leaseToken: string, ttlMs = 60_000): boolean {
    const now = this.now();
    const result = this.db.query("UPDATE oauth_leases SET expires_at=? WHERE mcp_id=? AND holder_machine_id=? AND lease_token=? AND expires_at>? RETURNING mcp_id").get(new Date(now + ttlMs).toISOString(), mcpId, holderMachineId, leaseToken, new Date(now).toISOString());
    return result !== null;
  }
  isOAuthLeaseActive(mcpId: string, holderMachineId: string, leaseToken: string): boolean {
    return this.db.query("SELECT 1 AS value FROM oauth_leases WHERE mcp_id=? AND holder_machine_id=? AND lease_token=? AND expires_at>?").get(mcpId, holderMachineId, leaseToken, new Date(this.now()).toISOString()) !== null;
  }
  recordRevision(revision: string, actor: string, summary: string): void { this.db.query("INSERT INTO revisions(revision,actor,summary,created_at) VALUES(?,?,?,?)").run(revision, actor, summary, new Date().toISOString()); }
}
