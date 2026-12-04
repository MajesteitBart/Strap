import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/app.js";
import {
  createDirectoryLink,
  detectLinkTargets,
  harnessSkillsDirectory,
  LINK_TARGET_IDS,
  linkSkills,
  type CreateLink,
  type LinkTargetReport,
} from "../src/skills/link.js";

// A junction on Windows (no privilege needed), a directory symlink elsewhere.
const junction: CreateLink = async (target, path) => {
  await symlink(target, path, "junction");
  return process.platform === "win32" ? "junction" : "symlink";
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "strap-link-test-"));
  // This exact temporary directory is created and owned by this test.
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "home", ".agents", "skills");
  await mkdir(source, { recursive: true });
  return { root, source, home: join(root, "home") };
}

async function addSkill(source: string, name: string, body = "Do the work.") {
  await mkdir(join(source, name), { recursive: true });
  await writeFile(
    join(source, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: Test skill.\n---\n\n${body}\n`,
  );
}

function actions(report: LinkTargetReport) {
  return Object.fromEntries(report.entries.map((entry) => [entry.name, entry.action]));
}

test("links every skill into a new harness folder and is idempotent", async (t) => {
  const { source, home } = await fixture(t);
  await addSkill(source, "review-code", "Read the diff.");
  await addSkill(source, "write-docs");
  const target = { id: "claude", directory: harnessSkillsDirectory("claude", home) };
  const first = await linkSkills({ source, targets: [target], createLink: junction });
  assert.deepEqual(first.skills, ["review-code", "write-docs"]);
  assert.equal(first.targets[0]!.status, "linked");
  assert.match(first.targets[0]!.detail ?? "", /Created/);
  assert.deepEqual(actions(first.targets[0]!), { "review-code": "link", "write-docs": "link" });
  // The harness reads the canonical files through the link.
  assert.match(
    await readFile(join(target.directory, "review-code", "SKILL.md"), "utf8"),
    /Read the diff/,
  );
  assert.ok((await lstat(join(target.directory, "review-code"))).isSymbolicLink());
  const second = await linkSkills({ source, targets: [target], createLink: junction });
  assert.deepEqual(actions(second.targets[0]!), { "review-code": "unchanged", "write-docs": "unchanged" });
  // A new canonical skill is linked on the next run.
  await addSkill(source, "plan-work");
  const third = await linkSkills({ source, targets: [target], createLink: junction });
  assert.equal(actions(third.targets[0]!)["plan-work"], "link");
});

test("the default link uses a symlink, or a junction on Windows without symlink rights", async (t) => {
  const { source, home } = await fixture(t);
  await addSkill(source, "review-code");
  const directory = join(home, ".gemini", "skills");
  const report = await linkSkills({ source, targets: [{ id: "gemini", directory }] });
  const entry = report.targets[0]!.entries[0]!;
  assert.equal(entry.action, "link");
  if (process.platform !== "win32") assert.equal(entry.kind, "symlink");
  else assert.ok(entry.kind === "symlink" || entry.kind === "junction");
  assert.match(await readFile(join(directory, "review-code", "SKILL.md"), "utf8"), /name: review-code/);
  assert.equal(typeof createDirectoryLink, "function");
});

test("dry-run plans links without creating folders or links", async (t) => {
  const { source, home } = await fixture(t);
  await addSkill(source, "review-code");
  const directory = join(home, ".cursor", "skills");
  const report = await linkSkills({
    source,
    targets: [{ id: "cursor", directory }],
    dryRun: true,
    createLink: junction,
  });
  assert.deepEqual(actions(report.targets[0]!), { "review-code": "link" });
  assert.match(report.targets[0]!.detail ?? "", /Would create/);
  await assert.rejects(access(directory));
});

test("existing folders and links that point elsewhere are conflicts and stay untouched", async (t) => {
  const { root, source, home } = await fixture(t);
  await addSkill(source, "review-code");
  await addSkill(source, "write-docs");
  await addSkill(source, "plan-work");
  const directory = join(home, ".claude", "skills");
  // The user's own real folder with the same name.
  await mkdir(join(directory, "review-code"), { recursive: true });
  await writeFile(join(directory, "review-code", "SKILL.md"), "my own version");
  // A link that points at another copy.
  const elsewhere = join(root, "elsewhere", "write-docs");
  await mkdir(elsewhere, { recursive: true });
  await writeFile(join(elsewhere, "SKILL.md"), "other copy");
  await symlink(elsewhere, join(directory, "write-docs"), "junction");
  const report = await linkSkills({
    source,
    targets: [{ id: "claude", directory }],
    createLink: junction,
  });
  assert.deepEqual(actions(report.targets[0]!), {
    "plan-work": "link",
    "review-code": "conflict",
    "write-docs": "conflict",
  });
  assert.equal(await readFile(join(directory, "review-code", "SKILL.md"), "utf8"), "my own version");
  assert.equal(await readFile(join(directory, "write-docs", "SKILL.md"), "utf8"), "other copy");
  assert.match(
    report.targets[0]!.entries.find((entry) => entry.name === "write-docs")!.detail ?? "",
    /Links to .*elsewhere/,
  );
});

test("reserved and invalid source folders are never linked, and target dot folders are preserved", async (t) => {
  const { root, source, home } = await fixture(t);
  await addSkill(source, "review-code");
  for (const reserved of [".system", "synced", ".trash"]) {
    await mkdir(join(source, reserved), { recursive: true });
    await writeFile(join(source, reserved, "SKILL.md"), "---\nname: reserved\ndescription: x\n---\n");
  }
  await mkdir(join(source, "Not A Skill"), { recursive: true });
  await mkdir(join(source, "no-manifest"), { recursive: true });
  await writeFile(join(source, "README.md"), "Not a skill folder.");
  const outside = join(root, "outside-skill");
  await addSkill(join(root), "outside-skill");
  await symlink(outside, join(source, "escaped"), "junction");
  // An internal alias of another skill folder is linked.
  await symlink(join(source, "review-code"), join(source, "review-alias"), "junction");
  const directory = join(home, ".claude", "skills");
  await mkdir(join(directory, ".system"), { recursive: true });
  await writeFile(join(directory, ".system", "keep.md"), "built in");
  const report = await linkSkills({ source, targets: [{ id: "claude", directory }], createLink: junction });
  assert.deepEqual(report.skills, ["review-alias", "review-code"]);
  assert.deepEqual(
    Object.fromEntries(report.skipped.map((entry) => [entry.name, entry.detail])),
    {
      "Not A Skill": "Not a valid skill name.",
      escaped: "Links outside the skills folder.",
      "no-manifest": "No SKILL.md.",
    },
  );
  assert.equal(await readFile(join(directory, ".system", "keep.md"), "utf8"), "built in");
  await assert.rejects(access(join(directory, "synced")));
});

test("broken links into the source are pruned only with --prune; nothing else is removed", async (t) => {
  const { root, source, home } = await fixture(t);
  await addSkill(source, "review-code");
  await addSkill(source, "retired");
  const directory = join(home, ".claude", "skills");
  await linkSkills({ source, targets: [{ id: "claude", directory }], createLink: junction });
  // The skill leaves the canonical folder, so its link breaks.
  await rm(join(source, "retired"), { recursive: true });
  // A broken link that never pointed into the source.
  const gone = join(root, "gone");
  await mkdir(gone);
  await symlink(gone, join(directory, "foreign"), "junction");
  await rm(gone, { recursive: true });
  // A real folder that only looks unused.
  await mkdir(join(directory, "mine"));
  const target = [{ id: "claude", directory }];
  const report = await linkSkills({ source, targets: target, createLink: junction });
  assert.equal(actions(report.targets[0]!).retired, "stale");
  assert.ok((await lstat(join(directory, "retired"))).isSymbolicLink());
  const preview = await linkSkills({ source, targets: target, prune: true, dryRun: true, createLink: junction });
  assert.equal(actions(preview.targets[0]!).retired, "prune");
  assert.ok((await lstat(join(directory, "retired"))).isSymbolicLink());
  const pruned = await linkSkills({ source, targets: target, prune: true, createLink: junction });
  assert.equal(actions(pruned.targets[0]!).retired, "prune");
  await assert.rejects(lstat(join(directory, "retired")));
  assert.ok((await lstat(join(directory, "foreign"))).isSymbolicLink());
  assert.ok((await lstat(join(directory, "mine"))).isDirectory());
  assert.equal(actions(pruned.targets[0]!)["review-code"], "unchanged");
  assert.equal(actions(pruned.targets[0]!).foreign, undefined);
});

test("a target that is the source, or links to it, is skipped and never written into", async (t) => {
  const { root, source, home } = await fixture(t);
  await addSkill(source, "review-code");
  const linkedDirectory = join(home, ".claude", "skills");
  await mkdir(join(home, ".claude"), { recursive: true });
  await symlink(source, linkedDirectory, "junction");
  await writeFile(join(root, "a-file"), "not a folder");
  const report = await linkSkills({
    source,
    targets: [
      { id: "codex", directory: source },
      { id: "claude", directory: linkedDirectory },
      { id: "custom", directory: join(source, "nested") },
      { id: "custom", directory: join(root, "a-file", "skills") },
    ],
    createLink: junction,
  });
  assert.deepEqual(report.targets.map((target) => target.status), ["skipped", "skipped", "skipped", "skipped"]);
  assert.match(report.targets[3]!.detail ?? "", /Could not create this folder/);
  await assert.rejects(access(join(source, "nested")));
  assert.equal(
    (await readlink(linkedDirectory)).replace(/[\\/]+$/, "").toLowerCase().endsWith("skills"),
    true,
  );
  // The canonical source must itself be a real folder.
  const aliasSource = join(root, "alias-source");
  await symlink(source, aliasSource, "junction");
  await assert.rejects(
    linkSkills({ source: aliasSource, targets: [], createLink: junction }),
    /symlink or junction/,
  );
  await assert.rejects(
    linkSkills({ source: join(root, "missing"), targets: [] }),
    /Skills folder not found/,
  );
});

test("strap skills link runs from the CLI entry point without a Strap connection", async (t) => {
  const { source, home } = await fixture(t);
  await addSkill(source, "review-code");
  const directory = join(home, ".claude", "skills");
  const written: string[] = [];
  const write = process.stdout.write;
  // An unreachable server proves the command never connects.
  const server = process.env.STRAP_MCP_URL;
  process.env.STRAP_MCP_URL = "http://127.0.0.1:9/mcp";
  process.stdout.write = ((chunk: string) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    await run(["skills", "link", "--source", source, "--target-dir", directory, "--json"]);
  } finally {
    process.stdout.write = write;
    if (server === undefined) delete process.env.STRAP_MCP_URL;
    else process.env.STRAP_MCP_URL = server;
  }
  const report = JSON.parse(written.join(""));
  assert.equal(report.dryRun, false);
  assert.deepEqual(report.skills, ["review-code"]);
  assert.equal(report.targets[0].entries[0].action, "link");
  assert.match(await readFile(join(directory, "review-code", "SKILL.md"), "utf8"), /name: review-code/);
});

test("auto-detection picks installed harnesses and skips the canonical folder", async (t) => {
  const { source, home } = await fixture(t);
  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(join(home, ".gemini", "antigravity"), { recursive: true });
  const found = await detectLinkTargets(source, home);
  assert.deepEqual(found.map((target) => target.id), ["claude", "gemini", "antigravity"]);
  assert.ok(LINK_TARGET_IDS.includes("codex"));
});
