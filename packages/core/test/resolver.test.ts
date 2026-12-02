import { describe, expect, test } from "bun:test";
import path from "node:path";
import { StorageError, ValidationError } from "../src/errors";
import {
  isEnabledForAdapter,
  mergeManifests,
  parseFrontmatter,
  resolveForAdapter,
  resolveScope,
} from "../src/resolver";
import type { McpConfig } from "../src/schema";
import { createStore, skillMarkdown, withTempDir, writeTextFile } from "./helpers";

const writingSkill = skillMarkdown("writing", "Write clear prose.");

describe("two-layer resolution", () => {
  test("inherits shared fields and attributes every field to its layer", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          skills: { writing: { enabled: true } },
          mcps: { github: { command: "shared-github", args: ["--stdio"] } },
        },
        machine: {
          mcps: { github: { targets: ["codex"], args: ["--machine"] } },
        },
        sharedSkills: { writing: writingSkill },
      });

      const resolved = await resolveScope(directory, "m1");
      const skill = resolved.skills["writing"]!;
      const github = resolved.mcps["github"]!;

      expect(skill.enabled).toBe(true);
      expect(skill.sources["enabled"]).toBe("shared");

      expect(github.config.command).toBe("shared-github");
      expect(github.config.args).toEqual(["--machine"]);
      expect(github.config.targets).toEqual(["codex"]);
      expect(github.sources["command"]).toBe("shared");
      expect(github.sources["args"]).toBe("machine:m1");
      expect(github.sources["targets"]).toBe("machine:m1");

      expect(github.specs.codex?.command).toBe("shared-github");
      expect(github.specs.codex?.args).toEqual(["--machine"]);
      expect(github.specs.codex?.transport).toBe("stdio");
      expect(github.specs["cursor"]).toBeUndefined();
    });
  });

  test("machine layer replaces arrays instead of concatenating", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { mcps: { tool: { command: "tool", args: ["--shared"], env_refs: ["SHARED_TOKEN"] } } },
        machine: { mcps: { tool: { args: ["--machine"], env_refs: [] } } },
      });

      const resolved = await resolveScope(directory, "m1");
      expect(resolved.mcps["tool"]!.config.args).toEqual(["--machine"]);
      expect(resolved.mcps["tool"]!.config.env_refs).toEqual([]);
    });
  });

  test("disabling an item removes it from validation and adapter specs", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { mcps: { github: { command: "github-mcp", enabled: true } } },
        machine: { mcps: { github: { enabled: false } } },
      });

      const resolved = await resolveScope(directory, "m1");
      const github = resolved.mcps["github"]!;
      expect(github.enabled).toBe(false);
      expect(github.sources["enabled"]).toBe("machine:m1");
      expect(github.specs).toEqual({});
    });
  });

  test("disabled items need neither skill directories nor commands", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          skills: { ghost: { enabled: false } },
          mcps: { ghost: { enabled: false } },
        },
      });

      const resolved = await resolveScope(directory, "m1");
      expect(resolved.skills["ghost"]!.enabled).toBe(false);
      expect(resolved.mcps["ghost"]!.enabled).toBe(false);
      expect(resolved.mcps["ghost"]!.specs).toEqual({});
    });
  });

  test("a machine can re-enable a disabled shared skill from its own tree", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { ghost: { enabled: false } } },
        machine: { skills: { ghost: { enabled: true } } },
        machineSkills: { ghost: skillMarkdown("ghost", "Machine-local skill.") },
      });

      const resolved = await resolveScope(directory, "m1");
      const ghost = resolved.skills["ghost"]!;
      expect(ghost.enabled).toBe(true);
      expect(ghost.sources["enabled"]).toBe("machine:m1");
      expect(ghost.directory).toBe(path.join(directory, "machines", "m1", "skills", "ghost"));
      expect(ghost.skillFile).toBe(path.join(ghost.directory, "SKILL.md"));
    });
  });

  test("a shared skill directory is the fallback when the machine has none", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { writing: { enabled: true } } },
        sharedSkills: { writing: writingSkill },
      });

      const resolved = await resolveScope(directory, "m1");
      expect(resolved.skills["writing"]!.directory).toBe(path.join(directory, "shared", "skills", "writing"));
    });
  });

  test("mergeManifests exposes pure per-field attribution", () => {
    const merged = mergeManifests(
      {
        skills: { writing: { enabled: true, targets: ["claude-code"] } },
        mcps: { github: { command: "shared", args: ["--a"] } },
      },
      {
        skills: { writing: { targets: ["codex"] } },
        mcps: { github: { command: "machine" } },
      },
      "workstation",
    );

    expect(merged.skills["writing"]!.config).toEqual({ enabled: true, targets: ["codex"] });
    expect(merged.skills["writing"]!.sources).toEqual({
      enabled: "shared",
      targets: "machine:workstation",
    });
    expect(merged.mcps["github"]!.config).toEqual({ command: "machine", args: ["--a"] });
    expect(merged.mcps["github"]!.sources).toEqual({
      command: "machine:workstation",
      args: "shared",
    });
  });
});

