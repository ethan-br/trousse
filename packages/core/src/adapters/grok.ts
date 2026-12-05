import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { canonicalizePath } from "../storage";
import type { AdapterTarget, HarnessAdapter } from "./types";

const objectOrEmpty = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.assign(Object.create(null) as Record<string, unknown>, value)
    : Object.create(null) as Record<string, unknown>;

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
  defaultPaths: (home, env) => grokTarget("grok", resolveGrokHome(home, env)),
};
