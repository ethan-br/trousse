import { promises as fs } from "node:fs";
import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { AdapterParseError } from "../errors";
import { objectOrEmpty, type NativeConfigDoc, type NativeEntry, type RawObject } from "./types";

export class JsonConfigDoc implements NativeConfigDoc {
  private text: string;
  private root: RawObject;
  private readonly slot: readonly string[];
  private readonly hiddenKeys: ReadonlySet<string>;
  readonly legacyEntries?: readonly string[];

  private constructor(text: string, root: RawObject, slot: readonly string[], hiddenKeys: ReadonlySet<string>, legacyEntries?: readonly string[]) {
    this.text = text;
    this.root = root;
    this.slot = slot;
    this.hiddenKeys = hiddenKeys;
    this.legacyEntries = legacyEntries;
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
    const legacyEntries = legacy !== undefined && typeof legacy === "object" && !Array.isArray(legacy)
      ? Object.keys(legacy as RawObject)
      : [];
    const hiddenKeys = new Set(legacySlot && legacySlot.length > slot.length ? [legacySlot[slot.length]!] : []);
    return new JsonConfigDoc(text, root, slot, hiddenKeys, legacyEntries);
  }

  readEntries(): readonly NativeEntry[] {
    const entries = objectOrEmpty(getNested(this.root, this.slot));
    return Object.keys(entries).filter((id) => !this.hiddenKeys.has(id)).sort().map((id) => ({ id, value: objectOrEmpty(entries[id]) }));
  }

  setEntry(id: string, value: Readonly<Record<string, unknown>>): void { this.update(id, value); }
  removeEntry(id: string): void { this.update(id, undefined); }

  private update(id: string, value: Readonly<Record<string, unknown>> | undefined): void {
    const edits = modify(this.text, [...this.slot, id], value, {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
    });
    this.text = applyEdits(this.text, edits);
    const errors: ParseError[] = [];
    this.root = objectOrEmpty(parse(this.text, errors, { allowTrailingComma: true, disallowComments: false }));
  }

  render(): string { return this.text.endsWith("\n") ? this.text : `${this.text}\n`; }
}

const getNested = (root: RawObject, path: readonly string[]): unknown => {
  let current: unknown = root;
  for (const key of path) current = objectOrEmpty(current)[key];
  return current;
}
