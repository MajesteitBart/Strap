import test from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { validateSkillBundle } from "../src/skills/bundle.js";
import { LINK_TARGETS, LINK_TARGET_IDS, type LinkTargetId } from "../src/skills/link.js";
import { parseSkillsCommand } from "../src/skills/command.js";
import {
  SETUP_STRAP_SKILL_FILES,
  SETUP_STRAP_SKILL_MARKDOWN,
  SETUP_STRAP_SKILL_NAME,
} from "../src/skills/setup-strap.js";
import { bootstrapSetupSkill } from "../src/skills/sync.js";
import { parseProfileCommand } from "../src/profile/command.js";
import { parseVaultCommand } from "../src/vault/command.js";
import { bundleOf, memoryRemote, stored, tempRoot } from "./skill-fixtures.js";

const home = "/home/test";

function shellCommands(markdown: string): string[][] {
  const commands: string[][] = [];
  for (const block of markdown.matchAll(/```sh\n([\s\S]*?)```/g))
    for (const line of block[1]!.split("\n")) {
      if (!line.trim()) continue;
      const words = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
      commands.push(words);
    }
  return commands;
}

test("setup-strap is a valid portable skill bundle without em dashes", () => {
  const bundle = validateSkillBundle({ name: SETUP_STRAP_SKILL_NAME, files: SETUP_STRAP_SKILL_FILES });
  assert.equal(bundle.name, "setup-strap");
  assert.ok(bundle.description.length <= 1024);
  assert.match(bundle.description, /^Set up Strap on this device/);
  assert.equal(SETUP_STRAP_SKILL_MARKDOWN.includes(String.fromCharCode(0x2014)), false);
  assert.equal(bundle.files.length, 1);
  for (const step of [
    "## 1. Pick the agent harnesses",
    "## 2. Sign in once",
    "## 3. Sync the always-on profile",
    "## 4. Sync shared skills and link the harnesses",
    "## 5. Keep secrets in Strap Vault",
  ])
    assert.ok(SETUP_STRAP_SKILL_MARKDOWN.includes(step), step);
  for (const command of ["strap login --device", "strap profile sync", "strap skills sync --global", "strap skills link --targets", "strap vault folders", "strap vault list", "strap vault schema"])
    assert.ok(SETUP_STRAP_SKILL_MARKDOWN.includes(command), command);
});

test("every CLI command in setup-strap parses with the shipped parsers", () => {
  const commands = shellCommands(SETUP_STRAP_SKILL_MARKDOWN);
  assert.ok(commands.length >= 10);
  for (const words of commands) {
    assert.equal(words[0], "strap", words.join(" "));
    const [group, ...rest] = words.slice(1);
    if (group === "skills") parseSkillsCommand(rest, home);
    else if (group === "profile") parseProfileCommand(rest, home);
    else if (group === "vault") parseVaultCommand(rest);
    else assert.ok(["login", "doctor"].includes(group!) && rest.length === 0, words.join(" "));
  }
});

test("the harness table matches the link targets the CLI knows", () => {
  const rows = [...SETUP_STRAP_SKILL_MARKDOWN.matchAll(/^\| ([^|]+) \| `([^`]+)` \| (?:`([a-z]+)`|None\. This is the canonical folder\.) \|$/gm)];
  assert.equal(rows.length, LINK_TARGET_IDS.length);
  for (const [, label, folder, id] of rows) {
    const target = (id ?? "codex") as LinkTargetId;
    assert.ok(LINK_TARGET_IDS.includes(target), target);
    assert.equal(LINK_TARGETS[target].label, label!.trim());
    assert.equal(folder, `~/${LINK_TARGETS[target].path.join("/")}`);
  }
});

test("bootstrap adds setup-strap once, installs it, and never replaces a published copy", async (t) => {
  const root = join(await tempRoot(t), "skills");
  const { remote, store, published } = memoryRemote();
  const preview = await bootstrapSetupSkill({ root, server: "server", remote, dryRun: true });
  assert.deepEqual(preview.map((result) => result.action), ["publish", "install"]);
  assert.equal(published.length, 0);
  await assert.rejects(access(root));

  const first = await bootstrapSetupSkill({ root, server: "server", remote });
  assert.deepEqual(first.map((result) => result.action), ["publish", "install"]);
  assert.equal(store.get("setup-strap")?.revision, 1);
  assert.equal(
    await readFile(join(root, "setup-strap", "SKILL.md"), "utf8"),
    SETUP_STRAP_SKILL_MARKDOWN,
  );
  const second = await bootstrapSetupSkill({ root, server: "server", remote });
  assert.deepEqual(second.map((result) => result.action), ["unchanged"]);
  assert.equal(published.length, 1);

  // A customized copy from the user's library wins on a fresh device.
  const custom = memoryRemote();
  const mine = bundleOf("setup-strap", "My own setup steps.");
  custom.store.set("setup-strap", stored(mine, 4));
  const otherRoot = join(await tempRoot(t), "skills");
  const installed = await bootstrapSetupSkill({ root: otherRoot, server: "server", remote: custom.remote });
  assert.deepEqual(installed.map((result) => result.action), ["install"]);
  assert.equal(custom.published.length, 0);
  assert.match(await readFile(join(otherRoot, "setup-strap", "SKILL.md"), "utf8"), /My own setup steps/);

  custom.store.set("setup-strap", stored(mine, 5, true));
  const archived = await bootstrapSetupSkill({ root: otherRoot, server: "server", remote: custom.remote });
  assert.equal(archived[0]?.action, "unchanged");
  assert.match(archived[0]?.detail ?? "", /archived/);
  assert.equal(custom.published.length, 0);

  const member = memoryRemote({ canManage: false });
  await assert.rejects(
    bootstrapSetupSkill({ root: join(await tempRoot(t), "skills"), server: "server", remote: member.remote }),
    /cannot publish skills/,
  );
});
