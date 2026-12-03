import { afterEach, describe, expect, test } from "bun:test";
import { api, ApiError, setCsrfToken } from "../src/api";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; setCsrfToken(undefined); });

describe("web API client", () => {
  test("sends same-origin credentials, CSRF token, and optimistic revision for manifest edits", async () => {
    let captured: { input: string; init?: RequestInit } | undefined;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      captured = { input: String(input), init };
      return Response.json({ revision: "r2" });
    }) as unknown as typeof fetch;
    setCsrfToken("csrf-token");
    const manifest = { skills: { review: { enabled: true } } };
    const response = await api.saveScope("shared", manifest, "r1");
    expect(response.revision).toBe("r2");
    expect(captured?.input).toBe("/api/scopes/shared");
    expect(captured?.init?.credentials).toBe("same-origin");
    const headers = new Headers(captured?.init?.headers);
    expect(headers.get("x-csrf-token")).toBe("csrf-token");
    expect(headers.get("content-type")).toContain("application/json");
    expect(JSON.parse(String(captured?.init?.body))).toEqual({ manifest, expectedRevision: "r1" });
  });

  test("maps structured API errors to ApiError", async () => {
    globalThis.fetch = (async () => Response.json({ error: "stale revision", code: "revision_conflict" }, { status: 409 })) as unknown as typeof fetch;
    await expect(api.inventory()).rejects.toBeInstanceOf(ApiError);
    try { await api.inventory(); } catch (error) {
      expect(error).toMatchObject({ status: 409, message: "stale revision", code: "revision_conflict" });
    }
  });

  test("refreshes CSRF state from auth and applies it to later mutations", async () => {
    let calls = 0;
    globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) return Response.json({ authenticated: true, csrfToken: "fresh" });
      expect(new Headers(init?.headers).get("x-csrf-token")).toBe("fresh");
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    await api.auth.me();
    await api.auth.logout();
    expect(calls).toBe(2);
  });

  test("adds and renames folder scopes with revisions and creates guarded Hub invites", async () => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: String(init?.method), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return Response.json({ revision: "r2", token: "invite", expiresAt: "later", machineId: "laptop", displayName: "Studio laptop" });
    }) as unknown as typeof fetch;
    await api.machines.addScope("scope-laptop", "Studio laptop", "r1");
    await api.machines.renameScope("scope-laptop", "Studio Mac", "r2");
    await api.hub.invite("remote-laptop");
    await api.hub.renamePeer("remote-laptop", "Studio laptop", "default");
    expect(calls).toEqual([
      { url: "/api/machines", method: "POST", body: { id: "scope-laptop", displayName: "Studio laptop", expectedRevision: "r1" } },
      { url: "/api/machines/scope-laptop/name", method: "PUT", body: { displayName: "Studio Mac", expectedRevision: "r2" } },
      { url: "/api/hub/invites", method: "POST", body: { machineId: "remote-laptop", preventExisting: true } },
      { url: "/api/hub/peers/remote-laptop/name", method: "PUT", body: { displayName: "Studio laptop", expectedName: "default" } },
    ]);
  });
});