describe("per-adapter MCP specs", () => {
  test("overrides merge per adapter and retain field attribution", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          mcps: {
            figma: {
              url: "https://mcp.example.com/figma?region=eu",
              auth: "auto",
              overrides: {
                codex: { transport: "sse", bearer_env: "FIGMA_TOKEN" },
              },
            },
          },
        },
        machine: {
          mcps: {
            figma: {
              overrides: {
                codex: { transport: "streamable-http" },
                cursor: { bearer_env: "CURSOR_FIGMA_TOKEN" },
              },
            },
          },
        },
      });

      const resolved = await resolveScope(directory, "m1");
      const figma = resolved.mcps["figma"]!;

      expect(figma.sources["url"]).toBe("shared");
      expect(figma.sources["overrides.codex.transport"]).toBe("machine:m1");
      expect(figma.sources["overrides.codex.bearer_env"]).toBe("shared");
      expect(figma.sources["overrides.cursor.bearer_env"]).toBe("machine:m1");
      expect(figma.sources["overrides.codex"]).toBe("machine:m1");

      expect(figma.specs.codex?.transport).toBe("streamable-http");
      expect(figma.specs.codex?.bearer_env).toBe("FIGMA_TOKEN");
      expect(figma.specs.codex?.url).toBe("https://mcp.example.com/figma?region=eu");

      expect(figma.specs.cursor?.transport).toBe("streamable-http");
      expect(figma.specs.cursor?.bearer_env).toBe("CURSOR_FIGMA_TOKEN");
    });
  });

  test("resolveForAdapter applies overrides without leaking them", () => {
    const mcp: McpConfig = {
      command: "base-command",
      args: ["base"],
      overrides: {
        codex: { command: "codex-command", args: ["codex"] },
      },
    };

    const codex = resolveForAdapter(mcp, "codex");
    const cursor = resolveForAdapter(mcp, "cursor");

    expect(codex.command).toBe("codex-command");
    expect(codex.args).toEqual(["codex"]);
    expect(codex.transport).toBe("stdio");
    expect("overrides" in codex).toBe(false);

    expect(cursor.command).toBe("base-command");
    expect(cursor.args).toEqual(["base"]);
  });

  test("transport defaults from url presence and can be overridden", () => {
    expect(resolveForAdapter({ url: "https://example.com/mcp" }, "codex").transport).toBe("streamable-http");
    expect(resolveForAdapter({ command: "x" }, "codex").transport).toBe("stdio");
    expect(
      resolveForAdapter({ url: "https://example.com/mcp", overrides: { codex: { transport: "sse" } } }, "codex")
        .transport,
    ).toBe("sse");
  });

  test("targets gate per-adapter enablement", () => {
    const mcp: McpConfig = { command: "x", targets: ["codex", "cursor"] };
    expect(isEnabledForAdapter(mcp, "codex")).toBe(true);
    expect(isEnabledForAdapter(mcp, "opencode")).toBe(false);
    expect(isEnabledForAdapter({ ...mcp, enabled: false }, "codex")).toBe(false);
    expect(isEnabledForAdapter({ ...mcp, overrides: { codex: { enabled: false } } }, "codex")).toBe(false);
  });

  test("a per-adapter override can disable one adapter", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          mcps: { tool: { command: "tool", overrides: { codex: { enabled: false } } } },
        },
      });

      const resolved = await resolveScope(directory, "m1");
      const tool = resolved.mcps["tool"]!;
      expect(tool.specs["codex"]).toBeUndefined();
      expect(tool.specs["cursor"]?.command).toBe("tool");
    });
  });
});

