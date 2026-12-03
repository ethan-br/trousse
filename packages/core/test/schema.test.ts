import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { ValidationError } from "../src/errors";
import {
  AdapterId,
  AuthMode,
  ENV_NAME_PATTERN,
  EnvName,
  ID_PATTERN,
  ItemId,
  MachineId,
  MachineLocalConfig,
  McpConfig,
  RemoteTransport,
  SafeUrl,
  ScopeManifest,
  StoreMeta,
  SyncModeConfig,
  TargetId,
  decodeBackupJournal,
  decodeMachineLocalConfig,
  decodeOwnershipState,
  decodeScopeManifest,
  decodeStoreMeta,
  isSafeUrl,
} from "../src/schema";

const decodeId = Schema.decodeUnknownSync(ItemId);
const decodeEnv = Schema.decodeUnknownSync(EnvName);

describe("identifiers", () => {
  test("accepts lowercase identifiers", () => {
    for (const id of ["a", "skill-1", "my_mcp", "a".repeat(64)]) {
      expect(decodeId(id)).toBe(id);
    }
  });

  test("rejects malformed identifiers", () => {
    for (const id of ["", "Upper", "-leading", "_leading", "has space", "a".repeat(65), "dot.name"]) {
      expect(() => decodeId(id)).toThrow();
    }
  });

  test("item, machine and target ids share one pattern", () => {
    const decodeMachine = Schema.decodeUnknownSync(MachineId);
    const decodeTarget = Schema.decodeUnknownSync(TargetId);

    expect(decodeMachine("workstation-01")).toBe("workstation-01");
    expect(decodeTarget("codex-main")).toBe("codex-main");
    expect(ID_PATTERN.test("shared")).toBe(true);
    expect(ID_PATTERN.test("Shared")).toBe(false);
  });

  test("environment names are portable", () => {
    for (const name of ["FOO", "_private", "A1", "MCP_TOKEN"]) {
      expect(decodeEnv(name)).toBe(name);
    }
    for (const name of ["", "1FOO", "A-B", "A B", "Ünicode"]) {
      expect(() => decodeEnv(name)).toThrow();
    }
    expect(ENV_NAME_PATTERN.test("TROUSSE_TEST")).toBe(true);
  });
});

describe("enums", () => {
  test("accepts every adapter", () => {
    const decodeAdapter = Schema.decodeUnknownSync(AdapterId);
    const adapters = ["claude-code", "codex", "cursor", "opencode", "antigravity"] as const;
    for (const adapter of adapters) {
      expect(decodeAdapter(adapter)).toBe(adapter);
    }
  });

  test("rejects unknown adapters, auth modes and transports", () => {
    expect(() => Schema.decodeUnknownSync(AdapterId)("claude")).toThrow();
    expect(() => Schema.decodeUnknownSync(AuthMode)("password")).toThrow();
    expect(() => Schema.decodeUnknownSync(RemoteTransport)("stdio")).toThrow();
  });
});

