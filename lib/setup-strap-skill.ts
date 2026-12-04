// The built-in setup-strap skill and the rule for preloading it. The canonical
// text lives with the CLI so `strap skills bootstrap` publishes the same copy.
// No server-only import: tests load this module directly, and it carries no
// secrets. The database binding is ensureSetupStrapSkill in lib/skills.ts.
import {
  isRecord,
  validateSkillBundle,
  type SkillBundle,
} from "../packages/strap/src/skills/bundle.ts";
import {
  SETUP_STRAP_SKILL_FILES,
  SETUP_STRAP_SKILL_NAME,
} from "../packages/strap/src/skills/setup-strap.ts";

export { SETUP_STRAP_SKILL_NAME };

export const SETUP_STRAP_SKILL: SkillBundle = validateSkillBundle({
  name: SETUP_STRAP_SKILL_NAME,
  files: SETUP_STRAP_SKILL_FILES,
});

export type SetupSkillLibrary = {
  list(): Promise<{ canManage: boolean; skills: { name: string }[] }>;
  /** Publish a new skill at base revision 0; the server rejects an existing name. */
  publish(bundle: SkillBundle): Promise<unknown>;
};
export type SetupSkillSeed = "seeded" | "present" | "not-permitted";

/**
 * Add setup-strap when the library has no skill by that name. A published
 * setup-strap, edited or archived, always wins and is never replaced.
 */
export async function seedSetupStrapSkill(
  library: SetupSkillLibrary,
): Promise<SetupSkillSeed> {
  const current = await library.list();
  if (current.skills.some((skill) => skill.name === SETUP_STRAP_SKILL_NAME))
    return "present";
  if (!current.canManage) return "not-permitted";
  try {
    await library.publish(SETUP_STRAP_SKILL);
    return "seeded";
  } catch (error) {
    // A concurrent seed or the user's own copy appeared first.
    if (isRecord(error) && error.status === 409) return "present";
    throw error;
  }
}
