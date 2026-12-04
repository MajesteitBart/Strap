import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { CliError } from "../errors.js";

export type FileLockOptions = {
  /** How long to wait for another holder before giving up. */
  timeoutMs?: number;
  /** A lock older than this, or held by a process that no longer exists, is broken. */
  staleMs?: number;
  /** First retry delay; later retries back off with jitter up to 500ms. */
  retryMs?: number;
  timeoutMessage?: string;
};

type LockOwner = { token: string; pid: number; host: string; createdAt: number };

const delay = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

export function isErrnoCode(error: unknown, ...codes: string[]): boolean {
  return typeof error === "object" && error !== null && codes.includes((error as NodeJS.ErrnoException).code ?? "");
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoCode(error, "EPERM");
  }
}

async function readOwner(path: string): Promise<LockOwner | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Partial<LockOwner>;
    if (
      typeof value.token === "string" &&
      typeof value.pid === "number" &&
      typeof value.host === "string" &&
      typeof value.createdAt === "number"
    ) {
      return value as LockOwner;
    }
  } catch {
    // Missing, unreadable, or still being written by its owner.
  }
  return undefined;
}

async function inspectLock(path: string, staleMs: number): Promise<{ stale: boolean; owner?: LockOwner }> {
  const owner = await readOwner(path);
  if (owner) {
    if (owner.host === hostname() && owner.pid !== process.pid && !processIsAlive(owner.pid)) {
      return { stale: true, owner };
    }
    return { stale: Date.now() - owner.createdAt > staleMs, owner };
  }
  try {
    // The owner creates the file before writing to it, so judge an empty file by its age.
    return { stale: Date.now() - (await stat(path)).mtimeMs > staleMs };
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return { stale: false };
    throw error;
  }
}

async function createLockFile(path: string, owner: LockOwner): Promise<boolean> {
  try {
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(owner));
    } finally {
      await handle.close();
    }
    return true;
  } catch (error) {
    // Windows reports EPERM while a deleted lock file is still closing.
    const contended = isErrnoCode(error, "EEXIST") || (process.platform === "win32" && isErrnoCode(error, "EPERM", "EACCES", "EBUSY"));
    if (contended) return false;
    throw error;
  }
}

/**
 * Serializes stale-lock recovery behind an exclusive `.reclaim` sidecar so two
 * waiters can never both judge the same lock stale and move a live replacement
 * aside. Returns a release function when this process reclaimed and acquired
 * `path` directly.
 */
async function tryReclaimStaleLock(
  path: string,
  judged: LockOwner | undefined,
  staleMs: number,
  nextOwner: LockOwner,
): Promise<(() => Promise<void>) | undefined> {
  const reclaimPath = `${path}.reclaim`;
  const reclaimOwner: LockOwner = { token: randomUUID(), pid: process.pid, host: hostname(), createdAt: Date.now() };
  let claimedReclaim = await createLockFile(reclaimPath, reclaimOwner);
  if (!claimedReclaim) {
    // Only clear a crashed reclaim lock; otherwise let the current reclaimer finish.
    const reclaimState = await inspectLock(reclaimPath, Math.min(staleMs, 10_000));
    if (!reclaimState.stale) return undefined;
    await rm(reclaimPath, { force: true }).catch(() => undefined);
    claimedReclaim = await createLockFile(reclaimPath, reclaimOwner);
    if (!claimedReclaim) return undefined;
  }
  try {
    const rechecked = await inspectLock(path, staleMs);
    if (!rechecked.stale) return undefined;
    if (judged && rechecked.owner && rechecked.owner.token !== judged.token) return undefined;
    await rm(path, { force: true, maxRetries: 5, retryDelay: 20 });
    if (await createLockFile(path, nextOwner)) {
      return () => releaseLock(path, nextOwner.token);
    }
    return undefined;
  } finally {
    await releaseLock(reclaimPath, reclaimOwner.token).catch(() => undefined);
  }
}

async function releaseLock(path: string, token: string): Promise<void> {
  const owner = await readOwner(path);
  if (owner?.token !== token) return;
  await rm(path, { force: true, maxRetries: 5, retryDelay: 20 });
}

/**
 * Acquires an exclusive cross-process lock by creating `path` with O_EXCL.
 * Returns the release function. The lock records its owner so a crashed
 * holder can be detected and its lock broken.
 */
export async function acquireFileLock(path: string, options: FileLockOptions = {}): Promise<() => Promise<void>> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const staleMs = options.staleMs ?? 30_000;
  const retryMs = options.retryMs ?? 25;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const started = Date.now();
  for (let attempt = 0; ; attempt += 1) {
    const owner: LockOwner = { token: randomUUID(), pid: process.pid, host: hostname(), createdAt: Date.now() };
    if (await createLockFile(path, owner)) {
      return () => releaseLock(path, owner.token);
    }
    const current = await inspectLock(path, staleMs);
    if (current.stale) {
      const reclaimed = await tryReclaimStaleLock(path, current.owner, staleMs, owner);
      if (reclaimed) return reclaimed;
      continue;
    }
    if (Date.now() - started >= timeoutMs) {
      throw new CliError(options.timeoutMessage ?? "Timed out waiting for another Strap process. Try again.");
    }
    const backoff = Math.min(retryMs * 2 ** Math.min(attempt, 5), 500);
    await delay(backoff / 2 + Math.random() * (backoff / 2));
  }
}

export async function withFileLock<T>(path: string, task: () => Promise<T>, options: FileLockOptions = {}): Promise<T> {
  const release = await acquireFileLock(path, options);
  try {
    return await task();
  } finally {
    await release();
  }
}
