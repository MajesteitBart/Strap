import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CliError } from "../errors.js";
import { terminalPlainText, writeJson } from "../terminal/output.js";
import {
  isRecord,
  MAX_SKILLS_PER_PROFILE,
  validateSkillName,
  validateStoredSkill,
} from "./bundle.js";
import {
  defaultSkillsSource,
  describeLinkTarget,
  detectLinkTargets,
  harnessSkillsDirectory,
  linkSkills,
  parseLinkTargetIds,
  type LinkReport,
  type LinkTarget,
} from "./link.js";
import {
  bootstrapSetupSkill,
  pushSkill,
  pushSkills,
  syncSkills,
  type SkillRemote,
  type SyncResult,
} from "./sync.js";

export const SKILLS_USAGE = `Usage: strap skills list
       strap skills push <skill-directory> [--base-revision N] [--follow-internal-links] [--dry-run]
       strap skills push <skills-directory> --all [--skip-invalid] [--follow-internal-links] [--dry-run]
       strap skills pull [name] [--dir PATH | --target codex|claude [--global]] [--link TARGETS] [--follow-internal-links] [--dry-run]
       strap skills sync [name] [--dir PATH | --target codex|claude [--global]] [--link TARGETS] [--follow-internal-links] [--dry-run]
       strap skills bootstrap [--dir PATH | --target codex|claude [--global]] [--link TARGETS] [--dry-run]
       strap skills link [--source PATH] [--targets TARGETS] [--target-dir PATH]... [--prune] [--dry-run]

The default target is .agents/skills in the current project (Codex-compatible).
--target claude uses .claude/skills. --global uses your home directory.
Pull downloads published skills. Sync also publishes edits to managed skills.
Conflicts stop the selection before changes. Existing files are backed up outside
the skill directory; scripts are never executed. Each directory binds one profile.
Use a separate directory for each Personal or Company library.

push --all publishes every skill folder in a skills directory, up to
${MAX_SKILLS_PER_PROFILE} skills per profile. A skill that is too large, has no SKILL.md, or
contains unsafe links stops the batch; --skip-invalid (or --skip-oversized)
reports it with the reason and publishes the rest. --follow-internal-links
reads symlinks and junctions that stay inside the skills directory. Links that
leave it, hidden files, dependencies, caches, and credentials are refused.

bootstrap adds the built-in setup-strap skill to your library when it is
missing, then installs it. A setup-strap already in the library is never replaced.

link keeps one real skills folder (default ~/.agents/skills) and links each
skill into other agents' folders. TARGETS is a comma-separated list of claude,
gemini, antigravity, cursor, copilot, windsurf, opencode, or codex; --target-dir
adds any other folder. Without either, link uses every agent whose config folder
exists. Existing folders and links that point elsewhere are reported as
conflicts and left alone. --prune removes broken links that point into the
source. --link TARGETS on pull, sync, or bootstrap links after a clean run.
`;

type SkillsAction = "list" | "push" | "pull" | "sync" | "bootstrap" | "link";
export type SkillsCommand = {
  action: SkillsAction;
  name?: string;
  root: string;
  dryRun: boolean;
  baseRevision?: number;
  all: boolean;
  skipInvalid: boolean;
  followInternalLinks: boolean;
  prune: boolean;
  /** Canonical skills folder for link. */
  source: string;
  /** Link targets; undefined on link means every detected agent. */
  linkTargets?: LinkTarget[];
};

const OPTIONS: Record<SkillsAction, string[]> = {
  list: [],
  push: [
    "--base-revision",
    "--all",
    "--skip-invalid",
    "--follow-internal-links",
    "--dry-run",
  ],
  pull: [
    "--dir",
    "--target",
    "--global",
    "--link",
    "--follow-internal-links",
    "--dry-run",
  ],
  sync: [
    "--dir",
    "--target",
    "--global",
    "--link",
    "--follow-internal-links",
    "--dry-run",
  ],
  bootstrap: ["--dir", "--target", "--global", "--link", "--dry-run"],
  link: ["--source", "--targets", "--target-dir", "--prune", "--dry-run"],
};
const FLAGS = new Set([
  "--global",
  "--dry-run",
  "--all",
  "--skip-invalid",
  "--follow-internal-links",
  "--prune",
]);

