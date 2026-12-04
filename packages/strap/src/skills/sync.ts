import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  MAX_SKILLS_PER_PROFILE,
  validateSkillBundle,
  validateSkillName,
  validateStoredSkill,
  type SkillBundle,
  type StoredSkill,
} from "./bundle.js";
import {
  assertSafePath,
  inspectSkillDirectory,
  installSkill,
  isReservedSkillFolder,
  readLedger,
  recordSynced,
  saveLedger,
  skillDigest,
  withSyncLock,
  type LocalSkill,
  type ReadSkillOptions,
  type SyncEntry,
  type SyncLedger,
} from "./files.js";
import { SETUP_STRAP_SKILL_FILES, SETUP_STRAP_SKILL_NAME } from "./setup-strap.js";

export type SkillRemote = {
  list(): Promise<{
    strapId: string;
    canManage: boolean;
    skills: { name: string; archived: boolean }[];
  }>;
  get(name: string): Promise<StoredSkill>;
  publish(bundle: SkillBundle, baseRevision: number): Promise<StoredSkill>;
};
export type SyncAction =
  | "install"
  | "update"
  | "publish"
  | "unchanged"
  | "archive"
  | "conflict"
  /** Batch push: not published because --skip-invalid was passed. */
  | "skip"
  /** Batch push: cannot be published and blocks the batch. */
  | "invalid"
  /** Batch push: the server rejected this skill; other skills continued. */
  | "failed";
export type SyncResult = {
  name: string;
  action: SyncAction;
  detail?: string;
  backup?: string;
};
export type Wait = (milliseconds: number) => Promise<void>;

const wait: Wait = (milliseconds) =>
  new Promise((done) => setTimeout(done, milliseconds));

export function syncDecision(
  local: string | null,
  remote: Pick<StoredSkill, "digest" | "archived">,
  base: SyncEntry | undefined,
  push: boolean,
): SyncResult["action"] {
  if (remote.archived)
    return local === null
      ? "unchanged"
      : base && local === base.digest
        ? "archive"
        : "conflict";
  if (local === remote.digest) return "unchanged";
  if (local === null) return base && !base.archived ? "conflict" : "install";
  if (!base) return "conflict";
  if (local === base.digest) return "update";
  if (push && remote.digest === base.digest) return "publish";
  return "conflict";
}

function verifyRemote(
  value: unknown,
  strapId: string,
  name: string,
): StoredSkill {
  const skill = validateStoredSkill(value);
  if (
    skill.strapId !== strapId ||
    skill.name !== name ||
    skillDigest(skill) !== skill.digest
  )
    throw new Error(
      "The server returned a mismatched skill, profile, or content digest.",
    );
  return skill;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ledgerEntry(ledger: SyncLedger, name: string) {
  return Object.hasOwn(ledger.skills, name) ? ledger.skills[name] : undefined;
}

/** Seconds to wait when the server rate-limited a skill call (read or write), otherwise undefined. */
export function publishRetryDelay(error: unknown): number | undefined {
  const message = messageOf(error);
  if (!/Too many (?:publications|requests)|HTTP\s*429|\b429\b/i.test(message)) return undefined;
  const seconds = Number(/(\d+)\s*seconds?/i.exec(message)?.[1] ?? 30);
  return Math.min(Math.max(seconds, 1), 120);
}

async function withRateLimitRetry<T>(
  operation: () => Promise<T>,
  pause: Wait,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const delay = publishRetryDelay(error);
      if (delay === undefined || attempt >= 10) throw error;
      await pause(delay * 1000);
    }
  }
}

async function publishWithRetry(
  remote: SkillRemote,
  bundle: SkillBundle,
  baseRevision: number,
  pause: Wait,
): Promise<StoredSkill> {
  return withRateLimitRetry(() => remote.publish(bundle, baseRevision), pause);
}

const LINKED_WRITE =
  "This skill uses linked folders, so Strap will not replace it. Update the files it links to, or replace the links with real folders and sync again.";

