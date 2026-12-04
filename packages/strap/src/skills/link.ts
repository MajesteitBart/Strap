// Expose one real skills folder to several agent harnesses through per-skill
// directory links. Strap only creates links and, with --prune, removes broken
// links that point into the source. It never moves, replaces, or deletes a
// real folder or a link that points somewhere else.
import {
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  stat,
  symlink,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isRecord, validateSkillName } from "./bundle.js";
import {
  assertSafePath,
  isInsidePath,
  isInternalLinkTarget,
  isReservedSkillFolder,
} from "./files.js";

/** Global skills folders, relative to the home directory. */
export const LINK_TARGETS = {
  claude: { label: "Claude Code", path: [".claude", "skills"] },
  gemini: { label: "Gemini CLI", path: [".gemini", "skills"] },
  antigravity: { label: "Antigravity", path: [".gemini", "antigravity", "skills"] },
  cursor: { label: "Cursor", path: [".cursor", "skills"] },
  copilot: { label: "GitHub Copilot", path: [".copilot", "skills"] },
  windsurf: { label: "Windsurf", path: [".codeium", "windsurf", "skills"] },
  opencode: { label: "OpenCode", path: [".config", "opencode", "skills"] },
  codex: { label: "Codex", path: [".agents", "skills"] },
} as const;
export type LinkTargetId = keyof typeof LINK_TARGETS;
export const LINK_TARGET_IDS = Object.keys(LINK_TARGETS) as LinkTargetId[];

export type LinkTarget = { id: string; directory: string };
export type LinkKind = "symlink" | "junction";
export type LinkAction =
  | "link"
  | "unchanged"
  | "conflict"
  | "skip"
  | "prune"
  | "stale";
export type LinkEntry = {
  name: string;
  action: LinkAction;
  kind?: LinkKind;
  detail?: string;
};
export type LinkTargetReport = {
  target: string;
  directory: string;
  status: "linked" | "skipped";
  detail?: string;
  entries: LinkEntry[];
};
export type LinkReport = {
  source: string;
  skills: string[];
  /** Source folders that are not linked, with the reason. */
  skipped: LinkEntry[];
  targets: LinkTargetReport[];
};
export type CreateLink = (target: string, path: string) => Promise<LinkKind>;

export function defaultSkillsSource(home = homedir()): string {
  return join(home, ".agents", "skills");
}

export function harnessSkillsDirectory(id: LinkTargetId, home = homedir()): string {
  return join(home, ...LINK_TARGETS[id].path);
}

/** Parse a comma-separated --targets or --link value. */
export function parseLinkTargetIds(value: string): LinkTargetId[] {
  const ids: LinkTargetId[] = [];
  for (const raw of value.split(",")) {
    const id = raw.trim().toLowerCase();
    if (!id) continue;
    if (!(LINK_TARGET_IDS as string[]).includes(id))
      throw new Error(
        `Unknown link target ${raw.trim()}. Use ${LINK_TARGET_IDS.join(", ")}, or --target-dir PATH for another agent.`,
      );
    if (!ids.includes(id as LinkTargetId)) ids.push(id as LinkTargetId);
  }
  if (!ids.length) throw new Error("List at least one link target.");
  return ids;
}

export function samePath(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32" || process.platform === "darwin"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR"))
      return null;
    throw error;
  }
}

async function statOrNull(path: string) {
  try {
    return await stat(path);
  } catch (error) {
    if (
      isRecord(error) &&
      ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(error.code))
    )
      return null;
    throw error;
  }
}

async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

/** Where a path would really live, resolving its nearest existing ancestor. */
async function landingPath(path: string): Promise<string | null> {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    if (await lstatOrNull(current)) {
      const real = await realpathOrNull(current);
      return real === null ? null : join(real, ...missing.reverse());
    }
    const parent = dirname(current);
    if (parent === current) return null;
    missing.push(basename(current));
    current = parent;
  }
}

/** The absolute destination a link names, without following it. */
async function linkDestination(path: string): Promise<string> {
  const raw = await readlink(path);
  // Windows can report junction targets in their NT namespace form.
  const cleaned = raw.replace(/^\\\\\?\\/, "").replace(/^\\\?\?\\/, "");
  return resolve(dirname(path), cleaned);
}