/** PowerShell and cmd pass a leading ~ through unexpanded. */
function expandPath(value: string, home: string): string {
  return /^~(?=$|[\\/])/.test(value) ? join(home, value.slice(1)) : resolve(value);
}

function linkTargetsFrom(value: string, home: string): LinkTarget[] {
  try {
    return parseLinkTargetIds(value).map((id) => ({
      id,
      directory: harnessSkillsDirectory(id, home),
    }));
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error), 2);
  }
}

export function parseSkillsCommand(
  args: string[],
  home = homedir(),
): SkillsCommand {
  const action = args[0] as SkillsAction | undefined;
  if (!action || !Object.hasOwn(OPTIONS, action))
    throw new CliError(SKILLS_USAGE, 2);
  const allowed = OPTIONS[action];
  let name: string | undefined,
    dir: string | undefined,
    target: string | undefined,
    baseRevision: number | undefined,
    source: string | undefined,
    targets: LinkTarget[] | undefined,
    linkTargets: LinkTarget[] | undefined;
  const targetDirs: LinkTarget[] = [];
  const seen = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const given = args[i]!;
    if (!given.startsWith("--")) {
      if (name || !["push", "pull", "sync"].includes(action))
        throw new CliError(SKILLS_USAGE, 2);
      name = given;
      continue;
    }
    const arg = given === "--skip-oversized" ? "--skip-invalid" : given;
    if (!allowed.includes(arg)) throw new CliError(SKILLS_USAGE, 2);
    if (seen.has(arg) && arg !== "--target-dir")
      throw new CliError(`Repeated option ${given}.`, 2);
    seen.add(arg);
    if (FLAGS.has(arg)) continue;
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new CliError(SKILLS_USAGE, 2);
    if (arg === "--dir") dir = value;
    else if (arg === "--target" && ["codex", "claude"].includes(value))
      target = value;
    else if (
      arg === "--base-revision" &&
      /^\d+$/.test(value) &&
      Number.isSafeInteger(Number(value))
    )
      baseRevision = Number(value);
    else if (arg === "--source") source = expandPath(value, home);
    else if (arg === "--targets") targets = linkTargetsFrom(value, home);
    else if (arg === "--link") linkTargets = linkTargetsFrom(value, home);
    else if (arg === "--target-dir")
      targetDirs.push({ id: "custom", directory: expandPath(value, home) });
    else throw new CliError(SKILLS_USAGE, 2);
  }
  const all = seen.has("--all");
  if (all && baseRevision !== undefined)
    throw new CliError("--base-revision applies to one skill. Push that skill on its own, without --all.", 2);
  if (seen.has("--skip-invalid") && !all)
    throw new CliError("--skip-invalid needs --all and a skills directory.", 2);
  if ((action === "push" && !name) || (dir && (target || seen.has("--global"))))
    throw new CliError(SKILLS_USAGE, 2);
  if ((action === "pull" || action === "sync") && name) validateSkillName(name);
  const root =
    action === "push" && name
      ? expandPath(name, home)
      : dir
        ? expandPath(dir, home)
        : join(
            seen.has("--global") ? home : process.cwd(),
            target === "claude" ? ".claude" : ".agents",
            "skills",
          );
  return {
    action,
    name: action === "push" && name ? root : name,
    root,
    dryRun: seen.has("--dry-run"),
    baseRevision,
    all,
    skipInvalid: seen.has("--skip-invalid"),
    followInternalLinks: seen.has("--follow-internal-links"),
    prune: seen.has("--prune"),
    source: source ?? defaultSkillsSource(home),
    linkTargets:
      action === "link"
        ? targets || targetDirs.length
          ? [...(targets ?? []), ...targetDirs]
          : undefined
        : linkTargets,
  };
}

/** Commands that only touch local folders and need no Strap connection. */
export function isLocalSkillsCommand(args: string[]): boolean {
  return args[0] === "link";
}

