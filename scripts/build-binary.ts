import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const stubPath = path.join(root, "packages/daemon/src/embedded-web.generated.ts");
const stub = "export const EMBEDDED_WEB_ASSETS: Readonly<Record<string, { readonly contentType: string; readonly base64: string; readonly cacheControl: string }>> = {};\n";

const run = async (args: readonly string[]): Promise<void> => {
  const child = Bun.spawn([...args], { cwd: root, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  const code = await child.exited;
  if (code !== 0) throw new Error(`${args.join(" ")} exited with code ${code}`);
};

const takeValue = (argv: readonly string[], index: number, name: string): string => {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
};

const compileArgs = (argv: readonly string[]): { args: string[]; outfile: string } => {
  const args = ["build", "--compile", "packages/cli/src/index.ts"];
  let outfile = "dist/trousse";
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--") continue;
    if (arg === "--target") {
      const value = takeValue(argv, index, "--target");
      if (!value) throw new Error("--target requires a value");
      args.push("--target", value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--target=")) {
      const value = arg.slice("--target=".length);
      if (!value) throw new Error("--target requires a value");
      args.push("--target", value);
      continue;
    }
    if (arg === "--outfile") {
      outfile = takeValue(argv, index, "--outfile");
      if (!outfile) throw new Error("--outfile requires a value");
      index += 1;
      continue;
    }
    if (arg.startsWith("--outfile=")) {
      outfile = arg.slice("--outfile=".length);
      if (!outfile) throw new Error("--outfile requires a value");
      continue;
    }
    throw new Error(`unsupported argument: ${arg}`);
  }
  args.push("--outfile", outfile);
  return { args, outfile };
};

const resetEmbeddedWeb = async (): Promise<void> => {
  try {
    const child = Bun.spawn([process.execPath, path.join(root, "scripts/embed-web.ts"), "--reset"], {
      cwd: root,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
    });
    if (await child.exited === 0 && await readFile(stubPath, "utf8") === stub) return;
  } catch {
    // The direct write below restores the committed stub when the reset script cannot.
  }
  await writeFile(stubPath, stub);
};

const { args, outfile } = compileArgs(Bun.argv.slice(2));
const resolvedOutfile = path.resolve(root, outfile);
try {
  await run([process.execPath, "run", "build:web"]);
  await run([process.execPath, "run", "embed:web"]);
  await mkdir(path.dirname(resolvedOutfile), { recursive: true });
  await run([process.execPath, ...args]);
} finally {
  await resetEmbeddedWeb();
}
