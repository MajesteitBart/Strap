import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  canonicalSkillContent,
  encodeSkillFile,
  fileBytes,
  isRecord,
  MAX_SKILL_BYTES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_FILES,
  MAX_SKILLS_PER_PROFILE,
  validateSkillBundle,
  validateSkillName,
  validateSkillPath,
  type SkillBundle,
  type StoredSkill,
} from "./bundle.js";

export type SyncEntry = {
  revision: number;
  digest: string;
  executables: string[];
  archived: boolean;
};
export type SyncLedger = {
  version: 1;
  server: string;
  strapId: string;
  skills: Record<string, SyncEntry>;
};
const LEDGER = ".strap-skills.json";
// Common upper bound for reading and writing the sync ledger: scales with the
// supported skill count, per-skill file cap, and 240-character path limit so a
// full 250-skill library with executable scripts always round-trips cleanly.
const MAX_LEDGER_ENTRY_BYTES = MAX_SKILL_FILES * 256 + 512;
export const MAX_LEDGER_BYTES = MAX_SKILLS_PER_PROFILE * MAX_LEDGER_ENTRY_BYTES + 4096;

export function skillDigest(bundle: SkillBundle): string {
  return createHash("sha256")
    .update(canonicalSkillContent(bundle))
    .digest("hex");
}

async function statOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return null;
    throw error;
  }
}

/** Check each existing ancestor, not only the final path (Windows junctions too). */
export async function assertSafePath(path: string): Promise<void> {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  for (const part of relative(root, absolute).split(sep).filter(Boolean)) {
    current = join(current, part);
    const info = await statOrNull(current);
    if (info?.isSymbolicLink())
      throw new Error(`Refusing a symlink or junction: ${current}`);
  }
}

export type ReadSkillOptions = {
  /**
   * Opt-in: follow symlinks and junctions whose real path stays strictly inside
   * this directory. Links that leave it, or that reach hidden, dependency,
   * cache, or credential paths, are still refused.
   */
  linkRoot?: string;
};
export type LocalSkill = {
  bundle: SkillBundle;
  /** True when reading the skill followed at least one internal link. */
  linked: boolean;
};

/** True when child is strictly below parent (case-insensitive on Windows). */
export function isInsidePath(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return (
    path !== "" &&
    path !== ".." &&
    !path.startsWith(`..${sep}`) &&
    !isAbsolute(path)
  );
}

/** Folders that belong to agent harnesses or Strap itself, never to skills. */
export function isReservedSkillFolder(name: string): boolean {
  return name.startsWith(".") || name.toLowerCase() === "synced";
}

const UNSAFE_LINK_SEGMENT =
  /^(?:\..*|node_modules|__pycache__|credentials(?:\..*)?|id_(?:rsa|ed25519)(?:\..*)?)$/i;

/** A resolved link target is acceptable when it stays below rootReal on a portable path. */
export function isInternalLinkTarget(rootReal: string, real: string): boolean {
  return (
    isInsidePath(rootReal, real) &&
    !relative(rootReal, real)
      .split(sep)
      .some((part) => UNSAFE_LINK_SEGMENT.test(part))
  );
}

function assertInternalLink(rootReal: string, real: string, path: string) {
  if (!isInsidePath(rootReal, real))
    throw new Error(
      `Refusing a link that leaves the skills directory ${rootReal}: ${path}`,
    );
  if (!isInternalLinkTarget(rootReal, real))
    throw new Error(
      `Refusing a link into a hidden, dependency, cache, or credential folder: ${path}`,
    );
}

async function realpathOrExplain(path: string, label: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isRecord(error) && (error.code === "ENOENT" || error.code === "ELOOP"))
      throw new Error(`Refusing a broken or looping link: ${label}`);
    throw error;
  }
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
    : `${Math.ceil(bytes / 1024)} KiB`;
}

export async function readSkillDirectory(
  directory: string,
  executables: string[] = [],
  expectedName = basename(directory),
  options: ReadSkillOptions = {},
): Promise<SkillBundle | null> {
  return (
    (await inspectSkillDirectory(directory, executables, expectedName, options))
      ?.bundle ?? null
  );
}

