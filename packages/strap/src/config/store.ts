import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isErrnoCode, withFileLock } from "./lock.js";
import { configDirectory, credentialsPath, settingsPath } from "./paths.js";

export type StoredCredential = {
  clientInformation?: Record<string, unknown>;
  tokens?: Record<string, unknown>;
  codeVerifier?: string;
  oauthState?: string;
};

type CredentialFile = {
  version: 1;
  servers: Record<string, StoredCredential>;
};

type SettingsFile = {
  version: 1;
  server?: string;
};

/** Guards read-modify-write of credentials.json. Held only for local file I/O. */
const CREDENTIALS_LOCK = {
  timeoutMs: 15_000,
  staleMs: 15_000,
  timeoutMessage: "Timed out waiting for another Strap process to save its credentials. Try again.",
};

const delay = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/** Windows can briefly refuse to open or replace a file that another process is reading. */
async function retryOnWindowsSharing<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (process.platform !== "win32" || attempt >= 5 || !isErrnoCode(error, "EPERM", "EACCES", "EBUSY")) throw error;
      await delay(20 * (attempt + 1));
    }
  }
}

function emptyCredentialFile(): CredentialFile {
  return { version: 1, servers: {} };
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await retryOnWindowsSharing(() => readFile(path, "utf8"))) as T;
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return fallback;
    throw error;
  }
}

/** Writes a temp file with 0600 and renames it over the target, so readers see the old or the new file, never a partial one. */
async function writeSecureJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(dirname(path), 0o700);
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await retryOnWindowsSharing(() => rename(temporaryPath, path));
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
  if (process.platform !== "win32") await chmod(path, 0o600);
}

export async function assertCredentialPermissions(): Promise<void> {
  if (process.platform === "win32") return;
  try {
    const details = await stat(credentialsPath());
    if ((details.mode & 0o077) !== 0) await chmod(credentialsPath(), 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function normalizeServerKey(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.hash = "";
  url.search = "";
  return url.toString().replace(/\/$/, "");
}

/** Lock file that serializes token refresh for one server across every Strap process for this user. */
export function refreshLockPath(serverUrl: string): string {
  const digest = createHash("sha256").update(normalizeServerKey(serverUrl)).digest("hex").slice(0, 16);
  return join(configDirectory(), "locks", `refresh-${digest}.lock`);
}

function isEmptyCredential(credential: StoredCredential): boolean {
  return Object.values(credential).every((value) => value === undefined);
}

export async function loadCredential(serverUrl: string): Promise<StoredCredential> {
  await assertCredentialPermissions();
  const file = await readJson(credentialsPath(), emptyCredentialFile());
  return file.servers[normalizeServerKey(serverUrl)] ?? {};
}

/**
 * Applies `update` to the latest stored credential for one server while
 * holding the credentials file lock, so concurrent processes never overwrite
 * each other's fields. Returning undefined removes the server entry.
 */
export async function updateCredential(
  serverUrl: string,
  update: (current: StoredCredential) => StoredCredential | undefined,
): Promise<StoredCredential> {
  const path = credentialsPath();
  return withFileLock(`${path}.lock`, async () => {
    const file = await readJson(path, emptyCredentialFile());
    const key = normalizeServerKey(serverUrl);
    const next = update(file.servers[key] ?? {});
    if (next === undefined || isEmptyCredential(next)) delete file.servers[key];
    else file.servers[key] = next;
    if (Object.keys(file.servers).length === 0) await retryOnWindowsSharing(() => rm(path, { force: true }));
    else await writeSecureJson(path, file);
    return next ?? {};
  }, CREDENTIALS_LOCK);
}

export async function saveCredential(serverUrl: string, credential: StoredCredential): Promise<void> {
  await updateCredential(serverUrl, () => credential);
}

export async function removeCredential(serverUrl: string): Promise<void> {
  await updateCredential(serverUrl, () => undefined);
}

export async function loadSavedServer(): Promise<string | undefined> {
  return (await readJson<SettingsFile>(settingsPath(), { version: 1 })).server;
}

export async function saveServer(server: string): Promise<void> {
  await writeSecureJson(settingsPath(), { version: 1, server } satisfies SettingsFile);
}
