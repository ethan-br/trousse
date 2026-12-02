import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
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
import { createDirectoryLink, createStore, skillMarkdown, withTempDir, writeTextFile } from "./helpers";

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
      expect(ghost.skillFile).toBe(path.join(ghost.directory!, "SKILL.md"));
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

describe("transport switching", () => {
  test("a machine layer can switch a remote MCP to stdio", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          mcps: {
            tool: {
              url: "https://mcp.example.com/tool?region=eu",
              headers: { "X-Api-Version": "2026-01-01" },
              header_refs: { Authorization: "REMOTE_TOKEN" },
              bearer_env: "REMOTE_TOKEN",
              oauth: { mode: "proxy" },
            },
          },
        },
        machine: {
          mcps: { tool: { command: "local-tool", args: ["--stdio"], env_refs: ["LOCAL_TOKEN"] } },
        },
      });

      const resolved = await resolveScope(directory, "m1");
      const tool = resolved.mcps["tool"]!;
      const spec = tool.specs["codex"]!;

      expect(spec.transport).toBe("stdio");
      expect(spec.command).toBe("local-tool");
      expect(spec.args).toEqual(["--stdio"]);
      expect(spec.env_refs).toEqual(["LOCAL_TOKEN"]);
      expect(spec.url).toBeUndefined();
      expect(spec.headers).toBeUndefined();
      expect(spec.header_refs).toBeUndefined();
      expect(spec.bearer_env).toBeUndefined();
      expect(spec.oauth).toBeUndefined();
    });
  });

  test("a machine layer can switch a stdio MCP to remote", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          mcps: {
            tool: {
              command: "local-tool",
              args: ["--stdio"],
              cwd: "/tmp/work",
              env: { NODE_ENV: "production" },
              env_refs: ["LOCAL_TOKEN"],
            },
          },
        },
        machine: { mcps: { tool: { url: "https://mcp.example.com/tool", transport: "sse" } } },
      });

      const resolved = await resolveScope(directory, "m1");
      const spec = resolved.mcps["tool"]!.specs["codex"]!;

      expect(spec.transport).toBe("sse");
      expect(spec.url).toBe("https://mcp.example.com/tool");
      expect(spec.command).toBeUndefined();
      expect(spec.args).toBeUndefined();
      expect(spec.cwd).toBeUndefined();
      expect(spec.env).toBeUndefined();
      expect(spec.env_refs).toBeUndefined();
    });
  });

  test("per-adapter overrides can switch transports in both directions", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          mcps: {
            remote: {
              url: "https://mcp.example.com/remote",
              headers: { "X-Api-Version": "1" },
              overrides: { codex: { command: "codex-local" } },
            },
            local: {
              command: "local-base",
              args: ["--base"],
              overrides: { codex: { url: "https://mcp.example.com/codex", transport: "sse" } },
            },
          },
        },
      });

      const resolved = await resolveScope(directory, "m1");
      const remote = resolved.mcps["remote"]!.specs["codex"]!;
      expect(remote.transport).toBe("stdio");
      expect(remote.command).toBe("codex-local");
      expect(remote.url).toBeUndefined();
      expect(remote.headers).toBeUndefined();

      const local = resolved.mcps["local"]!.specs["codex"]!;
      expect(local.transport).toBe("sse");
      expect(local.url).toBe("https://mcp.example.com/codex");
      expect(local.command).toBeUndefined();
      expect(local.args).toBeUndefined();
    });
  });

  test("resolveForAdapter clears inherited fields when an override switches transport", () => {
    const toStdio = resolveForAdapter(
      {
        url: "https://mcp.example.com/tool",
        headers: { "X-Api-Version": "1" },
        bearer_env: "REMOTE_TOKEN",
        overrides: { codex: { command: "local-tool" } },
      },
      "codex",
    );
    expect(toStdio.transport).toBe("stdio");
    expect(toStdio.command).toBe("local-tool");
    expect(toStdio.url).toBeUndefined();
    expect(toStdio.headers).toBeUndefined();
    expect(toStdio.bearer_env).toBeUndefined();

    const toRemote = resolveForAdapter(
      {
        command: "local-tool",
        args: ["--local"],
        env_refs: ["LOCAL_TOKEN"],
        overrides: { codex: { url: "https://mcp.example.com/tool", transport: "streamable-http" } },
      },
      "codex",
    );
    expect(toRemote.transport).toBe("streamable-http");
    expect(toRemote.url).toBe("https://mcp.example.com/tool");
    expect(toRemote.command).toBeUndefined();
    expect(toRemote.args).toBeUndefined();
    expect(toRemote.env_refs).toBeUndefined();
  });

  test("preserves inherited sse transport when machine or adapter override changes only url", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          mcps: {
            stream: {
              transport: "sse",
              url: "https://mcp.example.com/v1/sse",
              overrides: {
                cursor: { url: "https://cursor.example.com/v1/sse" },
              },
            },
          },
        },
        machine: {
          mcps: {
            stream: {
              url: "https://machine.example.com/v1/sse",
            },
          },
        },
      });

      const resolved = await resolveScope(directory, "m1");
      const codex = resolved.mcps["stream"]!.specs["codex"]!;
      const cursor = resolved.mcps["stream"]!.specs["cursor"]!;
      expect(codex.transport).toBe("sse");
      expect(codex.url).toBe("https://machine.example.com/v1/sse");
      expect(cursor.transport).toBe("sse");
      expect(cursor.url).toBe("https://cursor.example.com/v1/sse");
    });
  });

  test("preserves inherited sse on a url-only adapter override even when machine base switches to stdio", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          mcps: {
            stream: {
              transport: "sse",
              url: "https://shared.example.com/sse",
              overrides: {
                codex: { url: "https://codex-shared.example.com/sse" },
              },
            },
          },
        },
        machine: {
          mcps: {
            stream: {
              command: "local-stdio",
              overrides: {
                codex: { url: "https://codex-machine.example.com/sse" },
              },
            },
          },
        },
      });

      const resolved = await resolveScope(directory, "m1");
      const codex = resolved.mcps["stream"]!.specs["codex"]!;
      const cursor = resolved.mcps["stream"]!.specs["cursor"]!;
      expect(cursor.transport).toBe("stdio");
      expect(cursor.command).toBe("local-stdio");
      expect(codex.transport).toBe("sse");
      expect(codex.url).toBe("https://codex-machine.example.com/sse");
      expect(codex.command).toBeUndefined();
    });
  });

  test("clears incompatible fields inherited through partial shared adapter overrides", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          mcps: {
            remote: {
              url: "https://mcp.example.com/remote",
              overrides: {
                codex: { headers: { "X-Custom": "1" }, bearer_env: "REMOTE_TOKEN" },
              },
            },
            local: {
              command: "local-base",
              overrides: {
                codex: { args: ["--shared"], env_refs: ["LOCAL_TOKEN"] },
              },
            },
          },
        },
        machine: {
          mcps: {
            remote: {
              overrides: {
                codex: { command: "codex-stdio" },
              },
            },
            local: {
              overrides: {
                codex: { url: "https://codex.example.com/mcp" },
              },
            },
          },
        },
      });

      const resolved = await resolveScope(directory, "m1");
      const remoteCodex = resolved.mcps["remote"]!.specs["codex"]!;
      expect(remoteCodex.transport).toBe("stdio");
      expect(remoteCodex.command).toBe("codex-stdio");
      expect(remoteCodex.url).toBeUndefined();
      expect(remoteCodex.headers).toBeUndefined();
      expect(remoteCodex.bearer_env).toBeUndefined();

      const localCodex = resolved.mcps["local"]!.specs["codex"]!;
      expect(localCodex.transport).toBe("streamable-http");
      expect(localCodex.url).toBe("https://codex.example.com/mcp");
      expect(localCodex.command).toBeUndefined();
      expect(localCodex.args).toBeUndefined();
      expect(localCodex.env_refs).toBeUndefined();
    });
  });

  test("machine-only empty overrides retain machine provenance", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { mcps: { tool: { command: "tool" } } },
        machine: { mcps: { tool: { overrides: { codex: {} } } } },
      });

      const resolved = await resolveScope(directory, "m1");
      const tool = resolved.mcps["tool"]!;
      expect(tool.sources["overrides"]).toBe("machine:m1");
      expect(tool.sources["overrides.codex"]).toBe("machine:m1");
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

  test("rejects a remote transport without a url", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { mcps: { remote: { transport: "streamable-http", enabled: true } } },
      });
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });
  });

  test("rejects a stdio transport that also defines a url", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          mcps: { mixed: { transport: "stdio", url: "https://example.com/mcp", enabled: true } },
        },
      });
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });
  });

  test("rejects a remote transport that also defines a command", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          mcps: { "command-and-remote": { transport: "sse", command: "x", enabled: true } },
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

  test("skips filesystem validation for disabled skills", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          skills: {
            outside: { enabled: false, path: "../outside" },
            missing: { enabled: false },
          },
        },
      });

      const resolved = await resolveScope(directory, "m1");
      expect(resolved.skills["outside"]!.enabled).toBe(false);
      expect(resolved.skills["outside"]!.directory).toBeUndefined();
      expect(resolved.skills["outside"]!.skillFile).toBeUndefined();
      expect(resolved.skills["missing"]!.directory).toBeUndefined();
      expect(resolved.skills["missing"]!.skillFile).toBeUndefined();
    });
  });

  test("validates path safety again when a disabled skill is re-enabled", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { ghost: { enabled: false, path: "../outside" } } },
        machine: { skills: { ghost: { enabled: true } } },
      });

      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(StorageError);
    });

    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { ghost: { enabled: false } } },
        machine: { skills: { ghost: { enabled: true } } },
        machineSkills: { ghost: skillMarkdown("ghost", "Machine-local skill.") },
      });

      const resolved = await resolveScope(directory, "m1");
      expect(resolved.skills["ghost"]!.directory).toBe(path.join(directory, "machines", "m1", "skills", "ghost"));
    });
  });

  test("parses valid literal and folded block scalars", () => {
    const folded = parseFrontmatter("---\nname: writing\ndescription: >\n  Write clear\n  prose.\n---\n");
    expect(folded).toEqual({ name: "writing", description: "Write clear prose." });

    const literal = parseFrontmatter("---\nname: writing\ndescription: |\n  Line one.\n  Line two.\n---\n");
    expect(literal?.["description"]).toBe("Line one.\nLine two.");

    const indentedDelimiter = parseFrontmatter(
      "---\nname: writing\ndescription: |\n  ---\n  still content\n---\n",
    );
    expect(indentedDelimiter?.["description"]).toBe("---\nstill content");
  });

  test("rejects comment-only, non-string and non-mapping values", () => {
    expect(() => parseFrontmatter("---\nname: # comment\ndescription: prose\n---\n")).toThrow(ValidationError);
    expect(() => parseFrontmatter("---\nname: writing\ndescription: [a, b]\n---\n")).toThrow(ValidationError);
    expect(() => parseFrontmatter("---\nname: writing\ndescription: 42\n---\n")).toThrow(ValidationError);
    expect(() => parseFrontmatter("---\nname: writing\ndescription: true\n---\n")).toThrow(ValidationError);
    expect(() => parseFrontmatter("---\nname: writing\ndescription:\n  nested: object\n---\n")).toThrow(
      ValidationError,
    );
    expect(() => parseFrontmatter("---\n- one\n- two\n---\n")).toThrow(ValidationError);
    expect(() => parseFrontmatter("---\njust a scalar\n---\n")).toThrow(ValidationError);
  });

  test("accepts Agent Skills metadata mappings preserving arbitrary keys and exact string values", async () => {
    const parsed = parseFrontmatter(
      '---\nname: pdf-processing\ndescription: Extract text and tables from PDF files.\nlicense: Apache-2.0\nmetadata:\n  author: example-org\n  version: "1.0"\n  spaced: " value "\n  "__proto__": keep\n---\n# PDF\n',
    );
    expect(parsed?.["name"]).toBe("pdf-processing");
    expect(parsed?.["description"]).toBe("Extract text and tables from PDF files.");
    expect(parsed?.["license"]).toBe("Apache-2.0");
    const metadata = parsed?.["metadata"] as Record<string, string>;
    expect(metadata["author"]).toBe("example-org");
    expect(metadata["version"]).toBe("1.0");
    expect(metadata["spaced"]).toBe(" value ");
    expect(Object.prototype.hasOwnProperty.call(metadata, "__proto__")).toBe(true);
    expect(metadata["__proto__"]).toBe("keep");

    const blockAndAlias = parseFrontmatter(
      '---\nname: &skillname pdf-processing\ndescription: Extract text.\nmetadata:\n  same: *skillname\n  kept: |+\n    line1\n\n---\n',
    );
    const meta2 = blockAndAlias?.["metadata"] as Record<string, string>;
    expect(meta2["same"]).toBe("pdf-processing");
    expect(meta2["kept"]).toBe("line1\n\n");

    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { pdf: { enabled: true } } },
        sharedSkills: {
          pdf: '---\nname: pdf\ndescription: Process PDFs.\nmetadata:\n  author: trousse\n---\n',
        },
      });
      const resolved = await resolveScope(directory, "m1");
      expect(resolved.skills["pdf"]!.enabled).toBe(true);
    });

    expect(() =>
      parseFrontmatter("---\nname: pdf\ndescription: ok\nmetadata:\n  version: 1\n---\n"),
    ).toThrow(ValidationError);
    expect(() =>
      parseFrontmatter("---\nname: pdf\ndescription: ok\nmetadata:\n  123: numeric-key\n---\n"),
    ).toThrow(ValidationError);
    expect(() =>
      parseFrontmatter("---\n123: numeric-root-key\nname: pdf\ndescription: ok\n---\n"),
    ).toThrow(ValidationError);
  });

  test("accepts optional boolean frontmatter scalars while keeping standard fields strict", () => {
    const parsed = parseFrontmatter("---\nname: browser\ndescription: Browser automation.\nhidden: true\n---\n");
    expect(parsed?.hidden).toBe(true);
    expect(() => parseFrontmatter("---\nname: true\ndescription: Browser automation.\n---\n")).toThrow(ValidationError);
    expect(() => parseFrontmatter("---\nname: browser\ndescription: true\n---\n")).toThrow(ValidationError);
    expect(() => parseFrontmatter("---\nname: browser\ndescription: Browser automation.\nlicense: false\n---\n")).toThrow(ValidationError);
  });

  test("rejects duplicate keys and malformed YAML", () => {
    expect(() => parseFrontmatter("---\nname: one\nname: two\ndescription: prose\n---\n")).toThrow(ValidationError);
    expect(() => parseFrontmatter("---\nname: &k name\n*k : second\ndescription: prose\n---\n")).toThrow(
      ValidationError,
    );
    expect(() =>
      parseFrontmatter("---\nname: one\ndescription: prose\nmetadata:\n  &k entry: first\n  *k : second\n---\n"),
    ).toThrow(ValidationError);
    expect(() => parseFrontmatter("---\nname: [unclosed\ndescription: prose\n---\n")).toThrow(ValidationError);
  });

  test("rejects empty frontmatter values during resolution", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { blank: { enabled: true } } },
        sharedSkills: { blank: "---\nname: '   '\ndescription: prose\n---\n" },
      });
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });
  });
});

