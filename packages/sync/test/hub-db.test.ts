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
    const db = new HubDatabase(path.join(root, "hub.sqlite"));
    try {
      const session = db.createSession(-1);
      expect(db.verifySession(session.token)).toBe(false);
      expect(db.verifyOwnerPassphrase("unused")).toBe(false);
      const lease = db.acquireOAuthLease("github", "machine-a", 1);
      expect(lease).not.toBeNull();
      expect(db.acquireOAuthLease("github", "machine-b", 60_000)).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(db.acquireOAuthLease("github", "machine-b", 60_000)).not.toBeNull();
    } finally { db.close(); await rm(root, { recursive: true, force: true }); }
  });
});
