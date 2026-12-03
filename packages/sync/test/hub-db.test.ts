import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { HubDatabase } from "../src/hub/db";

describe("HubDatabase", () => {
  test("consumes invites once and revokes machine tokens", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-db-"));
    const db = new HubDatabase(path.join(root, "hub.sqlite"));
    try {
      const invite = db.createInvite();
      const joined = db.consumeInvite(invite.token, "machine-a");
      expect(joined).not.toBeNull();
      expect(db.consumeInvite(invite.token, "machine-b")).toBeNull();
      expect(db.peerForToken("machine-a", joined!.bearerToken)).toBe(true);
      db.revokePeer("machine-a");
      expect(db.peerForToken("machine-a", joined!.bearerToken)).toBe(false);
    } finally { db.close(); await rm(root, { recursive: true, force: true }); }
  });

  test("expires web sessions and grants one refresh lease until it becomes stale", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-db-"));
    let now = 1_800_000_000_000;
    const db = new HubDatabase(path.join(root, "hub.sqlite"), { now: () => now });
    try {
      const session = db.createSession(-1);
      expect(db.verifySession(session.token)).toBe(false);
      expect(db.verifyOwnerPassphrase("unused")).toBe(false);
      const lease = db.acquireOAuthLease("github", "machine-a", 1);
      expect(lease).not.toBeNull();
      expect(db.acquireOAuthLease("github", "machine-b", 60_000)).toBeNull();
      expect(db.isOAuthLeaseActive("github", "machine-a", lease!.leaseToken)).toBe(true);
      expect(db.releaseOAuthLease("github", "machine-b", lease!.leaseToken)).toBe(false);
      now += 2;
      const replacement = db.acquireOAuthLease("github", "machine-b", 60_000);
      expect(replacement).not.toBeNull();
      expect(db.releaseOAuthLease("github", "machine-a", lease!.leaseToken)).toBe(false);
      expect(db.releaseOAuthLease("github", "machine-b", lease!.leaseToken)).toBe(false);
      expect(db.isOAuthLeaseActive("github", "machine-b", replacement!.leaseToken)).toBe(true);
      expect(db.releaseOAuthLease("github", "machine-b", replacement!.leaseToken)).toBe(true);
    } finally { db.close(); await rm(root, { recursive: true, force: true }); }
  });

  test("consumes an invite and registers its peer label atomically", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-db-"));
    const db = new HubDatabase(path.join(root, "hub.sqlite"));
    try {
      const invite = db.createInvite("machine-a");
      const joined = db.consumeInvite(invite.token, "machine-a", "laptop");
      expect(joined).not.toBeNull();
      expect(db.peer("machine-a")?.label).toBe("laptop");
      expect(db.consumeInvite(invite.token, "machine-a")).toBeNull();
    } finally { db.close(); await rm(root, { recursive: true, force: true }); }
  });

  test("strict add-machine invites cannot replace a competing peer while legacy invites still re-pair", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-db-add-machine-"));
    const db = new HubDatabase(path.join(root, "hub.sqlite"));
    try {
      const first = db.consumeInvite(db.createInvite("machine-a").token, "machine-a", "First laptop")!;
      const addInvite = db.createInvite("machine-a", undefined, { allowExisting: false });
      expect(db.consumeInvite(addInvite.token, "machine-a", "Competing laptop")).toBeNull();
      expect(db.peerForToken("machine-a", first.bearerToken)).toBe(true);
      expect(db.peer("machine-a")?.label).toBe("First laptop");

      const legacyRejoin = db.createInvite("machine-a");
      const second = db.consumeInvite(legacyRejoin.token, "machine-a", "Re-paired laptop")!;
      expect(db.peerForToken("machine-a", first.bearerToken)).toBe(false);
      expect(db.peerForToken("machine-a", second.bearerToken)).toBe(true);
      expect(db.peer("machine-a")?.label).toBe("Re-paired laptop");
      expect(db.renamePeer("machine-a", "Travel laptop", "Re-paired laptop")).toBe(true);
      expect(db.peer("machine-a")?.label).toBe("Travel laptop");
      expect(db.peerForToken("machine-a", second.bearerToken)).toBe(true);
      expect(db.renamePeer("machine-a", "Stale name", "Re-paired laptop")).toBe(false);
    } finally { db.close(); await rm(root, { recursive: true, force: true }); }
  });

  test("migrates existing invite tables without changing their re-pair behavior", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trousse-hub-db-migration-")); const file = path.join(root, "hub.sqlite");
    const legacy = new Database(file);
    legacy.exec("CREATE TABLE invite_tokens (token_hash TEXT PRIMARY KEY, machine_id TEXT, expires_at TEXT NOT NULL, used_at TEXT, revoked_at TEXT)"); legacy.close();
    const db = new HubDatabase(file);
    try {
      const invitation = db.createInvite("machine-a");
      const paired = db.consumeInvite(invitation.token, "machine-a");
      expect(paired).not.toBeNull();
      const columns = db.db.query("PRAGMA table_info(invite_tokens)").all() as { name: string }[];
      expect(columns.some(column => column.name === "allow_existing")).toBe(true);
    } finally { db.close(); await rm(root, { recursive: true, force: true }); }
  });
});