describe("managed path containment", () => {
  test("rejects a link at the shared manifest", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {});
      const outside = path.join(directory, "outside.json");
      await writeTextFile(outside, "{}\n");
      await fs.rm(path.join(directory, "shared", "config.json"));

      try {
        await fs.symlink(outside, path.join(directory, "shared", "config.json"), "file");
      } catch {
        return;
      }

      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(StorageError);
    });
  });

  test("rejects a link at the shared scope root", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {});
      const outside = path.join(directory, "outside");
      await fs.mkdir(outside, { recursive: true });
      await writeTextFile(path.join(outside, "config.json"), "{}\n");
      await fs.rm(path.join(directory, "shared"), { recursive: true, force: true });

      try {
        await createDirectoryLink(outside, path.join(directory, "shared"));
      } catch {
        return;
      }

      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(StorageError);
    });
  });

  test("rejects a link at machines/<id>", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {});
      const outside = path.join(directory, "outside");
      await fs.mkdir(outside, { recursive: true });
      await writeTextFile(path.join(outside, "config.json"), "{}\n");
      await fs.rm(path.join(directory, "machines", "m1"), { recursive: true, force: true });

      try {
        await createDirectoryLink(outside, path.join(directory, "machines", "m1"));
      } catch {
        return;
      }

      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(StorageError);
    });
  });

  test("rejects a link in an intermediate skill directory", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { writing: { enabled: true } } },
        sharedSkills: { writing: writingSkill },
      });
      const outside = path.join(directory, "outside");
      await fs.mkdir(outside, { recursive: true });
      await fs.rm(path.join(directory, "shared", "skills"), { recursive: true, force: true });

      try {
        await createDirectoryLink(outside, path.join(directory, "shared", "skills"));
      } catch {
        return;
      }

      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(StorageError);
    });
  });

  test("rejects a dangling manifest link", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {});
      await fs.rm(path.join(directory, "shared", "config.json"));

      try {
        await fs.symlink(path.join(directory, "missing.json"), path.join(directory, "shared", "config.json"), "file");
      } catch {
        return;
      }

      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(StorageError);
    });
  });
});

describe("strict manifest decoding", () => {
  test("allows optional string sequences but keeps standard fields scalar", () => {
    const parsed = parseFrontmatter("---\nname: agent-desktop\ndescription: Desktop automation.\nrequirements:\n  - agent-desktop\n---\n");
    expect(parsed?.requirements).toEqual(["agent-desktop"]);
    expect(() => parseFrontmatter("---\nname: tool\ndescription: [a, b]\n---\n")).toThrow(ValidationError);
  });
  test("rejects unknown root and nested keys", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {});
      await writeTextFile(path.join(directory, "shared", "config.json"), '{"skills":{},"mcps":{},"extra":true}\n');
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });

    await withTempDir(async (directory) => {
      await createStore(directory, {});
      await writeTextFile(
        path.join(directory, "shared", "config.json"),
        '{"mcps":{"tool":{"command":"x","unexpected":true}}}\n',
      );
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });
  });

  test("rejects misspelled adapter override keys", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {});
      await writeTextFile(
        path.join(directory, "shared", "config.json"),
        '{"mcps":{"tool":{"command":"x","overrides":{"cdoex":{"enabled":false}}}}}\n',
      );
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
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
