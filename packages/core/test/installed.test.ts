import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { detectInstalledAdapters, resolveExecutableOnPath } from "../src/adapters/installed";
import { withTempDir } from "./helpers";

describe("installed harness detection", () => {
  test("resolves CLI binaries only from the supplied PATH", async () => {
    await withTempDir(async (directory) => {
      const bin = path.join(directory, "bin");
      await fs.mkdir(bin, { recursive: true });
      const codex = path.join(bin, process.platform === "win32" ? "codex.exe" : "codex");
      await fs.writeFile(codex, "binary placeholder");
      if (process.platform !== "win32") await fs.chmod(codex, 0o755);
      expect(await resolveExecutableOnPath("codex", { PATH: bin })).toBe(await fs.realpath(codex));
      expect(await resolveExecutableOnPath("codex", { PATH: "" })).toBeNull();
    });
  });

  test("does not identify another product's shared agent binary as Cursor", async () => {
    const installed = await detectInstalledAdapters({
      resolveExecutable: async (name) => ({ claude: "/tools/claude", codex: "/tools/codex", agent: "/tools/grok/agent" }[name] ?? null),
    });
    expect([...installed].sort()).toEqual(["claude-code", "codex"]);
  });

  test("recognizes branded binaries and a Cursor-owned agent path", async () => {
    const installed = await detectInstalledAdapters({
      resolveExecutable: async (name) => ({ agent: path.join("tools", "cursor", "agent"), agy: "/tools/agy" }[name] ?? null),
    });
    expect([...installed]).toEqual(["cursor", "antigravity"]);
    const cursor = await detectInstalledAdapters({ resolveExecutable: async (name) => name === "cursor-agent" ? "/tools/cursor-agent" : null });
    expect([...cursor]).toEqual(["cursor"]);
  });
});
