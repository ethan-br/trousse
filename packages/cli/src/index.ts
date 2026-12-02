#!/usr/bin/env bun
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  adoptItems, applyPlan, atomicWriteFile, canonicalJsonString, discoverTargets, exportBundle,
  importBundle, importFromFleet, planMachine, remapTarget, rollbackApplication, runDoctor, runVerify,
  resolveScope, decodeMachineLocalConfig, decodeScopeManifest, decodeStoreMeta, ID_PATTERN, containRoot, type EngineContext,
} from "@trousse/core";

interface Args { readonly command: string; readonly positional: readonly string[]; readonly options: Readonly<Record<string, string | boolean>>; }

class CliArgumentError extends Error { readonly exitCode = 2; }

const parseArgs = (argv: readonly string[]): Args => {
  const options: Record<string, string | boolean> = Object.create(null) as Record<string, string | boolean>;
  const positional: string[] = [];
  const booleanFlags = new Set(["json", "force", "help", "overwrite", "include-machines", "shared", "adopt"]);
  const known = new Set(["json", "force", "help", "overwrite", "include-machines", "shared", "adopt", "store", "config-dir", "state-dir", "machine", "config", "skills", "private", "digest"]);
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i]!;
    if (!value.startsWith("--")) { positional.push(value); continue; }
    const eq = value.indexOf("=");
    const rawKey = value.slice(2, eq < 0 ? undefined : eq);
    const inline = eq < 0 ? undefined : value.slice(eq + 1);
    const key = rawKey!;
    if (!known.has(key)) throw new CliArgumentError(`unknown option: --${key}`);
    if (booleanFlags.has(key)) {
      if (inline !== undefined && inline !== "true" && inline !== "false") throw new CliArgumentError(`--${key} expects true or false`);
      options[key] = inline === undefined ? true : inline === "true";
    } else {
      const next = inline ?? argv[++i];
      if (next === undefined || next.startsWith("--")) throw new CliArgumentError(`missing value for --${key}`);
      options[key] = next;
    }
  }
  return { command: positional.shift() ?? "help", positional, options };
};

const value = (args: Args, key: string, fallback: string): string => {
  const candidate = args.options[key];
  return typeof candidate === "string" ? candidate : fallback;
};
const jsonMode = (args: Args): boolean => args.options["json"] === true;
const print = (args: Args, result: unknown): void => {
  if (jsonMode(args)) process.stdout.write(canonicalJsonString(result));
  else if (typeof result === "string") process.stdout.write(`${result}\n`);
  else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
};