function rejection(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // MCP SDK errors carry a JSON-RPC prefix; keep the server's own words.
  return message.replace(/^MCP error -?\d+:\s*/, "");
}

// Skill sync can wait out a 60-second Retry-After window inside the HTTP
// transport when syncing up to 250 skills; keep the MCP request timeout well
// above MAX_RETRY_AFTER_SECONDS (120s) so the SDK does not abort mid-backoff.
export const SKILL_TOOL_TIMEOUT_MS = 180_000;

export function mcpSkillRemote(client: Client): SkillRemote {
  async function call(name: string, args: Record<string, unknown>) {
    let result;
    try {
      result = await client.callTool(
        { name, arguments: args },
        undefined,
        { timeout: SKILL_TOOL_TIMEOUT_MS },
      );
    } catch (error) {
      throw new CliError(
        `The skill operation was rejected by Strap: ${rejection(error)}`,
        3,
        error,
      );
    }
    const content = result.content;
    if (result.isError) {
      const reason = Array.isArray(content)
        ? content.find(
            (item: unknown) =>
              isRecord(item) && item.type === "text" && typeof item.text === "string",
          )
        : undefined;
      throw new CliError(
        `The skill operation was rejected by Strap${isRecord(reason) && typeof reason.text === "string" ? `: ${reason.text}` : "."}`,
        3,
      );
    }
    if (!Array.isArray(content))
      throw new CliError("Strap returned an invalid skill response.");
    const text = content.find(
      (item: unknown) => isRecord(item) && item.type === "text",
    );
    if (!isRecord(text) || typeof text.text !== "string")
      throw new CliError("Strap returned no skill data.");
    const data: unknown = JSON.parse(text.text);
    if (!isRecord(data))
      throw new CliError("Strap returned invalid skill data.");
    return data;
  }
  return {
    async list() {
      const value = await call("strap_list_skills", { includeArchived: true });
      if (
        typeof value.strapId !== "string" ||
        typeof value.canManage !== "boolean" ||
        !Array.isArray(value.skills) ||
        value.skills.length > MAX_SKILLS_PER_PROFILE
      )
        throw new CliError("Invalid skill library response.");
      const skills = value.skills.map((entry: unknown) => {
        if (!isRecord(entry) || typeof entry.archived !== "boolean")
          throw new CliError("Invalid skill summary.");
        return {
          ...entry,
          name: validateSkillName(entry.name),
          archived: entry.archived,
        };
      });
      return { strapId: value.strapId, canManage: value.canManage, skills };
    },
    async get(name) {
      return validateStoredSkill(
        (await call("strap_export_skill", { name })).skill,
      );
    },
    async publish(bundle, baseRevision) {
      return validateStoredSkill(
        (await call("strap_publish_skill", { ...bundle, baseRevision })).skill,
      );
    },
  };
}

function writeResults(results: SyncResult[], dryRun: boolean) {
  if (dryRun)
    process.stdout.write("Preview only. No files or published skills changed.\n");
  for (const item of results)
    process.stdout.write(
      terminalPlainText(
        `${item.action.padEnd(10)} ${item.name}${item.detail ? `: ${item.detail}` : ""}${item.backup ? `\n  Backup: ${item.backup}` : ""}`,
      ) + "\n",
    );
}

function writeLinkReport(report: LinkReport, dryRun: boolean) {
  if (dryRun) process.stdout.write("Preview only. No links changed.\n");
  process.stdout.write(
    terminalPlainText(
      `Source: ${report.source} (${report.skills.length} ${report.skills.length === 1 ? "skill" : "skills"})`,
    ) + "\n",
  );
  if (!report.targets.length)
    process.stdout.write(
      "No agent folders found. Pass --targets or --target-dir to choose where to link.\n",
    );
  for (const target of report.targets) {
    process.stdout.write(terminalPlainText(describeLinkTarget(target)) + "\n");
    for (const entry of target.entries)
      process.stdout.write(
        terminalPlainText(
          `  ${entry.action.padEnd(10)} ${entry.name}${entry.kind === "junction" ? " (junction)" : ""}${entry.detail ? `: ${entry.detail}` : ""}`,
        ) + "\n",
      );
  }
  for (const entry of report.skipped)
    process.stdout.write(
      terminalPlainText(`skip       ${entry.name}: ${entry.detail ?? "Not linked."}`) + "\n",
    );
}