async function linksTo(path: string, expected: string): Promise<boolean> {
  if (samePath(await linkDestination(path), expected)) return true;
  const actual = await realpathOrNull(path);
  const wanted = await realpathOrNull(expected);
  return actual !== null && wanted !== null && samePath(actual, wanted);
}

/**
 * Symlinks on macOS and Linux. On Windows, a directory symlink when the account
 * may create one, otherwise a junction, which needs no extra privilege.
 */
export async function createDirectoryLink(
  target: string,
  path: string,
): Promise<LinkKind> {
  if (process.platform !== "win32") {
    await symlink(target, path, "dir");
    return "symlink";
  }
  try {
    await symlink(target, path, "dir");
    return "symlink";
  } catch (error) {
    if (!isRecord(error) || !["EPERM", "EACCES"].includes(String(error.code)))
      throw error;
    await symlink(target, path, "junction");
    return "junction";
  }
}

/** Known harnesses whose configuration folder exists, except the source itself. */
export async function detectLinkTargets(
  source: string,
  home = homedir(),
): Promise<LinkTarget[]> {
  const found: LinkTarget[] = [];
  for (const id of LINK_TARGET_IDS) {
    const directory = harnessSkillsDirectory(id, home);
    if (samePath(directory, source)) continue;
    if ((await statOrNull(dirname(directory)))?.isDirectory())
      found.push({ id, directory });
  }
  return found;
}

function byName<T extends { name: string }>(a: T, b: T) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

async function sourceSkills(source: string, sourceReal: string) {
  const skills: string[] = [];
  const skipped: LinkEntry[] = [];
  const entries = (await readdir(source, { withFileTypes: true })).sort(byName);
  for (const entry of entries) {
    if (isReservedSkillFolder(entry.name)) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skip = (detail: string) =>
      skipped.push({ name: entry.name, action: "skip", detail });
    try {
      validateSkillName(entry.name);
    } catch {
      skip("Not a valid skill name.");
      continue;
    }
    const folder = join(source, entry.name);
    if (entry.isSymbolicLink()) {
      const real = await realpathOrNull(folder);
      if (real === null) {
        skip("Broken link.");
        continue;
      }
      if (!isInternalLinkTarget(sourceReal, real)) {
        skip("Links outside the skills folder.");
        continue;
      }
    }
    if (!(await statOrNull(join(folder, "SKILL.md")))?.isFile()) {
      skip("No SKILL.md.");
      continue;
    }
    skills.push(entry.name);
  }
  return { skills, skipped };
}

