import { promises as fs } from "node:fs";
import path from "node:path";
import { ValidationError } from "./errors";
import { decodeScopeManifest } from "./schema";
import { atomicWriteFile, canonicalJsonString, containRoot, isPortableRelativePath, sha256Hex } from "./storage";

interface BundleFile { readonly path: string; readonly data: string; readonly sha256: string; }
interface BundlePayload { readonly version: 1; readonly files: readonly BundleFile[]; }
interface BundleDocument extends BundlePayload { readonly integrity: string; }

const walk = async (root: string, relative = ""): Promise<BundleFile[]> => {
  const result: BundleFile[] = [];
  let names: string[];
  try { names = await fs.readdir(path.join(root, relative)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return result; throw error; }
  for (const name of names.sort()) {
    const child = path.posix.join(relative.split(path.sep).join("/"), name);
    if (!isPortableRelativePath(child)) throw new ValidationError({ message: `non-portable path in store: ${child}` });
    const file = path.join(root, relative, name);
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) throw new ValidationError({ message: `bundle cannot include symbolic links: ${child}` });
    if (stat.isDirectory()) result.push(...await walk(root, path.join(relative, name)));
    else if (stat.isFile()) {
      const data = await fs.readFile(file);
      result.push({ path: child, data: data.toString("base64"), sha256: sha256Hex(data) });
    }
  }
  return result;
};

const payloadHash = (payload: BundlePayload): string => sha256Hex(canonicalJsonString(payload));

export const exportBundle = async (
  storeRoot: string,
  outputPath: string,
  options: { readonly includeMachines?: boolean } = {},
): Promise<{ path: string; files: number; integrity: string }> => {
  const guard = await containRoot(storeRoot);
  const files = await walk(guard.root);
  const selected = files
    .filter((file) => file.path.startsWith("shared/") || (options.includeMachines !== false && file.path.startsWith("machines/")))
    // Manifests are re-serialized from the decoded shape so removed fields
    // (such as legacy MCP entries and their credentials) never leave the store.
    .map((file) => {
      if (file.path !== "shared/config.json" && !/^machines\/[^/]+\/config\.json$/.test(file.path)) return file;
      const manifest = decodeScopeManifest(JSON.parse(Buffer.from(file.data, "base64").toString("utf8")) as unknown);
      const data = Buffer.from(canonicalJsonString(manifest));
      return { ...file, data: data.toString("base64"), sha256: sha256Hex(data) };
    });
  const payload: BundlePayload = { version: 1, files: selected };
  const integrity = payloadHash(payload);
  const document: BundleDocument = { ...payload, integrity };
  await atomicWriteFile(outputPath, canonicalJsonString(document), 0o600);
  return { path: outputPath, files: selected.length, integrity };
};

const decodeBundle = (input: unknown): BundleDocument => {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new ValidationError({ message: "invalid bundle document" });
  const root = input as Record<string, unknown>;
  if (Object.keys(root).sort().join(",") !== "files,integrity,version" || root["version"] !== 1 || typeof root["integrity"] !== "string" || !Array.isArray(root["files"])) throw new ValidationError({ message: "invalid bundle document shape" });
  const files: BundleFile[] = [];
  const paths = new Set<string>();
  const folded = new Set<string>();
  for (const raw of root["files"]) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError({ message: "invalid bundle file entry" });
    const entry = raw as Record<string, unknown>;
    if (Object.keys(entry).sort().join(",") !== "data,path,sha256" || typeof entry["path"] !== "string" || typeof entry["data"] !== "string" || typeof entry["sha256"] !== "string") throw new ValidationError({ message: "invalid bundle file entry" });
    if (!isPortableRelativePath(entry["path"]) || !(entry["path"].startsWith("shared/") || entry["path"].startsWith("machines/"))) throw new ValidationError({ message: `bundle path is not portable: ${entry["path"]}` });
    const normalized = entry["path"].toLowerCase();
    if (folded.has(normalized)) throw new ValidationError({ message: `duplicate bundle path: ${entry["path"]}` });
    const segments = normalized.split("/");
    for (let index = 1; index < segments.length; index++) {
      const ancestor = segments.slice(0, index).join("/");
      if (folded.has(ancestor)) throw new ValidationError({ message: `bundle file/ancestor collision: ${entry["path"]}` });
    }
    if ([...folded].some((prior) => prior.startsWith(`${normalized}/`))) throw new ValidationError({ message: `bundle file/ancestor collision: ${entry["path"]}` });
    folded.add(normalized);
    paths.add(entry["path"]);
    if (!/^[0-9a-f]{64}$/.test(entry["sha256"])) throw new ValidationError({ message: "invalid file digest" });
    const data = Buffer.from(entry["data"], "base64");
    if (data.toString("base64") !== entry["data"] || sha256Hex(data) !== entry["sha256"]) throw new ValidationError({ message: `bundle file integrity mismatch: ${entry["path"]}` });
    files.push({ path: entry["path"], data: entry["data"], sha256: entry["sha256"] });
  }
  const payload: BundlePayload = { version: 1, files };
  if (payloadHash(payload) !== root["integrity"]) throw new ValidationError({ message: "bundle integrity mismatch" });
  return { ...payload, integrity: root["integrity"] };
};

export const importBundle = async (
  storeRoot: string,
  bundlePath: string,
  options: { readonly overwrite?: boolean } = {},
): Promise<{ imported: number }> => {
  const raw: unknown = JSON.parse(await fs.readFile(bundlePath, "utf8"));
  const bundle = decodeBundle(raw);
  // Validate every manifest before creating the destination or writing files.
  for (const entry of bundle.files) if (entry.path === "shared/config.json" || /^machines\/[^/]+\/config\.json$/.test(entry.path)) decodeScopeManifest(JSON.parse(Buffer.from(entry.data, "base64").toString("utf8")) as unknown);
  const guard = await containRoot(storeRoot);
  for (const entry of bundle.files) {
    const output = path.join(guard.root, ...entry.path.split("/"));
    await guard.assertContained(output);
    if (!options.overwrite) {
      try { await fs.access(output); throw new ValidationError({ message: `bundle target already exists: ${entry.path}` }); }
      catch (error) { if (error instanceof ValidationError) throw error; if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
  for (const entry of bundle.files) await atomicWriteFile(path.join(guard.root, ...entry.path.split("/")), Buffer.from(entry.data, "base64"), 0o600);
  return { imported: bundle.files.length };
};
