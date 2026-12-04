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

function staleIdentity(owner: LockOwner | undefined, fallbackMtimeMs: number | undefined): string {
  if (owner?.token) return owner.token.replace(/[^a-zA-Z0-9_-]/g, "");
  return `mtime-${Math.trunc(fallbackMtimeMs ?? 0)}`;
}

async function inspectLock(
  path: string,
  staleMs: number,
): Promise<{ stale: boolean; owner?: LockOwner; mtimeMs?: number }> {
  const owner = await readOwner(path);
  if (owner) {
    if (owner.host === hostname() && owner.pid !== process.pid && !processIsAlive(owner.pid)) {
      return { stale: true, owner };
    }
    return { stale: Date.now() - owner.createdAt > staleMs, owner };
  }
  try {
    // The owner creates the file before writing to it, so judge an empty file by its age.
    const mtimeMs = (await stat(path)).mtimeMs;
    return { stale: Date.now() - mtimeMs > staleMs, mtimeMs };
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
 * Serializes stale-lock recovery behind an exclusive sidecar keyed by the
 * stale lock's exact identity (`${path}.reclaim.${staleId}`). Because each
 * stale lock gets its own O_EXCL sidecar, two waiters seeing the same stale
 * lock cannot both remove a live replacement, and recovering an abandoned
 * `.reclaim.<staleId>` file is itself serialized behind a unique
 * `.reclaim.<staleId>.<reclaimId>` sidecar.
 */
async function tryReclaimStaleLock(
  path: string,
  judged: { owner?: LockOwner; mtimeMs?: number },
  staleMs: number,
  nextOwner: LockOwner,
): Promise<(() => Promise<void>) | undefined> {
  const staleId = staleIdentity(judged.owner, judged.mtimeMs);
  const reclaimPath = `${path}.reclaim.${staleId}`;
  const reclaimOwner: LockOwner = { token: randomUUID(), pid: process.pid, host: hostname(), createdAt: Date.now() };
  let activeReclaimPath = reclaimPath;
  let secondaryReclaimPath: string | undefined;

  if (!(await createLockFile(reclaimPath, reclaimOwner))) {
    // Another process already claimed recovery for this stale lock. Only step
    // in once that reclaimer is itself stale (dead PID or older than staleMs),
    // serialized behind a sidecar keyed to the crashed reclaimer's identity.
    const reclaimState = await inspectLock(reclaimPath, staleMs);
    if (!reclaimState.stale) return undefined;
    const crashedReclaimId = staleIdentity(reclaimState.owner, reclaimState.mtimeMs);
    secondaryReclaimPath = `${reclaimPath}.${crashedReclaimId}`;
    if (!(await createLockFile(secondaryReclaimPath, reclaimOwner))) {
      // If a secondary reclaimer also crashed, clear it once stale so recovery can proceed on retry.
      const secondaryState = await inspectLock(secondaryReclaimPath, staleMs);
      if (secondaryState.stale) {
        await rm(secondaryReclaimPath, { force: true, maxRetries: 5, retryDelay: 20 }).catch(() => undefined);
      }
      return undefined;
    }
    activeReclaimPath = secondaryReclaimPath;
    // Re-verify the primary reclaim file still belongs to the crashed reclaimer.
    const recheckedReclaim = await inspectLock(reclaimPath, staleMs);
    if (!recheckedReclaim.stale || staleIdentity(recheckedReclaim.owner, recheckedReclaim.mtimeMs) !== crashedReclaimId) {
      await releaseLock(secondaryReclaimPath, reclaimOwner.token).catch(() => undefined);
      return undefined;
    }
  }

  try {
    const rechecked = await inspectLock(path, staleMs);
    if (!rechecked.stale || staleIdentity(rechecked.owner, rechecked.mtimeMs) !== staleId) {
      return undefined;
    }
    await rm(path, { force: true, maxRetries: 5, retryDelay: 20 });
    if (secondaryReclaimPath) {
      await rm(reclaimPath, { force: true, maxRetries: 5, retryDelay: 20 }).catch(() => undefined);
    }
    if (await createLockFile(path, nextOwner)) {
      return () => releaseLock(path, nextOwner.token);
    }
    return undefined;
  } finally {
    await releaseLock(activeReclaimPath, reclaimOwner.token).catch(() => undefined);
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
      const reclaimed = await tryReclaimStaleLock(path, current, staleMs, owner);
      if (reclaimed) return reclaimed;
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
