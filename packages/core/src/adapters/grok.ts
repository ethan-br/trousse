import { constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { McpConfig } from "../schema";
import { canonicalizePath } from "../storage";
import { mcpFromNative, objectOrEmpty, type AdapterTarget, type HarnessAdapter } from "./types";
import { readTomlConfigDoc } from "./codex";

const expandHome = (value: string, homeDir: string, paths: typeof path): string => {
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || value.startsWith("~\\")) return paths.join(homeDir, value.slice(2));
  return value;
};

export const resolveGrokHome = (
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
  paths: typeof path = path,
): string => {
  const configured = env["GROK_HOME"]?.trim();
  return paths.resolve(expandHome(configured || paths.join(homeDir, ".grok"), homeDir, paths));
};

export const grokTarget = (id: string, home: string, paths: typeof path = path): AdapterTarget =>
  ({ id, adapter: "grok", config: paths.join(home, "config.toml"), skills: paths.join(home, "skills") });

const settingsString = (value: unknown): string | undefined =>
  typeof value === "string" ? value.trim() || undefined : undefined;

export const grokPathIdentity = async (
  file: string,
  homeDir = process.env.HOME ?? process.env.USERPROFILE ?? os.homedir(),
  paths: typeof path = path,
): Promise<string> => {
  const absolute = paths.resolve(expandHome(file, homeDir, paths));
  const canonical = paths === path ? await canonicalizePath(absolute).catch(() => absolute) : absolute;
  return paths === path.win32 ? canonical.toLowerCase() : canonical;
};

async function readT3GrokProfiles(home: string, env: NodeJS.ProcessEnv, paths: typeof path) {
  const base = expandHome(env.T3CODE_HOME?.trim() || paths.join(home, ".t3"), home, paths);
  let settings: Record<string, unknown>;
  try {
    settings = objectOrEmpty(JSON.parse(await fs.readFile(paths.join(base, "userdata", "settings.json"), "utf8")));
  } catch {
    return [];
  }
  const profiles = Object.values(objectOrEmpty(settings.providerInstances)).flatMap((value) => {
    const instance = objectOrEmpty(value);
    const legacy = instance.driver === "cursor" && /^grok build$/i.test(settingsString(instance.displayName) ?? "");
    if (instance.enabled === false || !(legacy || instance.driver === "grok")) return [];

    // Only use public path metadata. T3 resolves secret references itself.
    const environment = Array.isArray(instance.environment) ? instance.environment : [];
    const homeVariable = environment.map(objectOrEmpty).findLast((variable) => {
      const name = paths === path.win32 ? settingsString(variable.name)?.toUpperCase() : variable.name;
      return name === "GROK_HOME";
    });
    if (homeVariable && (homeVariable.sensitive === true || homeVariable.valueRedacted === true || homeVariable.secret != null)) return [];
    const configuredHome = settingsString(homeVariable?.value);
    const configuredBinary = settingsString(objectOrEmpty(instance.config).binaryPath);
    const binary = configuredBinary ? expandHome(configuredBinary, home, paths) : undefined;
    return [{
      home: resolveGrokHome(home, { GROK_HOME: configuredHome ?? env.GROK_HOME }, paths),
      binary,
      legacy,
    }];
  });
  return profiles.sort((left, right) => Number(left.legacy) - Number(right.legacy));
}

export const findGrokTargets = async (home: string, env: NodeJS.ProcessEnv, paths: typeof path): Promise<AdapterTarget[]> => {
  const profiles = await readT3GrokProfiles(home, env, paths);
  const defaultHome = await grokPathIdentity(resolveGrokHome(home, {}, paths), home, paths);
  const roots = [resolveGrokHome(home, env, paths), ...profiles.map((profile) => profile.home)];
  const seen = new Set<string>();
  const targets: AdapterTarget[] = [];
  for (const root of roots) {
    const identity = await grokPathIdentity(root, home, paths);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const id = identity === defaultHome ? "grok" : `grok-${createHash("sha256").update(identity).digest("hex").slice(0, 16)}`;
    targets.push(grokTarget(id, root, paths));
  }
  return targets;
};