export async function inspectSkillDirectory(
  directory: string,
  executables: string[] = [],
  expectedName = basename(directory),
  options: ReadSkillOptions = {},
): Promise<LocalSkill | null> {
  const follow = options.linkRoot !== undefined;
  let rootReal = "";
  let start = directory;
  let linked = false;
  if (options.linkRoot !== undefined) {
    const root = resolve(options.linkRoot);
    const logical = resolve(directory);
    if (!isInsidePath(root, logical))
      throw new Error(`The skill must be inside ${root}: ${directory}`);
    // The root holds the sync ledger, so it stays a real directory.
    await assertSafePath(root);
    if (!(await statOrNull(root))) return null;
    rootReal = await realpath(root);
    let current = root;
    for (const part of relative(root, logical).split(sep)) {
      current = join(current, part);
      const info = await statOrNull(current);
      if (!info) return null;
      if (info.isSymbolicLink()) linked = true;
    }
    start = await realpathOrExplain(logical, basename(logical));
    assertInternalLink(rootReal, start, basename(logical));
  } else {
    await assertSafePath(directory);
    if (!(await statOrNull(directory))) return null;
  }
  const info = await lstat(start);
  if (!info.isDirectory())
    throw new Error(`Expected a skill directory: ${directory}`);
  const files = [];
  let total = 0;
  let visited = 0;
  // Track resolved ancestors per traversal branch so sibling directory aliases
  // inside the root are allowed while genuine ancestor cycles are rejected.
  const pending = [{ prefix: "", folder: start, ancestors: new Set([start]) }];
  while (pending.length) {
    const { prefix, folder, ancestors } = pending.pop()!;
    const entries = await readdir(folder, { withFileTypes: true });
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      // Validate before traversing: never collect hidden files or dependencies.
      validateSkillPath(path);
      if (follow && /^__pycache__$/i.test(entry.name))
        throw new Error(`Remove the Python cache folder before publishing: ${path}`);
      if (++visited > MAX_SKILL_FILES * 4)
        throw new Error(
          `The skill has more than ${MAX_SKILL_FILES * 4} files and folders.`,
        );
      let absolute = join(folder, entry.name);
      if (!follow) await assertSafePath(absolute);
      let info = await lstat(absolute);
      if (info.isSymbolicLink()) {
        if (!follow)
          throw new Error(`Refusing a symlink or junction: ${absolute}`);
        absolute = await realpathOrExplain(absolute, path);
        assertInternalLink(rootReal, absolute, path);
        linked = true;
        info = await lstat(absolute);
      }
      if (info.isDirectory()) {
        if (ancestors.has(absolute))
          throw new Error(`Linked folders form a loop at ${path}.`);
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(absolute);
        pending.push({ prefix: path, folder: absolute, ancestors: nextAncestors });
        continue;
      }
      if (!info.isFile() || info.nlink > 1)
        throw new Error(`Refusing a linked or special file: ${path}`);
      if (files.length >= MAX_SKILL_FILES)
        throw new Error(`The skill has more than ${MAX_SKILL_FILES} files.`);
      if (info.size > MAX_SKILL_FILE_BYTES)
        throw new Error(
          `${path} is ${formatBytes(info.size)}. Each skill file is limited to ${formatBytes(MAX_SKILL_FILE_BYTES)}.`,
        );
      if (total + info.size > MAX_SKILL_BYTES)
        throw new Error(
          `The skill is larger than the ${formatBytes(MAX_SKILL_BYTES)} bundle limit (reached at ${path}).`,
        );
      const handle = await open(
        absolute,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      let bytes: Buffer;
      try {
        const opened = await handle.stat();
        if (
          !opened.isFile() ||
          opened.nlink > 1 ||
          opened.ino !== info.ino ||
          opened.dev !== info.dev ||
          opened.size !== info.size
        )
          throw new Error(`Skill file changed while opening: ${path}`);
        if (follow) {
          // The resolved file must still be itself: no link appeared on its path.
          if ((await realpath(absolute)) !== absolute)
            throw new Error(`Skill file changed while opening: ${path}`);
        } else await assertSafePath(absolute);
        bytes = await handle.readFile();
        const after = await handle.stat();
        if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs)
          throw new Error(`Skill file changed while reading: ${path}`);
      } finally {
        await handle.close();
      }
      total += bytes.length;
      files.push(
        encodeSkillFile(
          path,
          bytes,
          process.platform === "win32"
            ? executables.includes(path)
            : Boolean(info.mode & 0o111),
        ),
      );
    }
  }
  return {
    bundle: validateSkillBundle({ name: expectedName, files }),
    linked,
  };
}

