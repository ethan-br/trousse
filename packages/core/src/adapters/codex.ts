import { promises as fs } from "node:fs";
import path from "node:path";
import { parse, stringify, type TomlTable, TomlError } from "smol-toml";
import { AdapterParseError } from "../errors";
import type { McpConfig } from "../schema";
import { mcpFromNative, objectOrEmpty, type HarnessAdapter, type NativeConfigDoc, type NativeEntry } from "./types";

const tableAt = (value: unknown): TomlTable => value !== null && typeof value === "object" && !Array.isArray(value) ? value as TomlTable : Object.create(null) as TomlTable;
const quoteKey = (key: string): string => /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);

class CodexTomlDoc implements NativeConfigDoc {
  private text: string;
  private parsed: TomlTable;
  private readonly path: string;
  constructor(pathName: string, text: string, parsed: TomlTable) { this.path = pathName; this.text = text; this.parsed = parsed; }
  readEntries(): readonly NativeEntry[] {
    const entries = tableAt(this.parsed["mcp_servers"]);
    return Object.keys(entries).sort().map((id) => ({ id, value: objectOrEmpty(entries[id]) }));
  }
  setEntry(id: string, value: Readonly<Record<string, unknown>>): void { this.update(id, value); }
  removeEntry(id: string): void { this.update(id, undefined); }
  private update(id: string, value: Readonly<Record<string, unknown>> | undefined): void {
    // Parsing with smol-toml validates the complete document. Rebuild only this
    // named table, retaining every other line and all unrelated comments.
    const lines = this.text.split(/(?<=\n)/);
    const section = new RegExp(`^\\s*\\[\\s*mcp_servers\\.${escapeRegex(quoteKey(id))}\\s*\\]\\s*(?:#.*)?$`);
    const start = lines.findIndex((line) => section.test(line.trimEnd()));
    let end = start < 0 ? -1 : start + 1;
    while (end >= 0 && end < lines.length && !/^\s*\[/.test(lines[end]!)) end += 1;
    if (start >= 0) lines.splice(start, end - start);
    if (value !== undefined) {
      const table = { [id]: value };
      let block = stringify(table).replace(/^\[([^\]]+)\]/gm, (_match, nested: string) => {
        const tail = nested === quoteKey(id) ? "" : `.${nested.slice(quoteKey(id).length + 1)}`;
        return `[mcp_servers.${quoteKey(id)}${tail}]`;
      });
      block = block.replace(/\n?$/, "\n");
      const insertAt = start >= 0 ? start : lines.length;
      if (insertAt > 0 && !lines[insertAt - 1]!.endsWith("\n")) lines[insertAt - 1] += "\n";
      lines.splice(insertAt, 0, block);
    }
    this.text = lines.join("");
    try { this.parsed = parse(this.text); }
    catch (error) { throw new AdapterParseError({ adapter: "codex", path: this.path, message: "failed to update TOML config", cause: error }); }
  }
  render(): string { return this.text.endsWith("\n") ? this.text : `${this.text}\n`; }
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const codexAdapter: HarnessAdapter = {
  id: "codex", displayName: "Codex",
  capabilities: {
    supportsRemoteOAuth: true, supportsEnvInterpolation: true, supportsCustomHeaders: true,
    supportsSse: true, supportsStreamableHttp: true, loginCommandHint: "codex mcp login <name>",
    verifyCommand: ["codex", "mcp", "list"],
  },
  defaultPaths: (homeDir) => ({ id: "codex", config: path.join(homeDir, ".codex", "config.toml"), skills: path.join(homeDir, ".codex", "skills") }),
  async readDocument(configPath) {
    let text = "";
    try { text = await fs.readFile(configPath, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    try { return new CodexTomlDoc(configPath, text, parse(text)); }
    catch (error) { throw new AdapterParseError({ adapter: "codex", path: configPath, message: error instanceof TomlError ? error.message : "invalid TOML config", cause: error }); }
  },
  encodeMcp: (_id, config: McpConfig) => config.url !== undefined
    ? { url: config.url, http_headers: config.headers ?? {}, env_http_headers: config.header_refs ?? {}, bearer_token_env_var: config.bearer_env }
    : { command: config.command, args: config.args ?? [], env: config.env ?? {}, env_vars: config.env_refs ?? [], cwd: config.cwd },
  decodeMcp: (_id, value) => mcpFromNative(_id, value),
};