export async function syncSkills(input: {
  root: string;
  server: string;
  remote: SkillRemote;
  push: boolean;
  dryRun?: boolean;
  name?: string;
  /** Read skills through links that stay inside root. Linked skills are never replaced. */
  followInternalLinks?: boolean;
  wait?: Wait;
}): Promise<SyncResult[]> {
  const root = resolve(input.root);
  const options: ReadSkillOptions = input.followInternalLinks
    ? { linkRoot: root }
    : {};
  const run = async () => {
    const pause = input.wait ?? wait;
    const library = await withRateLimitRetry(() => input.remote.list(), pause);
    const ledger = await readLedger(root, input.server, library.strapId);
    const selected = input.name
      ? library.skills.filter(
          (skill) => skill.name === validateSkillName(input.name),
        )
      : library.skills;
    if (input.name && selected.length === 0)
      throw new Error(`Skill ${input.name} is not in this library.`);
    const plans = [];
    // Preflight the entire selection before any publication or replacement.
    for (const item of selected) {
      const name = validateSkillName(item.name);
      const remote = verifyRemote(
        await withRateLimitRetry(() => input.remote.get(name), pause),
        library.strapId,
        name,
      );
      const base = ledgerEntry(ledger, name);
      const local = await inspectSkillDirectory(
        join(root, name),
        base?.executables,
        name,
        options,
      );
      const digest = local ? skillDigest(local.bundle) : null;
      let action = syncDecision(digest, remote, base, input.push);
      let detail: string | undefined;
      if (action === "publish" && !library.canManage) action = "conflict";
      if (local?.linked && ["update", "archive"].includes(action)) {
        action = "conflict";
        detail = LINKED_WRITE;
      }
      plans.push({ name, remote, local, digest, base, action, detail });
    }
    if (plans.some((plan) => plan.action === "conflict")) {
      return plans.map(({ name, action, detail }) => ({
        name,
        action,
        detail:
          detail ??
          (action === "conflict"
            ? "Local and published versions differ. No skills were changed. Compare them, then publish with an explicit --base-revision or move your local folder aside before pulling."
            : "Not applied because another selected skill conflicts."),
      }));
    }
    // Bind even an empty library before applying any planned operations.
    if (!input.dryRun) await saveLedger(root, ledger);
    const results: SyncResult[] = [];
    for (const plan of plans) {
      let remote = plan.remote;
      let backup;
      if (!input.dryRun) {
        const current = await inspectSkillDirectory(
          join(root, plan.name),
          plan.base?.executables,
          plan.name,
          options,
        );
        if ((current ? skillDigest(current.bundle) : null) !== plan.digest)
          throw new Error(
            `Local skill ${plan.name} changed during sync. No changes were made to this skill.`,
          );
        if (plan.action === "publish" && plan.local)
          remote = verifyRemote(
            await publishWithRetry(
              input.remote,
              plan.local.bundle,
              remote.revision,
              input.wait ?? wait,
            ),
            library.strapId,
            plan.name,
          );
        if (["install", "update", "archive"].includes(plan.action))
          backup = await installSkill(
            root,
            remote,
            plan.digest,
            plan.base?.executables,
          );
        recordSynced(ledger, remote);
        await saveLedger(root, ledger);
      }
      results.push({
        name: plan.name,
        action: plan.action,
        ...(backup ? { backup } : {}),
      });
    }
    return results;
  };
  return input.dryRun ? run() : withSyncLock(root, run);
}

type PushPlan = {
  name: string;
  action: "publish" | "unchanged" | "conflict";
  revision?: number;
  detail?: string;
};

/** Decide how one local skill publishes; shared by single and batch pushes. */
function planPush(
  name: string,
  digest: string,
  remote: StoredSkill | null,
  base: SyncEntry | undefined,
  baseRevision?: number,
): PushPlan {
  if (remote && !remote.archived && remote.digest === digest)
    return { name, action: "unchanged" };
  const revision = baseRevision ?? base?.revision ?? (remote ? undefined : 0);
  if (revision === undefined)
    return {
      name,
      action: "conflict",
      detail: `A published skill already uses ${name}. Compare it first, then push this folder on its own with --base-revision ${remote!.revision} to publish your version.`,
    };
  if (revision !== (remote?.revision ?? 0))
    return {
      name,
      action: "conflict",
      detail:
        "The published skill changed since your last sync. Compare it before choosing the current --base-revision.",
    };
  return { name, action: "publish", revision };
}