async function linkTarget(
  target: LinkTarget,
  source: string,
  sourceReal: string,
  skills: string[],
  options: { dryRun: boolean; prune: boolean; createLink: CreateLink },
): Promise<LinkTargetReport> {
  const directory = resolve(target.directory);
  const report = (status: LinkTargetReport["status"], detail?: string) => ({
    target: target.id,
    directory,
    status,
    ...(detail ? { detail } : {}),
    entries: [] as LinkEntry[],
  });
  if (samePath(directory, source))
    return report("skipped", "This agent reads the skills folder directly.");
  const info = await lstatOrNull(directory);
  if (info && !info.isDirectory() && !info.isSymbolicLink())
    return report("skipped", "A file has this name. Left unchanged.");
  const landing = await landingPath(directory);
  if (landing === null)
    return report("skipped", "This folder is a broken link. Left unchanged.");
  // Links must never be written into the source, even through a folder link.
  if (samePath(landing, sourceReal) || isInsidePath(sourceReal, landing))
    return report(
      "skipped",
      info?.isSymbolicLink()
        ? "This folder already links to the skills folder."
        : "This folder is inside the skills folder.",
    );
  if (info?.isSymbolicLink() && !(await statOrNull(directory))?.isDirectory())
    return report("skipped", "This folder is a link to something that is not a folder. Left unchanged.");
  const result = report(
    "linked",
    info ? undefined : options.dryRun ? "Would create this folder." : "Created this folder.",
  );
  if (!info && !options.dryRun) {
    try {
      await mkdir(directory, { recursive: true });
    } catch (error) {
      return report(
        "skipped",
        `Could not create this folder: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const wanted = new Set(skills.map((name) => name.toLowerCase()));
  for (const name of skills) {
    const path = join(directory, name);
    const expected = join(source, name);
    const current = info || !options.dryRun ? await lstatOrNull(path) : null;
    if (!current) {
      if (options.dryRun) {
        result.entries.push({ name, action: "link" });
        continue;
      }
      try {
        const kind = await options.createLink(expected, path);
        result.entries.push({ name, action: "link", kind });
      } catch (error) {
        result.entries.push({
          name,
          action: "conflict",
          detail:
            isRecord(error) && error.code === "EEXIST"
              ? "Something appeared at this path while linking. Left unchanged."
              : `Could not create the link: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      continue;
    }
    if (current.isSymbolicLink()) {
      if (await linksTo(path, expected))
        result.entries.push({ name, action: "unchanged" });
      else
        result.entries.push({
          name,
          action: "conflict",
          detail: `Links to ${await linkDestination(path)}. Left unchanged.`,
        });
      continue;
    }
    result.entries.push({
      name,
      action: "conflict",
      detail: current.isDirectory()
        ? "A real folder with this name exists. Left unchanged."
        : "A file with this name exists. Left unchanged.",
    });
  }
  if (!info) return result;
  // Broken links that point into the source are stale; nothing else is touched.
  const entries = (await readdir(directory, { withFileTypes: true })).sort(byName);
  for (const entry of entries) {
    if (
      isReservedSkillFolder(entry.name) ||
      wanted.has(entry.name.toLowerCase()) ||
      !entry.isSymbolicLink()
    )
      continue;
    const path = join(directory, entry.name);
    const destination = await linkDestination(path).catch(() => null);
    if (
      destination === null ||
      !(isInsidePath(source, destination) || isInsidePath(sourceReal, destination)) ||
      (await statOrNull(path))
    )
      continue;
    if (!options.prune) {
      result.entries.push({
        name: entry.name,
        action: "stale",
        detail: "Broken link into the skills folder. Pass --prune to remove it.",
      });
      continue;
    }
    if (options.dryRun) {
      result.entries.push({
        name: entry.name,
        action: "prune",
        detail: "Would remove this broken link.",
      });
      continue;
    }
    // unlink removes the link itself and refuses real folders.
    if ((await lstatOrNull(path))?.isSymbolicLink()) {
      await unlink(path);
      result.entries.push({ name: entry.name, action: "prune" });
    }
  }
  return result;
}

export async function linkSkills(input: {
  source: string;
  targets: LinkTarget[];
  dryRun?: boolean;
  prune?: boolean;
  createLink?: CreateLink;
}): Promise<LinkReport> {
  const source = resolve(input.source);
  // Strap manages real files here, so the source itself is never a link.
  await assertSafePath(source);
  if (!(await lstatOrNull(source))?.isDirectory())
    throw new Error(
      `Skills folder not found: ${source}. Run strap skills sync --global first, or pass --source PATH.`,
    );
  const sourceReal = await realpath(source);
  const { skills, skipped } = await sourceSkills(source, sourceReal);
  const targets: LinkTargetReport[] = [];
  const seen: string[] = [];
  for (const target of input.targets) {
    if (seen.some((directory) => samePath(directory, target.directory))) continue;
    seen.push(target.directory);
    targets.push(
      await linkTarget(target, source, sourceReal, skills, {
        dryRun: input.dryRun ?? false,
        prune: input.prune ?? false,
        createLink: input.createLink ?? createDirectoryLink,
      }),
    );
  }
  return { source, skills, skipped, targets };
}

/** Short summary line used by the CLI. */
export function describeLinkTarget(report: LinkTargetReport): string {
  const label = Object.hasOwn(LINK_TARGETS, report.target)
    ? LINK_TARGETS[report.target as LinkTargetId].label
    : "Custom folder";
  return `${label}: ${report.directory}${report.detail ? `\n  ${report.detail}` : ""}`;
}
