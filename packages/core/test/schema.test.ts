import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { ValidationError } from "../src/errors";
import {
  AdapterId,
  ID_PATTERN,
  ItemId,
  MachineId,
  MachineLocalConfig,
  ScopeManifest,
  StoreMeta,
  SyncModeConfig,
  TargetId,
  decodeBackupJournal,
  decodeMachineLocalConfig,
  decodeOwnershipState,
  decodeScopeManifest,
  decodeStoreMeta,
} from "../src/schema";

const decodeId = Schema.decodeUnknownSync(ItemId);

describe("identifiers", () => {
  test("accepts lowercase identifiers", () => {
    for (const id of ["a", "skill-1", "my_skill", "a".repeat(64)]) {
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
});

describe("enums", () => {
  test("accepts every adapter", () => {
    const decodeAdapter = Schema.decodeUnknownSync(AdapterId);
    const adapters = ["claude-code", "codex", "cursor", "grok", "opencode", "antigravity"] as const;
    for (const adapter of adapters) {
      expect(decodeAdapter(adapter)).toBe(adapter);
    }
  });

  test("rejects unknown adapters", () => {
    expect(() => Schema.decodeUnknownSync(AdapterId)("claude")).toThrow();
  });
});

describe("store and machine config", () => {
  test("decodes a skills-only scope manifest", () => {
    const manifest = Schema.decodeUnknownSync(ScopeManifest)({
      skills: { writing: { enabled: true, targets: ["claude-code"], path: "skills/writing" } },
    });

    expect(manifest.skills?.writing?.enabled).toBe(true);
    expect(manifest.skills?.writing?.targets).toEqual(["claude-code"]);
    expect(manifest.skills?.writing?.path).toBe("skills/writing");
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

  test("machine config decodes targets without a proxy port", () => {
    const config = Schema.decodeUnknownSync(MachineLocalConfig)({
      machine: "workstation-01",
      sync: { mode: "folder", storePath: "/Users/me/trousse" },
      targets: {
        "claude-code": { adapter: "claude-code", config: "~/.claude.json", skills: "~/.claude/skills" },
      },
    });

    expect(config.targets["claude-code"]?.adapter).toBe("claude-code");
    expect(config).not.toHaveProperty("proxyPort");
    expect(
      decodeMachineLocalConfig({
        machine: "workstation-01",
        sync: { mode: "folder", storePath: "/x" },
        targets: {},
        proxyPort: 7331,
      }),
    ).not.toHaveProperty("proxyPort");
  });
});

describe("strict persisted decoding", () => {
  test("rejects unknown root and nested keys", () => {
    expect(() => decodeScopeManifest({ skills: {}, extra: true })).toThrow(ValidationError);
    expect(decodeScopeManifest({ skills: {}, mcps: { legacy: { command: "x" } } })).toEqual({ skills: {} });
    expect(() =>
      decodeScopeManifest({ skills: { writing: { enabled: true, unexpected: true } } }),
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

  test("ownership entries only accept the skill kind", () => {
    const entry = { id: "x", adapter: "codex", path: "/x", installedAt: "now" } as const;
    expect(decodeOwnershipState({ version: 1, entries: [{ ...entry, kind: "skill" }] }).entries).toHaveLength(1);
    expect(decodeOwnershipState({ version: 1, entries: [{ ...entry, kind: "mcp" }, { ...entry, kind: "mcp-config" }] }).entries).toHaveLength(0);
    expect(() => decodeOwnershipState({ version: 1, entries: [{ ...entry, kind: "banana" }] })).toThrow(
      ValidationError,
    );
  });

  test("still accepts valid persisted values", () => {
    expect(decodeScopeManifest({ skills: {} })).toEqual({ skills: {} });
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