export async function pushSkill(input: {
  directory: string;
  server: string;
  remote: SkillRemote;
  baseRevision?: number;
  dryRun?: boolean;
  /** Follow links whose real path stays inside the skill's parent directory. */
  followInternalLinks?: boolean;
  wait?: Wait;
}): Promise<SyncResult> {
  const directory = resolve(input.directory);
  const root = dirname(directory);
  const run = async (): Promise<SyncResult> => {
    const library = await input.remote.list();
    if (!library.canManage)
      throw new Error(
        "Publishing needs a direct connection and profile owner or Company admin.",
      );
    const ledger = await readLedger(root, input.server, library.strapId);
    const name = validateSkillName(basename(directory));
    const base = ledgerEntry(ledger, name);
    const local = await inspectSkillDirectory(
      directory,
      base?.executables,
      name,
      input.followInternalLinks ? { linkRoot: root } : {},
    );
    if (!local) throw new Error(`Skill directory not found: ${directory}`);
    const existing = library.skills.find((entry) => entry.name === name);
    if (!existing && library.skills.length >= MAX_SKILLS_PER_PROFILE)
      throw new Error(
        `This library already has ${MAX_SKILLS_PER_PROFILE} skills, the limit per profile (archived skills count).`,
      );
    const remote = existing
      ? verifyRemote(await input.remote.get(name), library.strapId, name)
      : null;
    const plan = planPush(
      name,
      skillDigest(local.bundle),
      remote,
      base,
      input.baseRevision,
    );
    if (plan.action === "conflict") throw new Error(plan.detail);
    if (!input.dryRun) {
      const published =
        plan.action === "unchanged"
          ? remote!
          : verifyRemote(
              await publishWithRetry(
                input.remote,
                local.bundle,
                plan.revision!,
                input.wait ?? wait,
              ),
              library.strapId,
              name,
            );
      recordSynced(ledger, published);
      await saveLedger(root, ledger);
    }
    return { name, action: plan.action };
  };
  return input.dryRun ? run() : withSyncLock(root, run);
}

/**
 * Publish every skill folder directly inside root. Skills that cannot be
 * published (too large, no SKILL.md, unsafe links) block the batch unless
 * skipInvalid is set, in which case each one is reported with its reason and
 * the valid ones still publish. Conflicts always stop the batch before changes.
 */
