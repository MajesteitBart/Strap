import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireFileLock, withFileLock } from "../src/config/lock.js";
import { useTemporaryConfig } from "./helpers/fake-strap.js";

const pause = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

async function exitedProcessId(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  assert.ok(child.pid);
  return child.pid;
}

test("allows one holder at a time", async (context) => {
  const lockPath = join(await useTemporaryConfig(context), "locks", "test.lock");
  let active = 0;
  let maximum = 0;
  await Promise.all(Array.from({ length: 6 }, () =>
    withFileLock(lockPath, async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await pause(15);
      active -= 1;
    }, { retryMs: 5 }),
  ));
  assert.equal(maximum, 1);
});

test("breaks a lock left behind by a process that exited", async (context) => {
  const lockPath = join(await useTemporaryConfig(context), "refresh.lock");
  await writeFile(lockPath, JSON.stringify({ token: "crashed", pid: await exitedProcessId(), host: hostname(), createdAt: Date.now() }));
  const started = Date.now();
  const release = await acquireFileLock(lockPath, { timeoutMs: 2_000, staleMs: 60_000 });
  assert.ok(Date.now() - started < 1_000);
  await release();
});

test("breaks a lock older than the stale limit", async (context) => {
  const lockPath = join(await useTemporaryConfig(context), "refresh.lock");
  await writeFile(lockPath, JSON.stringify({ token: "old", pid: process.pid, host: hostname(), createdAt: Date.now() - 120_000 }));
  const release = await acquireFileLock(lockPath, { timeoutMs: 2_000, staleMs: 30_000 });
  await release();
});

test("times out behind a live holder with the configured message", async (context) => {
  const lockPath = join(await useTemporaryConfig(context), "refresh.lock");
  const release = await acquireFileLock(lockPath);
  await assert.rejects(
    acquireFileLock(lockPath, { timeoutMs: 150, retryMs: 10, timeoutMessage: "busy elsewhere" }),
    /busy elsewhere/,
  );
  await release();
});

test("release leaves a lock that another holder now owns", async (context) => {
  const lockPath = join(await useTemporaryConfig(context), "refresh.lock");
  const release = await acquireFileLock(lockPath);
  const replacement = JSON.stringify({ token: "someone-else", pid: process.pid, host: hostname(), createdAt: Date.now() });
  await writeFile(lockPath, replacement);
  await release();
  assert.equal(await readFile(lockPath, "utf8"), replacement);
});

test("several concurrent waiters recovering one abandoned lock never overlap", async (context) => {
  const lockPath = join(await useTemporaryConfig(context), "stale-race.lock");
  const deadPid = await exitedProcessId();
  await writeFile(lockPath, JSON.stringify({ token: "abandoned", pid: deadPid, host: hostname(), createdAt: Date.now() }));
  let active = 0;
  let maximum = 0;
  let completed = 0;
  await Promise.all(Array.from({ length: 6 }, () =>
    withFileLock(lockPath, async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await pause(20);
      active -= 1;
      completed += 1;
    }, { timeoutMs: 5_000, staleMs: 60_000, retryMs: 5 }),
  ));
  assert.equal(maximum, 1);
  assert.equal(completed, 6);
});

test("several concurrent waiters recovering an abandoned lock and abandoned reclaim file never overlap", async (context) => {
  const lockPath = join(await useTemporaryConfig(context), "stale-reclaim-race.lock");
  const deadPid = await exitedProcessId();
  await writeFile(lockPath, JSON.stringify({ token: "abandoned-lock", pid: deadPid, host: hostname(), createdAt: Date.now() }));
  await writeFile(
    `${lockPath}.reclaim.abandoned-lock`,
    JSON.stringify({ token: "abandoned-reclaimer", pid: deadPid, host: hostname(), createdAt: Date.now() }),
  );
  let active = 0;
  let maximum = 0;
  let completed = 0;
  await Promise.all(Array.from({ length: 6 }, () =>
    withFileLock(lockPath, async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      await pause(20);
      active -= 1;
      completed += 1;
    }, { timeoutMs: 5_000, staleMs: 60_000, retryMs: 5 }),
  ));
  assert.equal(maximum, 1);
  assert.equal(completed, 6);
});

test("stale-lock recovery respects timeoutMs when a live reclaimer holds the sidecar", async (context) => {
  const lockPath = join(await useTemporaryConfig(context), "live-reclaimer.lock");
  const deadPid = await exitedProcessId();
  await writeFile(lockPath, JSON.stringify({ token: "abandoned-lock", pid: deadPid, host: hostname(), createdAt: Date.now() }));
  // Live reclaimer (current process) holds the reclaim sidecar.
  await writeFile(
    `${lockPath}.reclaim.abandoned-lock`,
    JSON.stringify({ token: "live-reclaimer", pid: process.pid, host: hostname(), createdAt: Date.now() }),
  );
  await assert.rejects(
    acquireFileLock(lockPath, { timeoutMs: 80, staleMs: 60_000, retryMs: 10, timeoutMessage: "reclaimer busy" }),
    /reclaimer busy/,
  );
});

test("recovers cleanly when both primary and secondary reclaim files were abandoned", async (context) => {
  const lockPath = join(await useTemporaryConfig(context), "double-crash.lock");
  const deadPid = await exitedProcessId();
  await writeFile(lockPath, JSON.stringify({ token: "dead-lock", pid: deadPid, host: hostname(), createdAt: Date.now() }));
  await writeFile(
    `${lockPath}.reclaim.dead-lock`,
    JSON.stringify({ token: "dead-primary", pid: deadPid, host: hostname(), createdAt: Date.now() }),
  );
  await writeFile(
    `${lockPath}.reclaim.dead-lock.dead-primary`,
    JSON.stringify({ token: "dead-secondary", pid: deadPid, host: hostname(), createdAt: Date.now() }),
  );
  const release = await acquireFileLock(lockPath, { timeoutMs: 2_000, staleMs: 60_000, retryMs: 5 });
  await release();
});
