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
});