export async function pushSkills(input: {
  root: string;
  server: string;
  remote: SkillRemote;
  skipInvalid?: boolean;
  dryRun?: boolean;
  followInternalLinks?: boolean;
  wait?: Wait;
}): Promise<SyncResult[]> {
  const root = resolve(input.root);
  const options: ReadSkillOptions = input.followInternalLinks
    ? { linkRoot: root }
    : {};
  const run = async (): Promise<SyncResult[]> => {
    const pause = input.wait ?? wait;
    const library = await withRateLimitRetry(() => input.remote.list(), pause);
    if (!library.canManage)
      throw new Error(
        "Publishing needs a direct connection and profile owner or Company admin.",
      );
    const ledger = await readLedger(root, input.server, library.strapId);
    await assertSafePath(root);
    const entries = await readdir(root, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const invalid = new Map<string, string>();
    const plans: (PushPlan & { local?: LocalSkill; remote: StoredSkill | null })[] = [];
    for (const entry of entries) {
      if (isReservedSkillFolder(entry.name)) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      let name: string;
      try {
        name = validateSkillName(entry.name);
      } catch {
        invalid.set(
          entry.name,
          "The folder name is not a valid skill name. Use 1 to 64 lowercase letters, numbers, and single hyphens.",
        );
        continue;
      }
      if (entry.isSymbolicLink() && !input.followInternalLinks) {
        invalid.set(
          name,
          "This folder is a link. Pass --follow-internal-links to publish links that stay inside the skills directory.",
        );
        continue;
      }
      const base = ledgerEntry(ledger, name);
      let local: LocalSkill | null;
      try {
        local = await inspectSkillDirectory(
          join(root, name),
          base?.executables,
          name,
          options,
        );
      } catch (error) {
        invalid.set(name, messageOf(error));
        continue;
      }
      if (!local) continue;
      const existing = library.skills.find((skill) => skill.name === name);
      const remote = existing
        ? verifyRemote(
            await withRateLimitRetry(() => input.remote.get(name), pause),
            library.strapId,
            name,
          )
        : null;
      plans.push({
        ...planPush(name, skillDigest(local.bundle), remote, base),
        local,
        remote,
      });
    }
    const invalidResults: SyncResult[] = [...invalid].map(([name, detail]) => ({
      name,
      action: input.skipInvalid ? "skip" : "invalid",
      detail,
    }));
    const order = (results: SyncResult[]) =>
      results.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (
      plans.some((plan) => plan.action === "conflict") ||
      (invalid.size > 0 && !input.skipInvalid)
    )
      return order([
        ...invalidResults,
        ...plans.map(({ name, action, detail }) => ({
          name,
          action,
          detail:
            detail ??
            "Not applied. Resolve the skills marked conflict or invalid, or pass --skip-invalid to leave invalid ones out.",
        })),
      ]);
    const added = plans.filter(
      (plan) => plan.action === "publish" && !plan.remote,
    ).length;
    if (library.skills.length + added > MAX_SKILLS_PER_PROFILE)
      throw new Error(
        `Publishing ${added} new skills would pass the limit of ${MAX_SKILLS_PER_PROFILE} skills per profile (${library.skills.length} already in the library, archived skills included). No skills were published.`,
      );
    if (input.dryRun)
      return order([
        ...invalidResults,
        ...plans.map(({ name, action }) => ({ name, action })),
      ]);
    const results: SyncResult[] = [...invalidResults];
    for (const plan of plans) {
      try {
        const base = ledgerEntry(ledger, plan.name);
        const current = await inspectSkillDirectory(
          join(root, plan.name),
          base?.executables,
          plan.name,
          options,
        );
        if (
          !current ||
          skillDigest(current.bundle) !== skillDigest(plan.local!.bundle)
        )
          throw new Error(
            "The local skill changed during the push. Run the push again.",
          );
        const published =
          plan.action === "unchanged"
            ? plan.remote!
            : verifyRemote(
                await publishWithRetry(
                  input.remote,
                  current.bundle,
                  plan.revision!,
                  input.wait ?? wait,
                ),
                library.strapId,
                plan.name,
              );
        recordSynced(ledger, published);
        await saveLedger(root, ledger);
        results.push({ name: plan.name, action: plan.action });
      } catch (error) {
        results.push({
          name: plan.name,
          action: "failed",
          detail: messageOf(error),
        });
      }
    }
    return order(results);
  };
  // Never create a mistyped directory: the sync lock would otherwise make one.
  await assertSafePath(root);
  const info = await lstat(root).catch(() => null);
  if (!info?.isDirectory())
    throw new Error(`Skills directory not found: ${root}`);
  return input.dryRun ? run() : withSyncLock(root, run);
}

/**
 * Make sure the built-in setup-strap skill is in the library, then install it.
 * A published setup-strap, customized or archived, is never replaced.
 */
export async function bootstrapSetupSkill(input: {
  root: string;
  server: string;
  remote: SkillRemote;
  dryRun?: boolean;
  wait?: Wait;
}): Promise<SyncResult[]> {
  const name = SETUP_STRAP_SKILL_NAME;
  const library = await input.remote.list();
  const existing = library.skills.find((skill) => skill.name === name);
  if (existing?.archived)
    return [
      {
        name,
        action: "unchanged",
        detail:
          "setup-strap is archived in this library. Restore it in Strap, then run this again.",
      },
    ];
  const results: SyncResult[] = [];
  if (!existing) {
    if (!library.canManage)
      throw new Error(
        "setup-strap is not in this library yet, and this connection cannot publish skills. Sign in with a direct connection as the profile owner, or ask a Company owner or admin to run strap skills bootstrap.",
      );
    if (library.skills.length >= MAX_SKILLS_PER_PROFILE)
      throw new Error(
        `This library already has ${MAX_SKILLS_PER_PROFILE} skills, the limit per profile (archived skills count).`,
      );
    if (input.dryRun)
      return [
        {
          name,
          action: "publish",
          detail: "Adds the built-in setup-strap skill to your library.",
        },
        {
          name,
          action: "install",
          detail: `Then installs it into ${join(resolve(input.root), name)}.`,
        },
      ];
    try {
      await publishWithRetry(
        input.remote,
        validateSkillBundle({ name, files: SETUP_STRAP_SKILL_FILES }),
        0,
        input.wait ?? wait,
      );
      results.push({
        name,
        action: "publish",
        detail: "Added the built-in setup-strap skill to your library.",
      });
    } catch (error) {
      // Another device may have added it in the meantime; install that copy.
      const again = await input.remote.list();
      if (!again.skills.some((skill) => skill.name === name)) throw error;
    }
  }
  results.push(
    ...(await syncSkills({
      root: input.root,
      server: input.server,
      remote: input.remote,
      push: false,
      dryRun: input.dryRun,
      name,
      wait: input.wait,
    })),
  );
  return results;
}