export const grokAdapter: HarnessAdapter = {
  id: "grok", displayName: "Grok Build",
  capabilities: {
    supportsRemoteOAuth: true, supportsEnvInterpolation: true, supportsCustomHeaders: true,
    supportsSse: true, supportsStreamableHttp: true, loginCommandHint: "grok mcp login <name>",
    verifyCommand: ["grok", "mcp", "list"],
  },
  defaultPaths: (home, env) => grokTarget("grok", resolveGrokHome(home, env)),
  readDocument: (configPath) => readTomlConfigDoc(configPath, "grok"),
  encodeMcp: (_id, config: McpConfig) => config.url !== undefined
    ? {
      ...(config.transport === "sse" ? { type: "sse" } : {}),
      url: config.url,
      headers: config.headers ?? {},
      enabled: config.enabled ?? true,
    }
    : {
      command: config.command,
      args: config.args ?? [],
      env: config.env ?? {},
      ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
      enabled: config.enabled ?? true,
    },
  decodeMcp: (_id, value) => {
    const decoded = mcpFromNative(_id, value);
    if (!decoded) return null;
    const withTransport = value["type"] === "sse" && decoded.url !== undefined ? { ...decoded, transport: "sse" as const } : decoded;
    const enabled = typeof value["enabled"] === "boolean" ? value["enabled"] : undefined;
    return enabled === undefined ? withTransport : { ...withTransport, enabled };
  },
};

/** Resolve Grok's executable even when its install directory is not on PATH. */
export const resolveGrokExecutable = async (
  homeDir = process.env["HOME"] ?? process.env["USERPROFILE"] ?? os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  resolveOnPath?: (name: string) => Promise<string | null>,
  targetHome?: string,
): Promise<string | null> => {
  const grokHome = resolveGrokHome(homeDir, targetHome === undefined ? env : { GROK_HOME: targetHome });
  const executableName = process.platform === "win32" ? "grok.exe" : "grok";
  const executableFile = async (candidate: string) => {
    try {
      if (!(await fs.stat(candidate)).isFile()) return null;
      await fs.access(candidate, fsConstants.X_OK);
      return await fs.realpath(candidate);
    } catch { return null; }
  };
  const profiles = await readT3GrokProfiles(homeDir, env, path);
  const identity = await grokPathIdentity(grokHome);
  for (const profile of profiles) {
    if (!profile.binary || await grokPathIdentity(profile.home) !== identity) continue;
    const binary = profile.binary;
    const resolved = path.isAbsolute(binary)
      ? await executableFile(binary) ?? (process.platform === "win32" && !path.extname(binary) ? await executableFile(`${binary}.exe`) : null)
      : await resolveOnPath?.(binary);
    if (!resolved) continue;
    // A legacy alias is ambiguous unless it resolves to a Grok-named executable.
    if (profile.legacy && /^(?:agent|cursor-agent)(?:\.exe)?$/i.test(path.basename(profile.binary)) && !/^grok(?:$|[.-])/i.test(path.basename(resolved))) continue;
    return resolved;
  }
  const onPath = await resolveOnPath?.("grok");
  if (onPath) return onPath;

  const candidatePaths = [
    path.join(grokHome, "bin", executableName),
    path.join(grokHome, executableName),
    path.join(homeDir, ".local", "bin", executableName),
    path.join(homeDir, ".grok", "bin", executableName),
  ];
  const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;
  const downloadName = `grok-${process.platform}-${arch}`;
  for (const downloads of new Set([path.join(grokHome, "downloads"), path.join(homeDir, ".grok", "downloads")])) {
    for (const name of [downloadName, `${downloadName}.exe`]) candidatePaths.push(path.join(downloads, name));
  }

  for (const candidate of [...new Set(candidatePaths)]) {
    const resolved = await executableFile(candidate);
    if (resolved) return resolved;
  }
  return null;
};
