import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const STALE_EMPTY_MS = 2_000;
const STALE_GUARD_MS = 2_000;

export interface FileLockHandle {
  readonly path: string;
  readonly token: string;
  release(): Promise<void>;
}

export interface FileLockOptions {
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
}

const createExclusiveFile = async (targetPath: string, payload: string): Promise<void> => {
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
      if (!["EXDEV", "ENOTSUP", "ENOSYS", "EPERM", "EACCES"].includes(code ?? "")) throw error;
    }
  } finally {
    await handle?.close().catch(() => {});
    if (tmpCreated) await fs.rm(tmpPath, { force: true }).catch(() => {});
  }
  const direct = await fs.open(targetPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
  try {
    await direct.writeFile(payload, "utf8");
  } finally {
    await direct.close();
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

const isStaleLock = (raw: string, mtimeMs: number, now: number, emptyMs: number): boolean => {
  if (!raw.trim()) return now - mtimeMs > emptyMs;
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return isPidDead(parsed.pid);
    }
  } catch {
    return now - mtimeMs > emptyMs;
  }
  return now - mtimeMs > emptyMs;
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

const tryReclaimStaleLock = async (lockPath: string): Promise<boolean> => {
  let raw: string;
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    [raw, stat] = await Promise.all([fs.readFile(lockPath, "utf8"), fs.stat(lockPath)]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    return false;
  }
  if (!isStaleLock(raw, stat.mtimeMs, Date.now(), STALE_EMPTY_MS)) return false;

  const fingerprint = raw.length > 0 ? raw : `empty:${stat.mtimeMs}:${stat.size}`;
  const digest = createHash("sha256").update(fingerprint).digest("hex").slice(0, 16);
  const guardPath = `${lockPath}.reclaim-${digest}`;
  const guardToken = randomBytes(16).toString("hex");
  const guardPayload = JSON.stringify({ pid: process.pid, token: guardToken, createdAt: Date.now() });

  try {
    await createExclusiveFile(guardPath, guardPayload);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
    try {
      const [guardRaw, guardStat] = await Promise.all([fs.readFile(guardPath, "utf8"), fs.stat(guardPath)]);
      if (Date.now() - guardStat.mtimeMs > STALE_GUARD_MS && isStaleLock(guardRaw, guardStat.mtimeMs, Date.now(), STALE_GUARD_MS)) {
        const parsed = JSON.parse(guardRaw) as { token?: unknown };
        if (typeof parsed.token === "string") await releaseOwnedFile(guardPath, parsed.token).catch(() => {});
        else await fs.unlink(guardPath).catch(() => {});
      }
    } catch {
      // Another reclaimer owns or just finished with the guard.
    }
    return false;
  }

  try {
    let currentRaw: string;
    let currentStat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      [currentRaw, currentStat] = await Promise.all([fs.readFile(lockPath, "utf8"), fs.stat(lockPath)]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      return false;
    }
    if (currentRaw !== raw) return false;
    if (raw.length === 0 && (currentStat.mtimeMs !== stat.mtimeMs || currentStat.size !== stat.size)) return false;
    if (!isStaleLock(currentRaw, currentStat.mtimeMs, Date.now(), STALE_EMPTY_MS)) return false;
    try {
      await fs.unlink(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return true;
  } finally {
    await releaseOwnedFile(guardPath, guardToken).catch(() => {});
  }
};

export const acquireFileLock = async (lockPath: string, options: FileLockOptions = {}): Promise<FileLockHandle> => {
  const absolute = path.resolve(lockPath);
  const maxAttempts = options.maxAttempts ?? 200;
  const retryDelayMs = options.retryDelayMs ?? 25;
  await fs.mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });

  for (let attempt = 0; ; attempt++) {
    const token = randomBytes(16).toString("hex");
    const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() });
    try {
      await createExclusiveFile(absolute, payload);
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
      const reclaimed = await tryReclaimStaleLock(absolute);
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