const context = async (args: Args): Promise<EngineContext> => {
  const home = process.env["HOME"] ?? process.env["USERPROFILE"] ?? process.cwd();
  const storeRoot = path.resolve(value(args, "store", path.join(home, ".trousse", "store")));
  const stateDir = path.resolve(value(args, "state-dir", path.join(home, ".trousse", "state")));
  const machineId = value(args, "machine", "default");
  if (!ID_PATTERN.test(machineId)) throw new CliArgumentError("invalid machine id");
  const configDir = path.resolve(value(args, "config-dir", home));
  const machineFile = path.join(stateDir, "machine.json");
  let machineExists = false;
  try {
    await fs.access(machineFile);
    machineExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const targets = machineExists && !["init", "discover"].includes(args.command)
    ? undefined
    : machineExists
      ? Object.entries(decodeMachineLocalConfig(JSON.parse(await fs.readFile(machineFile, "utf8")) as unknown).targets).map(([id, target]) => ({ id, ...target }))
      : (await discoverTargets({ homeDir: configDir })).map((target) => ({ ...target, config: target.config }));
  return { storeRoot, stateDir, machineId, targets, machineConfigPath: machineFile };
};

const init = async (ctx: EngineContext): Promise<unknown> => {
  const storeGuard = await containRoot(ctx.storeRoot);
  const stateGuard = await containRoot(ctx.stateDir);
  for (const target of [path.join(ctx.storeRoot, "shared", "skills"), path.join(ctx.storeRoot, "machines", ctx.machineId, "skills"), path.join(ctx.storeRoot, "shared", "config.json"), path.join(ctx.storeRoot, "machines", ctx.machineId, "config.json"), path.join(ctx.storeRoot, "trousse.json")]) await storeGuard.assertContained(target);
  for (const target of [ctx.stateDir, path.join(ctx.stateDir, "machine.json")]) await stateGuard.assertContained(target);
  const manifestPaths = [path.join(ctx.storeRoot, "shared", "config.json"), path.join(ctx.storeRoot, "machines", ctx.machineId, "config.json")];
  for (const manifestPath of manifestPaths) {
    try { decodeScopeManifest(JSON.parse(await fs.readFile(manifestPath, "utf8")) as unknown); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const targets = ctx.targets ?? [];
  const machine = {
    machine: ctx.machineId,
    sync: { mode: "folder", storePath: ctx.storeRoot },
    targets: Object.fromEntries(targets.map((target) => [target.id, { adapter: target.adapter ?? target.id, config: target.config, skills: target.skills }])),
  };
  const metadataPath = path.join(ctx.storeRoot, "trousse.json");
  let metadataMissing = false;
  try { decodeStoreMeta(JSON.parse(await fs.readFile(metadataPath, "utf8")) as unknown); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; metadataMissing = true; }
  const machinePath = path.join(ctx.stateDir, "machine.json");
  const checkTree = async (root: string, relatives: readonly string[]): Promise<void> => {
    try {
      const rootStat = await fs.lstat(root);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new CliArgumentError(`init destination is not a directory: ${root}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const rel of relatives) {
      let current = root;
      for (const part of rel.split("/").filter(Boolean)) {
        current = path.join(current, part);
        try {
          const stat = await fs.lstat(current);
          if (!stat.isDirectory() || stat.isSymbolicLink()) throw new CliArgumentError(`init destination is not a directory: ${current}`);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
          throw error;
        }
      }
    }
  };
  await checkTree(storeGuard.root, ["shared/skills", `machines/${ctx.machineId}/skills`]);
  await checkTree(stateGuard.root, []);
  let machineMissing = false;
  try { decodeMachineLocalConfig(JSON.parse(await fs.readFile(machinePath, "utf8")) as unknown); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; machineMissing = true; }
  decodeMachineLocalConfig(machine);
  for (const manifestPath of manifestPaths) await storeGuard.assertContained(manifestPath);
  await storeGuard.assertContained(metadataPath);
  await stateGuard.assertContained(machinePath);
  await fs.mkdir(path.join(ctx.storeRoot, "shared", "skills"), { recursive: true });
  await fs.mkdir(path.join(ctx.storeRoot, "machines", ctx.machineId, "skills"), { recursive: true });
  await fs.mkdir(ctx.stateDir, { recursive: true });
  for (const manifestPath of manifestPaths) {
    try { await fs.access(manifestPath); } catch { await atomicWriteFile(manifestPath, "{}\n", 0o600); }
  }
  if (metadataMissing) await atomicWriteFile(metadataPath, canonicalJsonString({ version: 1, storeId: randomUUID(), createdAt: new Date().toISOString() }), 0o600);
  if (machineMissing) await atomicWriteFile(machinePath, canonicalJsonString(machine), 0o600);
  return { storeRoot: ctx.storeRoot, stateDir: ctx.stateDir, machineId: ctx.machineId, targets: targets.length };
};

const helpText = `Trousse — manage skills and MCPs across harnesses

Commands: init, discover, adopt, remap, effective, plan, apply, status, rollback, doctor, verify, export, import, import-fleet
Global options: --store PATH --config-dir PATH --state-dir PATH --machine ID --json
`;

const run = async (args: Args): Promise<void> => {
  if (args.command === "help" || args.options["help"] === true) { print(args, helpText.trimEnd()); return; }
  const ctx = await context(args);
  switch (args.command) {
    case "init": print(args, await init(ctx)); return;
    case "discover": print(args, ctx.targets ?? []); return;
    case "adopt": print(args, await adoptItems(ctx, { ids: args.positional, scope: args.options["shared"] ? "shared" : "machine" })); return;
    case "remap": {
      const targetId = args.positional[0];
      if (!targetId) throw new Error("usage: remap TARGET [--config PATH] [--skills PATH]");
      const nextPaths: { config?: string; skills?: string } = {};
      if (typeof args.options["config"] === "string") nextPaths.config = args.options["config"];
      if (typeof args.options["skills"] === "string") nextPaths.skills = args.options["skills"];
      await remapTarget(ctx, targetId, nextPaths);
      print(args, { targetId, remapped: true }); return;
    }
    case "effective": print(args, await resolveScope(ctx.storeRoot, ctx.machineId)); return;
    case "plan": print(args, await planMachine(ctx)); return;
    case "apply": print(args, await applyPlan(ctx, { expectedPlanDigest: typeof args.options["digest"] === "string" ? args.options["digest"] : undefined, force: args.options["force"] === true })); return;
    case "status": print(args, await planMachine(ctx)); return;
    case "rollback": {
      const applicationId = args.positional[0];
      if (!applicationId) throw new Error("usage: rollback APPLICATION_ID");
      await rollbackApplication(ctx, applicationId); print(args, { applicationId, rolledBack: true }); return;
    }
    case "doctor": print(args, await runDoctor(ctx)); return;
    case "verify": {
      const results = await runVerify(ctx); print(args, results);
      if (results.some((result) => result.status === "failed")) process.exitCode = 1;
      return;
    }
    case "export": {
      const output = args.positional[0]; if (!output) throw new Error("usage: export OUTPUT.trousse");
      print(args, await exportBundle(ctx.storeRoot, output, { includeMachines: args.options["include-machines"] !== false })); return;
    }
    case "import": {
      const input = args.positional[0]; if (!input) throw new Error("usage: import INPUT.trousse");
      print(args, await importBundle(ctx.storeRoot, input, { overwrite: args.options["overwrite"] === true })); return;
    }
    case "import-fleet": {
      const source = args.positional[0]; if (!source) throw new Error("usage: import-fleet FLEET_REPO [--private DIR]");
      print(args, await importFromFleet(source, ctx.storeRoot, { privateDir: typeof args.options["private"] === "string" ? args.options["private"] : undefined, machineId: ctx.machineId })); return;
    }
    default: throw new Error(`unknown command: ${args.command}`);
  }
};

try {
  const args = parseArgs(process.argv.slice(2));
  const count = args.positional.length;
  const minMax: Record<string, [number, number]> = { help: [0, 0], init: [0, 0], discover: [0, 0], adopt: [0, Number.MAX_SAFE_INTEGER], remap: [1, 1], effective: [0, 0], plan: [0, 0], apply: [0, 0], status: [0, 0], rollback: [1, 1], doctor: [0, 0], verify: [0, 0], export: [1, 1], import: [1, 1], "import-fleet": [1, 1] };
  const range = minMax[args.command];
  if (!range) throw new CliArgumentError(`unknown command: ${args.command}`);
  const allowedOptions: Record<string, readonly string[]> = {
    help: ["json", "help"], init: ["store", "config-dir", "state-dir", "machine", "json", "help"], discover: ["config-dir", "json", "help"],
    adopt: ["store", "config-dir", "state-dir", "machine", "shared", "json", "help"], remap: ["state-dir", "machine", "config", "skills", "json", "help"],
    effective: ["store", "machine", "json", "help"], plan: ["store", "state-dir", "machine", "json", "help"], apply: ["store", "state-dir", "machine", "digest", "force", "json", "help"],
    status: ["store", "state-dir", "machine", "json", "help"], rollback: ["state-dir", "machine", "json", "help"], doctor: ["store", "state-dir", "machine", "json", "help"], verify: ["state-dir", "machine", "json", "help"],
    export: ["store", "include-machines", "json", "help"], import: ["store", "overwrite", "json", "help"], "import-fleet": ["store", "machine", "private", "json", "help"],
  };
  const allowed = new Set(["store", "config-dir", "state-dir", "machine", ...(allowedOptions[args.command] ?? [])]);
  for (const key of Object.keys(args.options)) if (!allowed.has(key)) throw new CliArgumentError(`option --${key} is not valid for ${args.command}`);
  if (count < range[0] || count > range[1]) throw new CliArgumentError(`unexpected positional argument for ${args.command}`);
  await run(args);
} catch (error) {
  const tagged = error as { _tag?: string; message?: string; conflicts?: readonly string[] };
  const code = (error as { exitCode?: number }).exitCode ?? (tagged._tag === "ValidationError" || tagged._tag === "ConflictError" || tagged._tag === "SyncConflictError" || tagged._tag === "AuthRequiredError" || tagged._tag === "AdapterParseError" || tagged._tag === "LockError" ? 2 : 1);
  const payload = { error: tagged._tag ?? "Error", message: tagged.message ?? String(error), conflicts: tagged.conflicts };
  const jsonRequested = process.argv.slice(2).some((arg) => arg === "--json" || arg === "--json=true");
  if (jsonRequested) process.stderr.write(`${canonicalJsonString(payload)}`);
  else process.stderr.write(`trousse: ${payload.message}\n`);
  process.exitCode = code;
}