export async function readLedger(
  root: string,
  server: string,
  strapId: string,
): Promise<SyncLedger> {
  await assertSafePath(join(root, LEDGER));
  const info = await statOrNull(join(root, LEDGER));
  if (!info) return { version: 1, server, strapId, skills: {} };
  if (!info.isFile() || info.nlink > 1 || info.size > MAX_LEDGER_BYTES)
    throw new Error("Invalid skill sync ledger.");
  const value: unknown = JSON.parse(await readFile(join(root, LEDGER), "utf8"));
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.server !== server ||
    value.strapId !== strapId ||
    !isRecord(value.skills)
  ) {
    throw new Error(
      "This skills directory belongs to another server or profile. Choose a separate directory.",
    );
  }
  for (const [name, entry] of Object.entries(value.skills)) {
    validateSkillName(name);
    if (
      !isRecord(entry) ||
      !Number.isSafeInteger(entry.revision) ||
      Number(entry.revision) < 1 ||
      typeof entry.digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(entry.digest) ||
      typeof entry.archived !== "boolean" ||
      !Array.isArray(entry.executables) ||
      entry.executables.some((path) => typeof path !== "string")
    )
      throw new Error("Invalid skill sync entry.");
  }
  return value as SyncLedger;
}

export async function saveLedger(
  root: string,
  ledger: SyncLedger,
): Promise<void> {
  await assertSafePath(join(root, LEDGER));
  const serialized = JSON.stringify(ledger, null, 2) + "\n";
  if (Buffer.byteLength(serialized, "utf8") > MAX_LEDGER_BYTES) {
    throw new Error("Skill sync ledger exceeds the maximum supported size.");
  }
  const temporary = join(root, `${LEDGER}.${randomUUID()}.tmp`);
  await writeFile(temporary, serialized, {
    flag: "wx",
    mode: 0o600,
  });
  await rename(temporary, join(root, LEDGER));
}

export function recordSynced(ledger: SyncLedger, skill: StoredSkill): void {
  ledger.skills[skill.name] = {
    revision: skill.revision,
    digest: skill.digest,
    executables: skill.files
      .filter((file) => file.executable)
      .map((file) => file.path),
    archived: skill.archived,
  };
}

export async function withSyncLock<T>(
  root: string,
  operation: () => Promise<T>,
): Promise<T> {
  await assertSafePath(root);
  await mkdir(root, { recursive: true });
  const path = join(root, ".strap-skills.lock");
  await assertSafePath(path);
  let lock;
  try {
    lock = await open(path, "wx", 0o600);
  } catch {
    throw new Error(
      `Another sync may be running. If it stopped, remove ${path} and retry.`,
    );
  }
  try {
    return await operation();
  } finally {
    await lock.close();
    await rm(path);
  }
}

/** Replace a complete skill directory; preserve the original outside agent roots. */
export async function installSkill(
  root: string,
  skill: StoredSkill,
  expected: string | null,
  executables: string[] = [],
): Promise<string | undefined> {
  const destination = join(root, validateSkillName(skill.name));
  const current = await readSkillDirectory(destination, executables);
  if ((current ? skillDigest(current) : null) !== expected)
    throw new Error(
      `Local skill ${skill.name} changed during sync. Retry after reviewing it.`,
    );
  const backups = join(dirname(root), `.${basename(root)}-strap-backups`);
  await assertSafePath(backups);
  await mkdir(backups, { recursive: true });
  const staging = join(backups, `${skill.name}-${randomUUID()}`);
  await mkdir(staging);
  if (!skill.archived) {
    for (const file of skill.files) {
      const path = join(staging, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, fileBytes(file), {
        flag: "wx",
        mode: file.executable ? 0o755 : 0o644,
      });
    }
  }
  let backup: string | undefined;
  if (current) {
    backup = join(backups, `${skill.name}-${randomUUID()}`);
    await assertSafePath(destination);
    await rename(destination, backup);
    // A local edit during staging stays in the backup and is restored on conflict.
    try {
      const moved = await readSkillDirectoryNamed(
        backup,
        skill.name,
        executables,
      );
      if (skillDigest(moved) !== expected)
        throw new Error("Local files changed during installation.");
    } catch (error) {
      if (!(await statOrNull(destination))) await rename(backup, destination);
      throw error;
    }
  }
  if (!skill.archived) {
    await assertSafePath(destination);
    if (await statOrNull(destination))
      throw new Error(
        `A new local directory appeared at ${destination}. Previous files are preserved at ${backup ?? staging}.`,
      );
    await rename(staging, destination);
  } else {
    await rmdir(staging); // Empty directory created by this invocation only.
  }
  return backup;
}

async function readSkillDirectoryNamed(
  directory: string,
  name: string,
  executables: string[],
): Promise<SkillBundle> {
  // Backups retain a unique directory name, but SKILL.md retains its original name.
  const bundle = await readSkillDirectory(directory, executables, name);
  if (!bundle) throw new Error("The skill backup disappeared during sync.");
  return bundle;
}