async function runLink(
  options: SkillsCommand,
  targets: LinkTarget[] | undefined,
  source: string,
  json: boolean,
): Promise<LinkReport> {
  let report: LinkReport;
  try {
    report = await linkSkills({
      source,
      targets: targets ?? (await detectLinkTargets(source)),
      dryRun: options.dryRun,
      prune: options.prune,
    });
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error));
  }
  if (json) writeJson({ dryRun: options.dryRun, ...report });
  else writeLinkReport(report, options.dryRun);
  return report;
}

export async function runLocalSkillsCommand(args: string[], json: boolean) {
  const options = parseSkillsCommand(args);
  if (options.action !== "link") throw new CliError(SKILLS_USAGE, 2);
  await runLink(options, options.linkTargets, options.source, json);
}

export async function runSkillsCommand(
  client: Client,
  server: string,
  args: string[],
  json: boolean,
) {
  const options = parseSkillsCommand(args);
  if (options.action === "link") {
    await runLink(options, options.linkTargets, options.source, json);
    return;
  }
  const remote = mcpSkillRemote(client);
  if (options.action === "list") {
    const library = await remote.list();
    if (json) writeJson(library);
    else
      for (const skill of library.skills)
        process.stdout.write(
          `${skill.name}${skill.archived ? " (archived)" : ""}\n`,
        );
    return;
  }
  const results =
    options.action === "push"
      ? options.all
        ? await pushSkills({
            root: options.root,
            server,
            remote,
            skipInvalid: options.skipInvalid,
            followInternalLinks: options.followInternalLinks,
            dryRun: options.dryRun,
          })
        : [
            await pushSkill({
              directory: options.root,
              server,
              remote,
              baseRevision: options.baseRevision,
              followInternalLinks: options.followInternalLinks,
              dryRun: options.dryRun,
            }),
          ]
      : options.action === "bootstrap"
        ? await bootstrapSetupSkill({
            root: options.root,
            server,
            remote,
            dryRun: options.dryRun,
          })
        : await syncSkills({
            root: options.root,
            server,
            remote,
            push: options.action === "sync",
            dryRun: options.dryRun,
            name: options.name,
            followInternalLinks: options.followInternalLinks,
          });
  const blocked = results.some(
    (item) => item.action === "conflict" || item.action === "invalid",
  );
  const linking = Boolean(options.linkTargets) && !blocked;
  if (json && !linking) writeJson({ dryRun: options.dryRun, results });
  else if (!json) {
    writeResults(results, options.dryRun);
    if (!results.length)
      process.stdout.write(
        options.all
          ? "No skill folders found.\n"
          : "No shared skills yet. Import one in Strap or run strap skills push <directory>.\n",
      );
  }
  if (linking && options.dryRun && !(await lstat(options.root).catch(() => null))) {
    // A preview creates nothing, so a first sync has no folder to link from yet.
    if (json) writeJson({ dryRun: true, results, links: null });
    else
      process.stdout.write(
        terminalPlainText(`Links are previewed once ${options.root} exists.`) + "\n",
      );
  } else if (linking) {
    let report: LinkReport;
    try {
      report = await linkSkills({
        source: options.root,
        targets: options.linkTargets!,
        dryRun: options.dryRun,
      });
    } catch (error) {
      throw new CliError(error instanceof Error ? error.message : String(error));
    }
    if (json) writeJson({ dryRun: options.dryRun, results, links: report });
    else writeLinkReport(report, false);
  }
  if (blocked)
    throw new CliError(
      options.action === "push"
        ? "Skill push stopped. No skills were published."
        : "Skill sync has conflicts. No selected skills were changed.",
      4,
    );
  const failed = results.filter((item) => item.action === "failed").length;
  if (failed)
    throw new CliError(
      `${failed} ${failed === 1 ? "skill" : "skills"} failed to publish. The others were applied.`,
      3,
    );
}
