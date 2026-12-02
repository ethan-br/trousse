import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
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
});