describe("URL validation", () => {
  test("accepts https URLs with ports and query parameters", () => {
    for (const url of [
      "https://mcp.example.com",
      "https://mcp.example.com/v1/mcp",
      "https://mcp.example.com:8443/sse?token=abc&region=eu",
      "https://localhost:3443/mcp",
      "https://[2001:db8::1]/mcp",
    ]) {
      expect(isSafeUrl(url)).toBe(true);
      expect(Schema.decodeUnknownSync(SafeUrl)(url)).toBe(url);
    }
  });

  test("accepts loopback http for desktop and Docker servers", () => {
    for (const url of [
      "http://127.0.0.1:3845/mcp",
      "http://localhost:3000/sse?x=1",
      "http://[::1]:8080/mcp",
      "http://LOCALHOST:9000",
    ]) {
      expect(isSafeUrl(url)).toBe(true);
    }
  });

  test("rejects non-loopback http", () => {
    for (const url of ["http://example.com", "http://192.168.1.10:8080/mcp", "http://[2001:db8::1]/mcp"]) {
      expect(isSafeUrl(url)).toBe(false);
      expect(() => Schema.decodeUnknownSync(SafeUrl)(url)).toThrow();
    }
  });

  test("rejects embedded credentials, fragments, whitespace and other schemes", () => {
    for (const url of [
      "https://user:pass@example.com/mcp",
      "https://user@example.com/mcp",
      "https://example.com/mcp#fragment",
      "https://exa mple.com/mcp",
      "https://example.com/mcp\n",
      "ftp://example.com/mcp",
      "file:///etc/passwd",
      "https://",
      "",
    ]) {
      expect(isSafeUrl(url)).toBe(false);
    }
  });

  test("rejects empty userinfo, empty fragments, raw backslashes and slashless forms before normalization", () => {
    const invalid = [
      "https://@example.com",
      "https://:@example.com",
      "https://example.com/mcp#",
      "https:example.com",
      "https:/example.com",
      "https:example.com/mcp",
      "https://\\example.com/mcp",
      "https://example.com\\mcp",
      "http://@localhost",
      "https://example.com/mcp?x=1#",
    ];
    for (const url of invalid) {
      expect(isSafeUrl(url)).toBe(false);
      expect(() => Schema.decodeUnknownSync(SafeUrl)(url)).toThrow();
    }
  });

  test("rejects control characters independently of whitespace", () => {
    const controls = [0x00, 0x01, 0x07, 0x0b, 0x1f, 0x7f];
    for (const code of controls) {
      expect(isSafeUrl(`https://example.com/mcp${String.fromCharCode(code)}`)).toBe(false);
    }
    expect(isSafeUrl("https://example.com/mcp\t?x=1")).toBe(false);
  });

  test("preserves valid query parameters", () => {
    const url = "https://mcp.example.com:8443/sse?token=abc%20123&region=eu&flag";
    expect(isSafeUrl(url)).toBe(true);
    expect(Schema.decodeUnknownSync(SafeUrl)(url)).toBe(url);
  });
});

describe("MCP config", () => {
  const decodeMcp = Schema.decodeUnknownSync(McpConfig);

  test("decodes a remote MCP with per-adapter overrides", () => {
    const config = decodeMcp({
      enabled: true,
      targets: ["codex", "cursor"],
      url: "https://mcp.example.com/v1?region=eu",
      transport: "streamable-http",
      headers: { "X-Api-Version": "2026-01-01" },
      header_refs: { Authorization: "MCP_TOKEN" },
      bearer_env: "MCP_TOKEN",
      auth: "auto",
      oauth: { mode: "proxy", scopes: ["read"], client_secret_env: "MCP_SECRET" },
      overrides: {
        codex: { transport: "sse", url: "https://mcp.example.com/sse" },
        cursor: { enabled: false },
      },
    });

    expect(config.url).toBe("https://mcp.example.com/v1?region=eu");
    expect(config.overrides?.codex?.transport).toBe("sse");
    expect(config.overrides?.cursor?.enabled).toBe(false);
    expect(config.overrides?.["claude-code"]).toBeUndefined();
  });

  test("decodes a stdio MCP with environment references", () => {
    const config = decodeMcp({
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem"],
      cwd: "/tmp/workspace",
      env: { NODE_ENV: "production" },
      env_refs: ["GITHUB_TOKEN", "HOME"],
    });

    expect(config.transport).toBeUndefined();
    expect(config.env_refs).toEqual(["GITHUB_TOKEN", "HOME"]);
  });

  test("overrides accept partial adapter maps", () => {
    const overrides: McpConfig["overrides"] = { codex: { enabled: true } };
    expect(decodeMcp({ overrides }).overrides?.codex?.enabled).toBe(true);
  });

  test("rejects invalid urls and environment reference names", () => {
    expect(() => decodeMcp({ url: "http://example.com/mcp" })).toThrow();
    expect(() => decodeMcp({ command: "x", env_refs: ["9INVALID"] })).toThrow();
    expect(() => decodeMcp({ command: "x", header_refs: { Authorization: "BAD-NAME" } })).toThrow();
    expect(() => decodeMcp({ transport: "websocket" })).toThrow();
  });
});

