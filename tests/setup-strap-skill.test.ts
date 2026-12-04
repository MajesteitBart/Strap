import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  SETUP_STRAP_SKILL,
  SETUP_STRAP_SKILL_NAME,
  seedSetupStrapSkill,
  type SetupSkillLibrary,
} from "../lib/setup-strap-skill.ts";
import {
  MAX_SKILL_LIBRARY_BYTES,
  MAX_SKILLS_PER_PROFILE,
  validateSkillBundle,
} from "../packages/strap/src/skills/bundle.ts";
import { SKILL_PUBLISH_RATE_LIMIT, SKILL_TOOLS } from "../lib/skill-tools.ts";

function library(skills: { name: string }[], canManage = true) {
  const published: string[] = [];
  let fail: unknown;
  const value: SetupSkillLibrary = {
    async list() {
      return { canManage, skills };
    },
    async publish(bundle) {
      if (fail) throw fail;
      published.push(bundle.name);
      return {};
    },
  };
  return { value, published, failWith: (error: unknown) => void (fail = error) };
}

test("the preloaded setup-strap skill validates and carries no em dashes", () => {
  assert.equal(SETUP_STRAP_SKILL.name, "setup-strap");
  assert.deepEqual(validateSkillBundle(JSON.parse(JSON.stringify(SETUP_STRAP_SKILL))), SETUP_STRAP_SKILL);
  const text = SETUP_STRAP_SKILL.files[0]!.content;
  assert.equal(text.includes(String.fromCharCode(0x2014)), false);
  assert.match(text, /strap login/);
  assert.match(text, /strap skills link --targets/);
  assert.match(text, /strap vault schema/);
});

test("seeding adds setup-strap only when missing and never overwrites a user's copy", async () => {
  const empty = library([{ name: "review-code" }]);
  assert.equal(await seedSetupStrapSkill(empty.value), "seeded");
  assert.deepEqual(empty.published, [SETUP_STRAP_SKILL_NAME]);

  const existing = library([{ name: SETUP_STRAP_SKILL_NAME }]);
  assert.equal(await seedSetupStrapSkill(existing.value), "present");
  assert.deepEqual(existing.published, []);

  const member = library([], false);
  assert.equal(await seedSetupStrapSkill(member.value), "not-permitted");
  assert.deepEqual(member.published, []);

  // The server rejects a base-revision-0 publish of an existing name with 409.
  const raced = library([]);
  raced.failWith(Object.assign(new Error("The skill changed."), { status: 409 }));
  assert.equal(await seedSetupStrapSkill(raced.value), "present");

  const broken = library([]);
  broken.failWith(Object.assign(new Error("The skill library is unavailable."), { status: 503 }));
  await assert.rejects(seedSetupStrapSkill(broken.value), /unavailable/);
});

test("skill library limits agree across the CLI, MCP tools, and the latest SQL function", () => {
  assert.equal(MAX_SKILLS_PER_PROFILE, 250);
  assert.equal(MAX_SKILL_LIBRARY_BYTES, 134217728);
  assert.ok(SKILL_PUBLISH_RATE_LIMIT >= 60);
  assert.match(
    SKILL_TOOLS.find((tool) => tool.name === "strap_publish_skill")!.description,
    /up to 250 skills/,
  );
  const migration = readdirSync("db/migrations")
    .filter((file) => /^\d{4}_.*\.sql$/.test(file))
    .sort()
    .reverse()
    .map((file) => readFileSync(`db/migrations/${file}`, "utf8").replace(/\r\n/g, "\n"))
    .find((sql) => sql.includes("FUNCTION public.strap_skill_publish("));
  assert.ok(migration);
  const definition = (sql: string) =>
    /FUNCTION public\.strap_skill_publish\([\s\S]*?\n\$\$;/.exec(sql)?.[0];
  const latest = definition(migration!);
  assert.ok(latest?.includes(`>= ${MAX_SKILLS_PER_PROFILE} then`));
  assert.ok(latest?.includes(`v_limit constant bigint := ${MAX_SKILL_LIBRARY_BYTES};`));
  // db/functions/baseline.sql is the reference copy of the current definition.
  const reference = definition(readFileSync("db/functions/baseline.sql", "utf8").replace(/\r\n/g, "\n"));
  assert.equal(reference, latest);
});
