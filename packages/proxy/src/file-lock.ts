import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { StorageError } from "@trousse/core";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_RECLAIM_DEPTH = 4;

export interface FileLockHandle {
  readonly path: string;
  readonly token: string;
  release(): Promise<void>;
}

export interface FileLockOptions {
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
}

const createAtomicExclusiveFile = async (targetPath: string, payload: string): Promise<void> => {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  let tmpCreated = false;
  try {
    handle = await fs.open(tmpPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    tmpCreated = true;
    await handle.writeFile(payload, "utf8");
    await handle.close();
    handle = undefined;
    try {
      await fs.link(tmpPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") throw error;
      if (["EXDEV", "ENOTSUP", "ENOSYS", "EPERM", "EACCES"].includes(code ?? "")) {
        throw new StorageError({ message: "Atomic file locking requires filesystem hard-link support", path: targetPath, cause: error });
      }
      throw error;
    }
  } finally {
    await handle?.close().catch(() => {});
    if (tmpCreated) await fs.rm(tmpPath, { force: true }).catch(() => {});
  }
};

const isPidDead = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
};

const isDeadOwnerLock = (raw: string): boolean => {
  if (!raw.trim()) return false;
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return isPidDead(parsed.pid);
    }
  } catch {
    return false;
  }
  return false;
};

const releaseOwnedFile = async (filePath: string, token: string): Promise<void> => {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as { token?: unknown };
    if (parsed.token !== token) return;
    await fs.unlink(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }
};

const guardPathFor = (rootLockPath: string, raw: string, depth: number): string => {
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return `${rootLockPath}.r${depth}-${digest}`;
};

const tryReclaimStaleFile = async (rootLockPath: string, targetPath: string, depth: number): Promise<boolean> => {
  let raw: string;
  try {
    raw = await fs.readFile(targetPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    return false;
  }
  if (!isDeadOwnerLock(raw)) return false;

  const guardPath = guardPathFor(rootLockPath, raw, depth);
  const guardToken = randomBytes(16).toString("hex");
  const guardPayload = JSON.stringify({ pid: process.pid, token: guardToken, createdAt: Date.now() });

  try {
    await createAtomicExclusiveFile(guardPath, guardPayload);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
    if (depth < MAX_RECLAIM_DEPTH) {
      await tryReclaimStaleFile(rootLockPath, guardPath, depth + 1);
    }
    return false;
  }

  try {
    let currentRaw: string;
    try {
      currentRaw = await fs.readFile(targetPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      return false;
    }
    if (currentRaw !== raw || !isDeadOwnerLock(currentRaw)) return false;
    try {
      await fs.unlink(targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return true;
  } finally {
    await releaseOwnedFile(guardPath, guardToken).catch(() => {});
  }
};

export const acquireFileLock = async (lockPath: string, options: FileLockOptions = {}): Promise<FileLockHandle> => {
  const resolved = path.resolve(lockPath);
  const maxAttempts = options.maxAttempts ?? 200;
  const retryDelayMs = options.retryDelayMs ?? 25;
  await fs.mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const realDir = await fs.realpath(path.dirname(resolved));
  const absolute = path.join(realDir, path.basename(resolved));

  for (let attempt = 0; ; attempt++) {
    const token = randomBytes(16).toString("hex");
    const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() });
    try {
      await createAtomicExclusiveFile(absolute, payload);
      let released = false;
      return {
        path: absolute,
        token,
        release: async () => {
          if (released) return;
          released = true;
          await releaseOwnedFile(absolute, token);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const reclaimed = await tryReclaimStaleFile(absolute, absolute, 0);
      if (reclaimed) continue;
      if (attempt >= maxAttempts) throw error;
      await delay(retryDelayMs);
    }
  }
};

export const withFileLock = async <T>(lockPath: string, fn: () => Promise<T>, options?: FileLockOptions): Promise<T> => {
  const handle = await acquireFileLock(lockPath, options);
  try {
    return await fn();
  } finally {
    await handle.release();
  }
};
