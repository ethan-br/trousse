#!/usr/bin/env bun
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  adoptItems, applyPlan, atomicWriteFile, canonicalJsonString, discoverTargets, exportBundle,
  importBundle, importFromFleet, planMachine, remapTarget, rollbackApplication, runDoctor, runVerify,
  resolveScope, decodeMachineLocalConfig, decodeStoreMeta, type AdapterTarget, type EngineContext,
} from "@trousse/core";

interface Args { readonly command: string; readonly positional: readonly string[]; readonly options: Readonly<Record<string, string | boolean>>; }

const parseArgs = (argv: readonly string[]): Args => {
  const options: Record<string, string | boolean> = Object.create(null) as Record<string, string | boolean>;
  const positional: string[] = [];
  const booleanFlags = new Set(["json", "force", "help", "overwrite", "include-machines"]);
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i]!;
    if (!value.startsWith("--")) { positional.push(value); continue; }
    const [rawKey, inline] = value.slice(2).split("=", 2);
    const key = rawKey!;
    if (booleanFlags.has(key)) options[key] = inline === undefined ? true : inline === "true";
    else {
      const next = inline ?? argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`missing value for --${key}`);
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
  const configDir = path.resolve(value(args, "config-dir", home));
  const machineFile = path.join(stateDir, "machine.json");
  let targets: readonly AdapterTarget[] | undefined;
  try {
    const decoded = decodeMachineLocalConfig(JSON.parse(await fs.readFile(machineFile, "utf8")) as unknown);
    targets = Object.entries(decoded.targets).map(([id, target]) => ({ id, ...target }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (targets === undefined) targets = (await discoverTargets({ homeDir: configDir })).map((target) => ({ ...target, config: target.config }));
  return { storeRoot, stateDir, machineId, targets };
};

const init = async (ctx: EngineContext): Promise<unknown> => {
  await fs.mkdir(path.join(ctx.storeRoot, "shared", "skills"), { recursive: true });
  await fs.mkdir(path.join(ctx.storeRoot, "machines", ctx.machineId, "skills"), { recursive: true });
  await fs.mkdir(ctx.stateDir, { recursive: true });
  for (const manifestPath of [path.join(ctx.storeRoot, "shared", "config.json"), path.join(ctx.storeRoot, "machines", ctx.machineId, "config.json")]) {
    try { await fs.access(manifestPath); }
    catch { await atomicWriteFile(manifestPath, "{}\n", 0o600); }
  }
  const targets = ctx.targets ?? [];
  const machine = {
    machine: ctx.machineId,
    sync: { mode: "folder", storePath: ctx.storeRoot },
    targets: Object.fromEntries(targets.map((target) => [target.id, { adapter: target.adapter ?? target.id, config: target.config, skills: target.skills }])),
  };
  const metadataPath = path.join(ctx.storeRoot, "trousse.json");
  try { decodeStoreMeta(JSON.parse(await fs.readFile(metadataPath, "utf8")) as unknown); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await atomicWriteFile(metadataPath, canonicalJsonString({ version: 1, storeId: randomUUID(), createdAt: new Date().toISOString() }), 0o600);
  }
  const machinePath = path.join(ctx.stateDir, "machine.json");
  try { decodeMachineLocalConfig(JSON.parse(await fs.readFile(machinePath, "utf8")) as unknown); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await atomicWriteFile(machinePath, canonicalJsonString(machine), 0o600);
  }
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
      await remapTarget(ctx, targetId, { config: typeof args.options["config"] === "string" ? args.options["config"] : undefined, skills: typeof args.options["skills"] === "string" ? args.options["skills"] : undefined });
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
    case "verify": print(args, await runVerify(ctx)); return;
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
  await run(args);
} catch (error) {
  const tagged = error as { _tag?: string; message?: string; conflicts?: readonly string[] };
  const code = tagged._tag === "ValidationError" || tagged._tag === "ConflictError" || tagged._tag === "SyncConflictError" || tagged._tag === "AuthRequiredError" || tagged._tag === "AdapterParseError" || tagged._tag === "LockError" ? 2 : 1;
  const payload = { error: tagged._tag ?? "Error", message: tagged.message ?? String(error), conflicts: tagged.conflicts };
  if (process.argv.includes("--json")) process.stderr.write(`${canonicalJsonString(payload)}`);
  else process.stderr.write(`trousse: ${payload.message}\n`);
  process.exitCode = code;
}
