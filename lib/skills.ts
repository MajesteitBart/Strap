import { callProcedure, type ProcedureName } from "@/lib/db/procedures";
import { serviceContext } from "@/lib/db/service";
import { log } from "@/lib/observability";
import { seedSetupStrapSkill, type SetupSkillSeed } from "@/lib/setup-strap-skill";
import type { SkillManifest } from "@/lib/skill-extension";
import {
  canonicalSkillContent,
  fileBytes,
  MAX_SKILLS_PER_PROFILE,
  validateSkillBundle,
  validateSkillName,
  validateSkillPath,
  type SkillFile,
  type SkillSummary,
  type StoredSkill,
} from "@/packages/strap/src/skills/bundle";
import { createHash } from "node:crypto";
import "server-only";

export class SkillError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export function validateStrapId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
      value,
    )
  )
    throw new SkillError("A valid strapId is required.", 400);
  return value;
}

export function validateRevision(value: unknown): number {
  if (
    !Number.isSafeInteger(value) ||
    Number(value) < 0 ||
    Number(value) > 2147483646
  )
    throw new SkillError("A valid baseRevision is required.", 400);
  return Number(value);
}

async function rpc(
  name: ProcedureName,
  args: Record<string, unknown>,
): Promise<unknown> {
  const client = serviceContext("lib/skills.ts");
  const { data, error } = await callProcedure(client, name, args);
  if (error) {
    const status = (
      {
        "42501": 403,
        P0002: 404,
        "PT409": 409,
        "22023": 400,
        "54000": 422,
      } as Record<string, number>
    )[error.code];
    throw new SkillError(
      status ? error.message : "The skill library is unavailable. Try again.",
      status ?? 503,
    );
  }
  return data;
}

export async function listSkills(userId: string, strapId: string) {
  return (await rpc("strap_skills_read", {
    p_user_id: userId,
    p_strap_id: validateStrapId(strapId),
  })) as { strapId: string; canManage: boolean; storageBytes: number; skills: SkillSummary[] };
}

export async function getSkill(
  userId: string,
  strapId: string,
  name: string,
  revision?: number,
) {
  return (await rpc("strap_skills_read", {
    p_user_id: userId,
    p_strap_id: validateStrapId(strapId),
    p_name: validateSkillName(name),
    p_revision: revision === undefined ? null : validateRevision(revision),
  })) as { skill: StoredSkill; versions: SkillSummary[] };
}

/**
 * One page of active skills with each file's size and SHA-256 digest over its
 * raw bytes and the start of SKILL.md, as stored at publication. Archived
 * skills are never returned.
 */
export async function listSkillManifests(
  userId: string,
  strapId: string,
  options: { name?: string; after?: string; limit?: number } = {},
) {
  if (
    options.limit !== undefined &&
    (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > MAX_SKILLS_PER_PROFILE)
  )
    throw new SkillError("A valid page size is required.", 400);
  return (await rpc("strap_skill_manifests", {
    p_user_id: userId,
    p_strap_id: validateStrapId(strapId),
    p_name: options.name === undefined ? null : validateSkillName(options.name),
    p_after: options.after === undefined ? null : validateSkillName(options.after),
    p_limit: options.limit ?? null,
  })) as { skills: SkillManifest[]; hasMore: boolean };
}

/** One file of an active skill, as stored: UTF-8 text or canonical base64. */
export async function readSkillFile(
  userId: string,
  strapId: string,
  name: string,
  path: string,
) {
  return (await rpc("strap_skill_file", {
    p_user_id: userId,
    p_strap_id: validateStrapId(strapId),
    p_name: validateSkillName(name),
    p_path: validateSkillPath(path),
  })) as Pick<SkillFile, "path" | "content" | "encoding"> & { revision: number };
}

export async function publishSkill(
  userId: string,
  strapId: string,
  name: string,
  baseRevision: unknown,
  input: unknown,
  archived = false,
): Promise<StoredSkill> {
  validateStrapId(strapId);
  validateSkillName(name);
  validateRevision(baseRevision);
  let bundle;
  try {
    // Publication applies the strict frontmatter rules, so every newly
    // published skill can be served through the MCP Skills extension.
    bundle = input === null && archived ? null : validateSkillBundle(input, { strict: true });
  } catch (error) {
    throw new SkillError(
      error instanceof Error ? error.message : "Invalid skill bundle.",
      400,
    );
  }
  if (bundle && bundle.name !== name)
    throw new SkillError(
      "The name in SKILL.md must match the skill being published.",
      400,
    );
  return (await rpc("strap_skill_publish", {
    p_user_id: userId,
    p_strap_id: strapId,
    p_name: name,
    p_base_revision: baseRevision,
    p_description: bundle?.description ?? null,
    p_files: bundle?.files ?? null,
    p_digest: bundle
      ? createHash("sha256").update(canonicalSkillContent(bundle)).digest("hex")
      : null,
    p_byte_count: bundle
      ? bundle.files.reduce((size, file) => size + fileBytes(file).length, 0)
      : null,
    p_archived: archived,
  })) as StoredSkill;
}

/** Add the built-in setup-strap skill when the library has none. Never overwrites. */
export function ensureSetupStrapSkill(
  userId: string,
  strapId: string,
): Promise<SetupSkillSeed> {
  return seedSetupStrapSkill({
    list: () => listSkills(userId, strapId),
    publish: (bundle) => publishSkill(userId, strapId, bundle.name, 0, bundle),
  });
}

/** Preload setup-strap for a Personal Strap. A failure never blocks provisioning. */
export async function preloadSetupStrapSkill(
  userId: string,
  strapId: string,
): Promise<void> {
  try {
    await ensureSetupStrapSkill(userId, strapId);
  } catch (error) {
    log.warn("skills.setup_strap_preload_failed", {
      userId,
      status: error instanceof SkillError ? error.status : undefined,
    });
  }
}
