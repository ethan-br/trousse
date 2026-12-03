import { promises as fs } from "node:fs";
import path from "node:path";
import { parse, stringify, type TomlTable, TomlError } from "smol-toml";
import { AdapterParseError } from "../errors";
import type { AdapterId, McpConfig } from "../schema";
import { mcpFromNative, objectOrEmpty, type HarnessAdapter, type NativeConfigDoc, type NativeEntry } from "./types";

const tableAt = (value: unknown): TomlTable => value !== null && typeof value === "object" && !Array.isArray(value) ? value as TomlTable : Object.create(null) as TomlTable;
const quoteKey = (key: string): string => /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
const CODEX_DEFAULT_MCPS = new Set(["node_repl", "codex_apps", "codex_app"]);
const CODEX_BUNDLED_COMMAND_SEGMENTS = [
  "/openai/codex/bin/",
  "/codex.app/contents/resources/",
  "/.codex/plugins/cache/openai-bundled/",
];

const isCodexDefaultMcp = (id: string, value: Readonly<Record<string, unknown>>): boolean => {
  if (CODEX_DEFAULT_MCPS.has(id.toLowerCase())) return true;
  if (typeof value["command"] === "string") {
    const normalized = value["command"].replace(/\\/g, "/").toLowerCase();
    if (CODEX_BUNDLED_COMMAND_SEGMENTS.some((segment) => normalized.includes(segment))) return true;
  }
  return false;
};

class TomlMcpDoc implements NativeConfigDoc {
  private text: string;
  private parsed: TomlTable;
  private readonly path: string;
  private readonly adapter: AdapterId;
  constructor(pathName: string, text: string, parsed: TomlTable, adapter: AdapterId) { this.path = pathName; this.text = text; this.parsed = parsed; this.adapter = adapter; }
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
    const headers = new Set<number>();
    let multiline: '"""' | "'''" | null = null;
    let escaped = false;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!;
      for (let i = 0; i < line.length; i++) {
        const char = line[i]!;
        if (multiline) {
          if (multiline === '"""' && char === "\\" && !escaped) { escaped = true; continue; }
          if (line.startsWith(multiline, i) && !escaped) { multiline = null; i += 2; }
          escaped = false;
          continue;
        }
        if (char === "#") break;
        if (line.startsWith('"""', i) || line.startsWith("'''", i)) { multiline = line.slice(i, i + 3) as '"""' | "'''"; i += 2; }
      }
      if (!multiline) {
        const uncommented = stripTomlComment(line).trim();
        if (/^\[\[[^\]]+\]\]$/.test(uncommented) || /^\[[^\]]+\]$/.test(uncommented)) headers.add(index);
      }
    }
    const belongs = (line: string, lineIndex: number): boolean => {
      if (!headers.has(lineIndex)) return false;
      const uncommented = stripTomlComment(line).trim();
      const match = /^\[\s*(.*?)\s*\]$/.exec(uncommented);
      if (!match) return false;
      try { const parsed = parse(`${match[0]}\n`); return Object.hasOwn(tableAt(parsed["mcp_servers"]), id); }
      catch { return false; }
    };
    const remove = new Set<number>();
    let cursor = 0;
    while (cursor < lines.length) {
      if (!belongs(lines[cursor]!, cursor)) { cursor++; continue; }
      let end = cursor + 1;
      while (end < lines.length && !headers.has(end)) end++;
      let bodyEnd = end;
      while (bodyEnd > cursor + 1 && /^\s*(?:#.*)?(?:\r?\n)?$/.test(lines[bodyEnd - 1]!)) bodyEnd--;
      for (let index = cursor; index < bodyEnd; index++) remove.add(index);
      cursor = end;
    }
    const start = remove.size ? Math.min(...remove) : -1;
    if (start < 0 && Object.hasOwn(tableAt(this.parsed["mcp_servers"]), id)) {
      throw new AdapterParseError({ adapter: this.adapter, path: this.path, message: "MCP entry must use a named TOML table to update or remove it" });
    }
    if (remove.size) lines.splice(0, lines.length, ...lines.filter((_line, index) => !remove.has(index)));
    if (value !== undefined) {
      const table = { [id]: value };
      let block = stringify(table).replace(/^\[([^\]]+)\]/gm, (_match, nested: string) => {
        const tail = nested === quoteKey(id) ? "" : `.${nested.slice(quoteKey(id).length + 1)}`;
        return `[mcp_servers.${quoteKey(id)}${tail}]`;
      });
      block = block.replace(/\n?$/, "\n");
      const insertAt = start >= 0 ? Math.min(start, lines.length) : lines.length;
      if (insertAt > 0 && !lines[insertAt - 1]!.endsWith("\n")) lines[insertAt - 1] += "\n";
      lines.splice(insertAt, 0, block);
    }
    const next = lines.join("");
    try { this.parsed = parse(next); }
    catch { throw new AdapterParseError({ adapter: this.adapter, path: this.path, message: "failed to update TOML config" }); }
    this.text = next;
  }
  render(): string { return this.text.endsWith("\n") ? this.text : `${this.text}\n`; }
}

const stripTomlComment = (line: string): string => {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (quote) {
      if (quote === '"' && char === "\\" && !escaped) { escaped = true; continue; }
      if (char === quote && !escaped) quote = null;
      escaped = false;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "#") return line.slice(0, index);
  }
  return line;
};

export const readTomlConfigDoc = async (configPath: string, adapter: AdapterId): Promise<NativeConfigDoc> => {
  let text = "";
  try { text = await fs.readFile(configPath, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  try { return new TomlMcpDoc(configPath, text, parse(text), adapter); }
  catch (error) {
    const position = error instanceof TomlError ? error.message.match(/(?:line|row)\s+(\d+)(?:[^\d]+(?:column|col)\s+(\d+))?/i) : null;
    const where = position ? ` at line ${position[1]}${position[2] ? `, column ${position[2]}` : ""}` : "";
    throw new AdapterParseError({ adapter, path: configPath, message: `invalid TOML config${where}` });
  }
};


export const codexAdapter: HarnessAdapter = {
  id: "codex", displayName: "Codex",
  capabilities: {
    supportsRemoteOAuth: true, supportsEnvInterpolation: true, supportsCustomHeaders: true,
    supportsSse: true, supportsStreamableHttp: true, loginCommandHint: "codex mcp login <name>",
    verifyCommand: ["codex", "mcp", "list"],
  },
  defaultPaths: (homeDir) => ({ id: "codex", config: path.join(homeDir, ".codex", "config.toml"), skills: path.join(homeDir, ".codex", "skills") }),
  readDocument: (configPath) => readTomlConfigDoc(configPath, "codex"),
  encodeMcp: (_id, config: McpConfig) => {
    if (config.url === undefined) return { command: config.command, args: config.args ?? [], env: config.env ?? {}, env_vars: config.env_refs ?? [], cwd: config.cwd };
    const remote: Record<string, unknown> = {
      url: config.url,
      http_headers: config.headers ?? {},
      env_http_headers: config.header_refs ?? {},
    };
    if (config.bearer_env) remote["bearer_token_env_var"] = config.bearer_env;
    return remote;
  },
  decodeMcp: (_id, value) => mcpFromNative(_id, value),
  isDefaultMcp: isCodexDefaultMcp,
};
