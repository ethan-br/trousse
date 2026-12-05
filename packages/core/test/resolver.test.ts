import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { StorageError, ValidationError } from "../src/errors";
import { mergeManifests, parseFrontmatter, resolveScope } from "../src/resolver";
import { createDirectoryLink, createStore, skillMarkdown, withTempDir, writeTextFile } from "./helpers";

const writingSkill = skillMarkdown("writing", "Write clear prose.");

describe("two-layer resolution", () => {
  test("inherits shared fields and attributes every field to its layer", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { writing: { enabled: true, targets: ["claude-code"] } } },
        machine: { skills: { writing: { targets: ["codex"] } } },
        sharedSkills: { writing: writingSkill },
      });

      const resolved = await resolveScope(directory, "m1");
      const skill = resolved.skills["writing"]!;

      expect(skill.enabled).toBe(true);
      expect(skill.config).toEqual({ enabled: true, targets: ["codex"] });
      expect(skill.sources["enabled"]).toBe("shared");
      expect(skill.sources["targets"]).toBe("machine:m1");
      expect(skill.directory).toBe(path.join(directory, "shared", "skills", "writing"));
    });
  });

  test("machine layer replaces arrays instead of concatenating", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { tool: { targets: ["claude-code", "codex"] } } },
        machine: { skills: { tool: { targets: ["cursor"] } } },
        sharedSkills: { tool: skillMarkdown("tool", "A tool.") },
      });

      const resolved = await resolveScope(directory, "m1");
      expect(resolved.skills["tool"]!.config.targets).toEqual(["cursor"]);
    });
  });

  test("disabling an item removes it from validation", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { writing: { enabled: true } } },
        machine: { skills: { writing: { enabled: false } } },
        sharedSkills: { writing: writingSkill },
      });

      const resolved = await resolveScope(directory, "m1");
      const writing = resolved.skills["writing"]!;
      expect(writing.enabled).toBe(false);
      expect(writing.sources["enabled"]).toBe("machine:m1");
      expect(writing.directory).toBeUndefined();
    });
  });

  test("disabled items need no skill directories", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: { skills: { ghost: { enabled: false } } },
      });

      const resolved = await resolveScope(directory, "m1");
      expect(resolved.skills["ghost"]!.enabled).toBe(false);
      expect(resolved.skills["ghost"]!.directory).toBeUndefined();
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
      },
      {
        skills: { writing: { targets: ["codex"] } },
      },
      "workstation",
    );

    expect(merged.skills["writing"]!.config).toEqual({ enabled: true, targets: ["codex"] });
    expect(merged.skills["writing"]!.sources).toEqual({
      enabled: "shared",
      targets: "machine:workstation",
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
      await writeTextFile(path.join(directory, "shared", "config.json"), '{"skills":{},"extra":true}\n');
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });

    await withTempDir(async (directory) => {
      await createStore(directory, {});
      await writeTextFile(
        path.join(directory, "shared", "config.json"),
        '{"skills":{"writing":{"enabled":true,"unexpected":true}}}\n',
      );
      await expect(resolveScope(directory, "m1")).rejects.toBeInstanceOf(ValidationError);
    });
  });

  test("ignores removed MCP manifest keys", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {});
      await writeTextFile(
        path.join(directory, "shared", "config.json"),
        '{"mcps":{"tool":{"command":"x"}}}\n',
      );
      const scope = await resolveScope(directory, "m1");
      expect(scope.skills).toEqual({});
      expect(scope).not.toHaveProperty("mcps");
    });
  });
});

describe("cross-machine editing", () => {
  test("does not require the target adapter CLI to resolve a skill", async () => {
    await withTempDir(async (directory) => {
      await createStore(directory, {
        shared: {
          skills: { "remote-skill": { enabled: true, targets: ["codex"] } },
        },
        sharedSkills: { "remote-skill": skillMarkdown("remote-skill", "Not installed here.") },
      });

      const resolved = await resolveScope(directory, "m1");
      expect(resolved.skills["remote-skill"]!.enabled).toBe(true);
      expect(resolved.skills["remote-skill"]!.config.targets).toEqual(["codex"]);
    });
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
    });
  });
});
