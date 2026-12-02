import { promises as fs } from "node:fs";
import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { AdapterParseError } from "../errors";
import { objectOrEmpty, type NativeConfigDoc, type NativeEntry, type RawObject } from "./types";

export class JsonConfigDoc implements NativeConfigDoc {
  private text: string;
  private root: RawObject;
  private readonly slot: readonly string[];
  private readonly hiddenKeys: ReadonlySet<string>;
  private readonly path: string;
  private readonly jsonc: boolean;
  readonly legacyEntries?: readonly string[];
  private readonly nestedLayout: boolean;

  private constructor(text: string, root: RawObject, slot: readonly string[], hiddenKeys: ReadonlySet<string>, path: string, jsonc: boolean, legacyEntries?: readonly string[], nestedLayout = false) {
    this.text = text;
    this.root = root;
    this.slot = slot;
    this.hiddenKeys = hiddenKeys;
    this.path = path;
    this.jsonc = jsonc;
    this.legacyEntries = legacyEntries;
    this.nestedLayout = nestedLayout;
  }

  static async read(path: string, slot: readonly string[], jsonc: boolean, legacySlot?: readonly string[]): Promise<JsonConfigDoc> {
    let text = "{}\n";
    try { text = await fs.readFile(path, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const errors: ParseError[] = [];
    const parsed: unknown = parse(text, errors, { allowTrailingComma: jsonc, disallowComments: !jsonc });
    if (errors.length > 0) {
      const first = errors[0]!;
      throw new AdapterParseError({ adapter: "json", path, message: `invalid config: ${printParseErrorCode(first.error)}` });
    }
    const root = objectOrEmpty(parsed);
    const legacy = legacySlot ? getNested(root, legacySlot) : undefined;
    const legacyIsContainer = legacy !== null && typeof legacy === "object" && !Array.isArray(legacy)
      && !isMcpEntry(legacy)
      && Object.values(legacy as RawObject).every((item) => item !== null && typeof item === "object" && !Array.isArray(item));
    const legacyEntries = legacyIsContainer ? Object.keys(legacy as RawObject) : [];
    const hiddenKeys = new Set(legacyIsContainer && legacySlot && legacySlot.length > slot.length ? [legacySlot[slot.length]!] : []);
    return new JsonConfigDoc(text, root, slot, hiddenKeys, path, jsonc, legacyEntries, legacyIsContainer);
  }

  readEntries(): readonly NativeEntry[] {
    const entries = objectOrEmpty(getNested(this.root, this.slot));
    return Object.keys(entries).filter((id) => !this.hiddenKeys.has(id)).sort().map((id) => ({ id, value: objectOrEmpty(entries[id]) }));
  }

  setEntry(id: string, value: Readonly<Record<string, unknown>>): void { this.update(id, value); }
  removeEntry(id: string): void { this.update(id, undefined); }

  private update(id: string, value: Readonly<Record<string, unknown>> | undefined): void {
    if (this.nestedLayout) throw new AdapterParseError({ adapter: "json", path: this.path, message: "legacy mcp.servers layout detected; migrate entries to the top-level mcp map before writing" });
    const edits = modify(this.text, [...this.slot, id], value, {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
    });
    this.text = applyEdits(this.text, edits);
    let errors: ParseError[] = [];
    let parsed: unknown = parse(this.text, errors, { allowTrailingComma: this.jsonc, disallowComments: !this.jsonc });
    if (errors.length > 0) {
      this.text = removeDanglingCommas(this.text);
      errors = [];
      parsed = parse(this.text, errors, { allowTrailingComma: this.jsonc, disallowComments: !this.jsonc });
    }
    this.root = objectOrEmpty(parsed);
    if (errors.length > 0) {
      const first = errors[0]!;
      throw new AdapterParseError({ adapter: "json", path: this.path, message: `invalid config after edit: ${printParseErrorCode(first.error)}` });
    }
  }

  render(): string { return this.text.endsWith("\n") ? this.text : `${this.text}\n`; }
}

const getNested = (root: RawObject, path: readonly string[]): unknown => {
  let current: unknown = root;
  for (const key of path) current = objectOrEmpty(current)[key];
  return current;
}

const isMcpEntry = (value: unknown): boolean => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as RawObject;
  return item["type"] === "local" || item["type"] === "remote" || typeof item["command"] === "string" || Array.isArray(item["command"]) || typeof item["url"] === "string";
};

const removeDanglingCommas = (text: string): string => {
  const remove = new Set<number>();
  let quote = false;
  let escape = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    const next = text[index + 1];
    if (lineComment) { if (char === "\n") lineComment = false; continue; }
    if (blockComment) { if (char === "*" && next === "/") { blockComment = false; index++; } continue; }
    if (quote) { if (escape) escape = false; else if (char === "\\") escape = true; else if (char === '"') quote = false; continue; }
    if (char === "/" && next === "/") { lineComment = true; index++; continue; }
    if (char === "/" && next === "*") { blockComment = true; index++; continue; }
    if (char === '"') { quote = true; continue; }
    if (char !== ",") continue;
    let look = index + 1;
    for (;;) {
      while (/\s/.test(text[look] ?? "")) look++;
      if (text[look] === "/" && text[look + 1] === "/") { look += 2; while (look < text.length && text[look] !== "\n") look++; continue; }
      if (text[look] === "/" && text[look + 1] === "*") { look += 2; while (look < text.length && !(text[look] === "*" && text[look + 1] === "/")) look++; look += 2; continue; }
      break;
    }
    if (text[look] === "}" || text[look] === "]") remove.add(index);
  }
  let result = text;
  for (const index of [...remove].sort((a, b) => b - a)) result = result.slice(0, index) + result.slice(index + 1);
  return result;
};