describe("store and machine config", () => {
  test("decodes a scope manifest", () => {
    const manifest = Schema.decodeUnknownSync(ScopeManifest)({
      skills: { writing: { enabled: true, targets: ["claude-code"], path: "skills/writing" } },
      mcps: { github: { command: "github-mcp", args: ["--stdio"] } },
    });

    expect(manifest.skills?.writing?.enabled).toBe(true);
    expect(manifest.mcps?.github?.command).toBe("github-mcp");
  });

  test("store metadata is versioned", () => {
    const meta = Schema.decodeUnknownSync(StoreMeta)({
      version: 1,
      storeId: "store-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(meta.version).toBe(1);
    expect(() => Schema.decodeUnknownSync(StoreMeta)({ version: 2, storeId: "s", createdAt: "x" })).toThrow();
  });

  test("sync modes are discriminated", () => {
    const decodeSync = Schema.decodeUnknownSync(SyncModeConfig);
    expect(decodeSync({ mode: "folder", storePath: "/Users/me/trousse" }).mode).toBe("folder");
    expect(
      decodeSync({ mode: "hub", hubUrl: "https://hub.example.com", machineToken: "token", cachePath: "/tmp/cache" })
        .mode,
    ).toBe("hub");
    expect(() => decodeSync({ mode: "rsync", path: "/x" })).toThrow();
  });

  test("machine config decodes targets and validates the proxy port", () => {
    const config = Schema.decodeUnknownSync(MachineLocalConfig)({
      machine: "workstation-01",
      sync: { mode: "folder", storePath: "/Users/me/trousse" },
      targets: {
        "claude-code": { adapter: "claude-code", config: "~/.claude.json", skills: "~/.claude/skills" },
      },
      proxyPort: 7331,
    });

    expect(config.targets["claude-code"]?.adapter).toBe("claude-code");
    expect(config.proxyPort).toBe(7331);
    expect(() =>
      Schema.decodeUnknownSync(MachineLocalConfig)({
        machine: "workstation-01",
        sync: { mode: "folder", storePath: "/x" },
        targets: {},
        proxyPort: 70000,
      }),
    ).toThrow();
  });
});

describe("strict persisted decoding", () => {
  test("rejects unknown root, nested and override keys", () => {
    expect(() => decodeScopeManifest({ skills: {}, mcps: {}, extra: true })).toThrow(ValidationError);
    expect(() =>
      decodeScopeManifest({ mcps: { tool: { command: "x", unexpected: true } } }),
    ).toThrow(ValidationError);
    expect(() =>
      decodeScopeManifest({ skills: { writing: { enabled: true, unexpected: true } } }),
    ).toThrow(ValidationError);
    expect(() =>
      decodeScopeManifest({ mcps: { tool: { command: "x", overrides: { cdoex: { enabled: false } } } } }),
    ).toThrow(ValidationError);
  });

  test("rejects per-adapter targets instead of silently ignoring them", () => {
    expect(() =>
      decodeScopeManifest({
        mcps: { tool: { command: "x", overrides: { codex: { targets: ["codex"] } } } },
      }),
    ).toThrow(ValidationError);
  });

  test("rejects unknown machine, store, ownership and backup keys", () => {
    expect(() =>
      decodeMachineLocalConfig({
        machine: "m1",
        sync: { mode: "folder", storePath: "/x" },
        targets: {},
        extra: true,
      }),
    ).toThrow(ValidationError);
    expect(() =>
      decodeMachineLocalConfig({
        machine: "m1",
        sync: { mode: "folder", storePath: "/x", unexpected: true },
        targets: {},
      }),
    ).toThrow(ValidationError);
    expect(() => decodeStoreMeta({ version: 1, storeId: "s", createdAt: "now", extra: true })).toThrow(
      ValidationError,
    );
    expect(() => decodeOwnershipState({ version: 1, entries: [], extra: true })).toThrow(ValidationError);
    expect(() =>
      decodeOwnershipState({
        version: 1,
        entries: [
          {
            id: "x",
            kind: "skill",
            adapter: "codex",
            path: "/x",
            installedAt: "now",
            extra: true,
          },
        ],
      }),
    ).toThrow(ValidationError);
    expect(() => decodeBackupJournal({ version: 1, entries: [], extra: true })).toThrow(ValidationError);
  });

  test("still accepts valid persisted values", () => {
    expect(decodeScopeManifest({ skills: {}, mcps: {} })).toEqual({ skills: {}, mcps: {} });
    expect(decodeScopeManifest({ displayName: "Studio laptop" }).displayName).toBe("Studio laptop");
    expect(() => decodeScopeManifest({ displayName: "" })).toThrow(ValidationError);
    expect(() => decodeScopeManifest({ displayName: "bad\nname" })).toThrow(ValidationError);
    expect(
      decodeStoreMeta({ version: 1, storeId: "s", createdAt: "now" }).storeId,
    ).toBe("s");
    expect(
      decodeBackupJournal({
        version: 1,
        entries: [{ originalPath: "/a", backupPath: "/b", createdAt: "now" }],
      }).entries,
    ).toHaveLength(1);
  });
});
