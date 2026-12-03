import type { AdapterId, McpConfig } from "../schema";

export interface AdapterCapability {
  readonly supportsRemoteOAuth: boolean;
  readonly supportsEnvInterpolation: boolean;
  readonly supportsCustomHeaders: boolean;
  readonly supportsSse: boolean;
  readonly supportsStreamableHttp: boolean;
  readonly loginCommandHint?: string;
  readonly approveCommandHint?: string;
  readonly verifyCommand: readonly string[];
}

export interface NativeEntry {
  readonly id: string;
  readonly value: Readonly<Record<string, unknown>>;
}

export interface NativeConfigDoc {
  readEntries(): readonly NativeEntry[];
  setEntry(id: string, value: Readonly<Record<string, unknown>>): void;
  removeEntry(id: string): void;
  render(): string;
  readonly legacyEntries?: readonly string[];
}

export interface AdapterTarget {
  readonly id: string;
  readonly config: string;
  readonly skills: string;
  readonly adapter?: AdapterId;
}

export interface HarnessAdapter {
  readonly id: AdapterId;
  readonly displayName: string;
  readonly capabilities: AdapterCapability;
  defaultPaths(homeDir: string, env?: NodeJS.ProcessEnv): AdapterTarget;
  readDocument(configPath: string): Promise<NativeConfigDoc>;
  encodeMcp(id: string, config: McpConfig): Readonly<Record<string, unknown>>;
  decodeMcp(id: string, value: Readonly<Record<string, unknown>>): McpConfig | null;
  isDefaultMcp?(id: string, value: Readonly<Record<string, unknown>>, targetId: string): boolean;
  doctorWarnings?(target: AdapterTarget, entries: readonly NativeEntry[]): readonly string[];
}

export type RawObject = Record<string, unknown>;

export const objectOrEmpty = (value: unknown): RawObject =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.assign(Object.create(null) as RawObject, value)
    : Object.create(null) as RawObject;

export const commandMcp = (config: McpConfig): boolean =>
  config.enabled !== false && config.command !== undefined;

export const mcpFromNative = (
  _id: string,
  value: Readonly<Record<string, unknown>>,
): McpConfig | null => {
  if (Array.isArray(value["command"]) && value["command"].every((part) => typeof part === "string")) {
    const [command, ...args] = value["command"] as string[];
    if (command === undefined) return null;
    return {
      command,
      args,
      env: objectOrEmpty(value["environment"] ?? value["env"]) as Record<string, string>,
      cwd: typeof value["cwd"] === "string" ? value["cwd"] : undefined,
    };
  }
  if (typeof value["command"] === "string") {
    return {
      command: value["command"],
      args: Array.isArray(value["args"]) ? value["args"].filter((v): v is string => typeof v === "string") : [],
      env: objectOrEmpty(value["env"]) as Record<string, string>,
      cwd: typeof value["cwd"] === "string" ? value["cwd"] : undefined,
    };
  }
  const url = value["url"];
  if (typeof url === "string") {
    const headers = objectOrEmpty(value["headers"]);
    return {
      transport: "streamable-http",
      url,
      headers: Object.fromEntries(Object.entries(headers).filter((part): part is [string, string] => typeof part[1] === "string")),
    };
  }
  return null;
};
