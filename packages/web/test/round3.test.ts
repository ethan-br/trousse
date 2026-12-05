import { afterEach, describe, expect, test } from "bun:test";
import { api, setCsrfToken } from "../src/api";
import { initialSkillEnabled } from "../src/lib/editor-state";
import { generateServiceWorker } from "../src/lib/service-worker";
import { canApplyWriteSnapshot } from "../src/lib/scope-snapshot";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; setCsrfToken(undefined); });

describe("round three review contracts", () => {
  test("skill false overrides inherited true", () => {
    expect(initialSkillEnabled(false, true)).toBe(false);
    expect(initialSkillEnabled(true, false)).toBe(true);
  });

  test("a newer inventory generation rejects a delayed write snapshot", () => {
    expect(canApplyWriteSnapshot(4, 4)).toBe(true);
    expect(canApplyWriteSnapshot(4, 5)).toBe(false);
  });

  test("service worker generator precaches emitted assets and bypasses API URLs", () => {
    const sw = generateServiceWorker(["app-abc.js", "app-def.css"], "trousse-web-test");
    expect(sw).toContain("./assets/app-abc.js");
    expect(sw).toContain("./assets/app-def.css");
    expect(sw).toContain('url.pathname.startsWith("/api/")');
    expect(sw).toContain("url.pathname.includes(\"/api/\")");
  });

  test("bundle export uses shared 401 session expiry handling", async () => {
    let expired = false;
    const listener = () => { expired = true; };
    globalThis.addEventListener("trousse:auth-expired", listener);
    setCsrfToken("csrf-token");
    globalThis.fetch = (async () => new Response(JSON.stringify({ message: "expired" }), { status: 401 })) as unknown as typeof fetch;
    try { await expect(api.exportBundle()).rejects.toMatchObject({ status: 401 }); }
    finally { globalThis.removeEventListener("trousse:auth-expired", listener); }
    expect(expired).toBe(true);
  });
});