describe("effective item validation", () => {
  test("rejects an enabled stdio MCP without a command", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, { shared: { mcps: { broken: { enabled: true } } } });
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });
  });

  test("rejects remote transports without a url and conflicting fields", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          mcps: {
            remote: { transport: "streamable-http", enabled: true },
            mixed: { transport: "stdio", url: "https://example.com/mcp", enabled: true },
            "command-and-remote": { transport: "sse", command: "x", enabled: true },
          },
        },
      });
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });
  });

  test("validates the per-adapter override, not just the base spec", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          mcps: {
            remote: {
              url: "https://example.com/mcp",
              overrides: { codex: { transport: "stdio" } },
            },
          },
        },
      });
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });
  });

  test("rejects manifests with unsafe urls while loading", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { mcps: { broken: { url: "http://example.com/mcp" } } },
      });
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });
  });
});

describe("skills", () => {
  test("requires name and description frontmatter", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { broken: { enabled: true } } },
        sharedSkills: { broken: "---\nname: broken\n---\n" },
      });
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });
  });

  test("rejects skills without frontmatter or without SKILL.md", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { plain: { enabled: true } } },
        sharedSkills: { plain: "# no frontmatter\n" },
      });
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });

    await withTempDir(async (directory) => {
      await createStore(directory, { shared: { skills: { missing: { enabled: true } } } });
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });
  });

  test("parses quoted and block scalar frontmatter", async () => {
    const fields = parseFrontmatter(
      '---\nname: "writing"\ndescription: >\n  Write clear\n  and concise prose.\n---\n# writing\n',
    );
    expect(fields).toEqual({ name: "writing", description: "Write clear and concise prose." });
    expect(parseFrontmatter("# heading\n")).toBeNull();
  });

  test("accepts multiline descriptions when resolving", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { writing: { enabled: true } } },
        sharedSkills: {
          writing: "---\nname: writing\ndescription: >\n  Write clear\n  prose.\n---\n",
        },
      });
      const resolved = await resolveScope(directory, "m1");
      expect(resolved.skills["writing"]!.enabled).toBe(true);
    });
  });

  test("rejects skill paths that escape the store", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { escape: { enabled: true, path: "../outside" } } },
      });
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(StorageError);
    });
  });
});

describe("cross-machine editing", () => {
  test("does not require local binaries or environment variables", async () => {
    const envName = "TROUSSE_TEST_ABSENT_TOKEN";
    const previous = process.env[envName];
    delete process.env[envName];

    try {
      await withTempDir(async (directory) => {
        await createStore(directory, {
          shared: {
            mcps: {
              "remote-tool": {
                command: "definitely-not-installed-binary",
                env_refs: [envName],
                auth: "secrets",
              },
            },
          },
        });

        const resolved = await resolveScope(directory, "m1");
        const spec = resolved.mcps["remote-tool"]!.specs["codex"]!;
        expect(spec.command).toBe("definitely-not-installed-binary");
        expect(spec.env_refs).toEqual([envName]);
      });
    } finally {
      if (previous !== undefined) process.env[envName] = previous;
    }
  });

  test("rejects traversal in the machine id before touching the filesystem", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {});
      await expect(resolveScope(directory, "../outside")).rejects.toBeInstanceOf(ValidationError);
    });
  });

  test("treats missing manifests as empty", async () => {
    await withTempDir(async (directory) => {
      await writeTextFile(path.join(directory, "shared", "config.json"), "{}\n");
      const resolved = await resolveScope(directory, "m1");
      expect(resolved.skills).toEqual({});
      expect(resolved.mcps).toEqual({});
    });
  });
});
