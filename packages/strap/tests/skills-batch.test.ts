import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, open, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { MAX_SKILLS_PER_PROFILE } from "../src/skills/bundle.js";
import {
  inspectSkillDirectory,
  MAX_LEDGER_BYTES,
  readLedger,
  readSkillDirectory,
  saveLedger,
  skillDigest,
  type SyncLedger,
} from "../src/skills/files.js";
import { deviceLogin } from "../src/auth/device.js";
import { connectStrap } from "../src/mcp/client.js";
import { startFakeStrap, useTemporaryConfig, virtualClock } from "./helpers/fake-strap.js";
import {
  publishRetryDelay,
  pushSkill,
  pushSkills,
  syncSkills,
  type SyncResult,
} from "../src/skills/sync.js";
import { mcpSkillRemote, parseSkillsCommand, SKILL_TOOL_TIMEOUT_MS } from "../src/skills/command.js";
import { bundleOf, memoryRemote, stored, tempRoot, writeSkill } from "./skill-fixtures.js";

function byName(results: SyncResult[]) {
  return Object.fromEntries(results.map((result) => [result.name, result]));
}

async function sparseFile(path: string, bytes: number) {
  const handle = await open(path, "w");
  try {
    await handle.truncate(bytes);
  } finally {
    await handle.close();
  }
}

test("batch push skips oversized and invalid skills with a reason and publishes valid siblings", async (t) => {
  const root = join(await tempRoot(t), "skills");
  await writeSkill(root, "alpha");
  await writeSkill(root, "beta");
  // The real-world case: a 162 MiB media file inside a skill folder.
  await writeSkill(root, "media-kit");
  await mkdir(join(root, "media-kit", "media"));
  await sparseFile(join(root, "media-kit", "media", "demo.mp4"), 162 * 1024 * 1024);
  // Many files that together pass the 10 MiB bundle limit.
  await writeSkill(root, "big-bundle");
  for (let index = 0; index < 6; index++)
    await writeFile(join(root, "big-bundle", `part-${index}.txt`), "x".repeat(1800 * 1024));
  await mkdir(join(root, "notes"));
  await writeFile(join(root, "notes", "todo.md"), "Not a skill.");
  await mkdir(join(root, "Bad Name"));
  for (const reserved of [".system", "synced"]) await mkdir(join(root, reserved));
  await writeFile(join(root, "README.md"), "Index of skills.");
  const { remote, published, store } = memoryRemote();

  const blocked = byName(await pushSkills({ root, server: "server", remote }));
  assert.equal(published.length, 0);
  assert.equal(blocked["media-kit"]?.action, "invalid");
  assert.equal(blocked.alpha?.action, "publish");
  assert.match(blocked.alpha?.detail ?? "", /Not applied/);

  const preview = byName(await pushSkills({ root, server: "server", remote, skipInvalid: true, dryRun: true }));
  assert.equal(preview.alpha?.action, "publish");
  assert.equal(published.length, 0);

  const results = await pushSkills({ root, server: "server", remote, skipInvalid: true });
  const result = byName(results);
  assert.deepEqual(published.sort(), ["alpha", "beta"]);
  assert.equal(result.alpha?.action, "publish");
  assert.equal(result.beta?.action, "publish");
  assert.equal(result["media-kit"]?.action, "skip");
  assert.match(result["media-kit"]?.detail ?? "", /media\/demo\.mp4 is 162\.0 MiB.*2\.0 MiB/);
  assert.equal(result["big-bundle"]?.action, "skip");
  assert.match(result["big-bundle"]?.detail ?? "", /10\.0 MiB bundle limit/);
  assert.equal(result.notes?.action, "skip");
  assert.match(result.notes?.detail ?? "", /SKILL\.md/);
  assert.equal(result["Bad Name"]?.action, "skip");
  assert.match(result["Bad Name"]?.detail ?? "", /not a valid skill name/);
  for (const ignored of [".system", "synced", "README.md"]) assert.equal(result[ignored], undefined);
  assert.equal(store.size, 2);
  const ledger = JSON.parse(await readFile(join(root, ".strap-skills.json"), "utf8"));
  assert.deepEqual(Object.keys(ledger.skills).sort(), ["alpha", "beta"]);

  // A second run publishes nothing new; an edit publishes on the recorded base.
  await writeSkill(root, "beta", "Updated steps.");
  const again = byName(await pushSkills({ root, server: "server", remote, skipInvalid: true }));
  assert.equal(again.alpha?.action, "unchanged");
  assert.equal(again.beta?.action, "publish");
  assert.equal(store.get("beta")?.revision, 2);
});

test("batch push stops on a conflict, a missing folder, or the profile skill limit", async (t) => {
  const base = await tempRoot(t);
  const root = join(base, "skills");
  await writeSkill(root, "alpha");
  await writeSkill(root, "beta");
  const { remote, store, published } = memoryRemote();
  // Another device already published a different alpha.
  store.set("alpha", stored(bundleOf("alpha", "Remote steps."), 1));
  const conflict = byName(await pushSkills({ root, server: "server", remote, skipInvalid: true }));
  assert.equal(conflict.alpha?.action, "conflict");
  assert.match(conflict.alpha?.detail ?? "", /--base-revision 1/);
  assert.equal(published.length, 0);

  store.clear();
  for (let index = 0; index < MAX_SKILLS_PER_PROFILE - 1; index++)
    store.set(`existing-${index}`, stored(bundleOf(`existing-${index}`), 1, index % 2 === 0));
  await assert.rejects(
    pushSkills({ root, server: "server", remote }),
    /Publishing 2 new skills would pass the limit of 250 skills per profile \(249 already/,
  );
  assert.equal(published.length, 0);
  await assert.rejects(
    pushSkills({ root: join(base, "missing"), server: "server", remote }),
    /Skills directory not found/,
  );
  await assert.rejects(access(join(base, "missing")));
});

test("rate-limited publications wait for the stated delay; other rejections are reported per skill", async (t) => {
  const root = join(await tempRoot(t), "skills");
  await writeSkill(root, "alpha");
  await writeSkill(root, "beta");
  const { remote, failOnce, published } = memoryRemote();
  const waits: number[] = [];
  failOnce(new Error("MCP error -32000: Too many publications. Try again in 3 seconds."));
  const results = byName(
    await pushSkills({ root, server: "server", remote, wait: async (ms) => void waits.push(ms) }),
  );
  assert.deepEqual(waits, [3000]);
  assert.equal(results.alpha?.action, "publish");
  assert.deepEqual(published.sort(), ["alpha", "beta"]);
  assert.equal(publishRetryDelay(new Error("Too many publications. Try again shortly.")), 30);
  assert.equal(publishRetryDelay(new Error("Library storage is full.")), undefined);

  await writeSkill(root, "gamma");
  await writeSkill(root, "alpha", "Changed.");
  failOnce(new Error("Library storage is full (128 MiB including history)."));
  const partial = byName(await pushSkills({ root, server: "server", remote }));
  assert.equal(partial.alpha?.action, "failed");
  assert.match(partial.alpha?.detail ?? "", /storage is full/);
  assert.equal(partial.gamma?.action, "publish");
});

test("--follow-internal-links reads links that stay inside the skills root and rejects the rest", async (t) => {
  const base = await tempRoot(t);
  const root = join(base, "skills");
  const outside = join(base, "outside");
  // better-auth holds a nested skill that a sibling folder links to.
  await writeSkill(root, "better-auth");
  await writeSkill(join(root, "better-auth"), "best-practices");
  await writeFile(
    join(root, "better-auth", "best-practices", "SKILL.md"),
    "---\nname: better-auth-best-practices\ndescription: Linked skill.\n---\n\nUse sessions.\n",
  );
  await symlink(join(root, "better-auth", "best-practices"), join(root, "better-auth-best-practices"), "junction");
  // A skill that links to shared references inside the root.
  await writeSkill(root, "uses-shared");
  await mkdir(join(root, "better-auth", "references"));
  await writeFile(join(root, "better-auth", "references", "guide.md"), "Shared guide.");
  await symlink(join(root, "better-auth", "references"), join(root, "uses-shared", "references"), "junction");
  // Unsafe links.
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "secret.txt"), "outside data");
  await writeSkill(root, "escapes");
  await symlink(outside, join(root, "escapes", "data"), "junction");
  await mkdir(join(root, ".private"));
  await writeFile(join(root, ".private", "token.txt"), "hidden");
  await writeSkill(root, "hidden-link");
  await symlink(join(root, ".private"), join(root, "hidden-link", "data"), "junction");
  await mkdir(join(root, "vendor", "node_modules", "pkg"), { recursive: true });
  await writeSkill(root, "deps-link");
  await symlink(join(root, "vendor", "node_modules", "pkg"), join(root, "deps-link", "deps"), "junction");
  await writeSkill(root, "loops");
  await symlink(join(root, "loops"), join(root, "loops", "again"), "junction");
  await writeSkill(root, "pycache");
  await mkdir(join(root, "pycache", "__pycache__"));
  const linkRoot = { linkRoot: root };

  await assert.rejects(readSkillDirectory(join(root, "better-auth-best-practices")), /symlink or junction/);
  await assert.rejects(readSkillDirectory(join(root, "uses-shared")), /symlink or junction/);
  const linked = await inspectSkillDirectory(join(root, "better-auth-best-practices"), [], "better-auth-best-practices", linkRoot);
  assert.equal(linked?.linked, true);
  assert.equal(linked?.bundle.name, "better-auth-best-practices");
  const shared = await inspectSkillDirectory(join(root, "uses-shared"), [], "uses-shared", linkRoot);
  assert.deepEqual(shared?.bundle.files.map((file) => file.path), ["SKILL.md", "references/guide.md"]);
  const plain = await inspectSkillDirectory(join(root, "better-auth"), [], "better-auth", linkRoot);
  assert.equal(plain?.linked, false);

  await assert.rejects(readSkillDirectory(join(root, "escapes"), [], "escapes", linkRoot), /leaves the skills directory/);
  await assert.rejects(readSkillDirectory(join(root, "hidden-link"), [], "hidden-link", linkRoot), /hidden, dependency/);
  await assert.rejects(readSkillDirectory(join(root, "deps-link"), [], "deps-link", linkRoot), /hidden, dependency/);
  await assert.rejects(readSkillDirectory(join(root, "loops"), [], "loops", linkRoot), /loop/);
  await assert.rejects(readSkillDirectory(join(root, "pycache"), [], "pycache", linkRoot), /Python cache/);
  // The skill must sit inside the declared root.
  await assert.rejects(readSkillDirectory(outside, [], "outside", linkRoot), /must be inside/);

  const { remote, published, store } = memoryRemote();
  await assert.rejects(
    pushSkill({ directory: join(root, "better-auth-best-practices"), server: "server", remote }),
    /symlink or junction/,
  );
  const result = await pushSkill({
    directory: join(root, "better-auth-best-practices"),
    server: "server",
    remote,
    followInternalLinks: true,
  });
  assert.equal(result.action, "publish");
  assert.deepEqual(published, ["better-auth-best-practices"]);

  const batch = byName(
    await pushSkills({ root, server: "server", remote, skipInvalid: true, followInternalLinks: true }),
  );
  assert.equal(batch["uses-shared"]?.action, "publish");
  assert.equal(batch["better-auth-best-practices"]?.action, "unchanged");
  for (const unsafe of ["escapes", "hidden-link", "deps-link", "loops", "pycache"])
    assert.equal(batch[unsafe]?.action, "skip", unsafe);
  assert.equal(store.has("escapes"), false);
  // Without the flag a linked folder is reported with a hint, not followed.
  const strict = byName(await pushSkills({ root, server: "server", remote, skipInvalid: true, dryRun: true }));
  assert.match(strict["better-auth-best-practices"]?.detail ?? "", /--follow-internal-links/);
  assert.match(strict["uses-shared"]?.detail ?? "", /symlink or junction/);
  assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "outside data");
});

test("sync reads internal links when asked but never replaces a linked skill", async (t) => {
  const root = join(await tempRoot(t), "skills");
  await writeSkill(root, "shared-source");
  await writeSkill(join(root, "shared-source"), "alias");
  await writeFile(join(root, "shared-source", "alias", "SKILL.md"), bundleOf("alias").files[0]!.content);
  await symlink(join(root, "shared-source", "alias"), join(root, "alias"), "junction");
  const { remote, store } = memoryRemote();
  await pushSkill({ directory: join(root, "alias"), server: "server", remote, followInternalLinks: true });
  await assert.rejects(syncSkills({ root, server: "server", remote, push: false }), /symlink or junction/);
  assert.equal(
    (await syncSkills({ root, server: "server", remote, push: false, followInternalLinks: true }))[0]?.action,
    "unchanged",
  );
  store.set("alias", stored(bundleOf("alias", "Published elsewhere."), 2));
  const results = await syncSkills({ root, server: "server", remote, push: false, followInternalLinks: true });
  assert.equal(results[0]?.action, "conflict");
  assert.match(results[0]?.detail ?? "", /linked folders/);
  assert.match(await readFile(join(root, "shared-source", "alias", "SKILL.md"), "utf8"), /Do the work/);
  // A local edit made through the link can still be published by sync.
  await writeFile(join(root, "shared-source", "alias", "SKILL.md"), bundleOf("alias", "Local edit.").files[0]!.content);
  store.set("alias", stored(bundleOf("alias"), 1));
  assert.equal(store.get("alias")!.digest, skillDigest(bundleOf("alias")));
  const pushed = await syncSkills({ root, server: "server", remote, push: true, followInternalLinks: true });
  assert.equal(pushed[0]?.action, "publish");
  assert.match((await remote.get("alias")).files[0]!.content, /Local edit/);
});

test("the profile limit is 250 skills in the CLI and in library responses", async () => {
  assert.equal(MAX_SKILLS_PER_PROFILE, 250);
  assert.equal(SKILL_TOOL_TIMEOUT_MS, 180_000);
  const seenTimeouts: number[] = [];
  const fakeClient = (count: number) =>
    ({
      async callTool(_params: unknown, _schema: unknown, options?: { timeout?: number }) {
        if (options?.timeout !== undefined) seenTimeouts.push(options.timeout);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                strapId: "profile-a",
                canManage: true,
                skills: Array.from({ length: count }, (_, index) => ({ name: `skill-${index}`, archived: false })),
              }),
            },
          ],
        };
      },
    }) as unknown as Client;
  assert.equal((await mcpSkillRemote(fakeClient(250)).list()).skills.length, 250);
  assert.deepEqual(seenTimeouts, [SKILL_TOOL_TIMEOUT_MS]);
  await assert.rejects(mcpSkillRemote(fakeClient(251)).list(), /Invalid skill library response/);
  const rejecting = {
    async callTool() {
      throw new Error("MCP error -32000: This library has reached its 250 skill limit.");
    },
  } as unknown as Client;
  await assert.rejects(mcpSkillRemote(rejecting).list(), /rejected by Strap: This library has reached its 250 skill limit/);
});

test("a single push refuses a new skill once the library is full", async (t) => {
  const root = join(await tempRoot(t), "skills");
  await writeSkill(root, "one-more");
  const { remote, store } = memoryRemote();
  for (let index = 0; index < MAX_SKILLS_PER_PROFILE; index++)
    store.set(`existing-${index}`, stored(bundleOf(`existing-${index}`), 1));
  await assert.rejects(
    pushSkill({ directory: join(root, "one-more"), server: "server", remote }),
    /already has 250 skills/,
  );
});

test("CLI options for batch push, links, and bootstrap parse strictly", () => {
  const home = "/home/test";
  const batch = parseSkillsCommand(["push", "~/skills", "--all", "--skip-oversized", "--follow-internal-links"], home);
  assert.equal(batch.all, true);
  assert.equal(batch.skipInvalid, true);
  assert.equal(batch.followInternalLinks, true);
  assert.equal(batch.root, join(home, "skills"));
  const link = parseSkillsCommand(["link", "--targets", "claude,gemini", "--target-dir", "~/x", "--target-dir", "~/y"], home);
  assert.deepEqual(
    link.linkTargets?.map((target) => target.directory),
    [join(home, ".claude", "skills"), join(home, ".gemini", "skills"), join(home, "x"), join(home, "y")],
  );
  assert.equal(link.source, join(home, ".agents", "skills"));
  assert.equal(parseSkillsCommand(["link", "--prune", "--dry-run"], home).linkTargets, undefined);
  const sync = parseSkillsCommand(["sync", "--global", "--link", "claude"], home);
  assert.equal(sync.root, join(home, ".agents", "skills"));
  assert.deepEqual(sync.linkTargets?.map((target) => target.id), ["claude"]);
  assert.equal(parseSkillsCommand(["bootstrap", "--global"], home).root, join(home, ".agents", "skills"));
  for (const args of [
    ["push", "dir", "--skip-invalid"],
    ["push", "dir", "--all", "--base-revision", "1"],
    ["push", "dir", "--all", "--skip-invalid", "--skip-oversized"],
    ["link", "--targets", "notepad"],
    ["link", "name"],
    ["list", "--link", "claude"],
    ["bootstrap", "--follow-internal-links"],
    ["bootstrap", "setup-strap"],
    ["pull", "--prune"],
    ["sync", "--link"],
  ])
    assert.throws(() => parseSkillsCommand(args, home), args.join(" "));
});

test("a 250-skill ledger with multiple executable paths writes and reads back cleanly", async (t) => {
  const root = join(await tempRoot(t), "skills");
  await mkdir(root, { recursive: true });
  const digest = "a".repeat(64);
  const ledger: SyncLedger = { version: 1, server: "https://strap.example/mcp", strapId: "profile-a", skills: {} };
  for (let i = 0; i < MAX_SKILLS_PER_PROFILE; i += 1) {
    const name = `skill-${String(i).padStart(3, "0")}`;
    ledger.skills[name] = {
      revision: 1,
      digest,
      executables: Array.from({ length: 8 }, (_, j) => `scripts/run-task-${j}-for-${name}.sh`),
      archived: false,
    };
  }
  const size = Buffer.byteLength(JSON.stringify(ledger, null, 2) + "\n", "utf8");
  assert.ok(size > 128 * 1024, `expected ledger > 128 KiB, got ${size}`);
  assert.ok(size <= MAX_LEDGER_BYTES);
  await saveLedger(root, ledger);
  const reloaded = await readLedger(root, "https://strap.example/mcp", "profile-a");
  assert.equal(Object.keys(reloaded.skills).length, MAX_SKILLS_PER_PROFILE);
  assert.equal(reloaded.skills["skill-249"]?.executables.length, 8);
});

test("follow-internal-links permits sibling directory aliases while still rejecting ancestor loops", async (t) => {
  const root = join(await tempRoot(t), "skills");
  const skill = join(root, "aliased-skill");
  await mkdir(join(skill, "scripts"), { recursive: true });
  await writeFile(
    join(skill, "SKILL.md"),
    "---\nname: aliased-skill\ndescription: Skill with a sibling directory alias.\n---\n\n# Aliased\n",
  );
  await writeFile(join(skill, "scripts", "run.sh"), "#!/bin/sh\necho ok\n");
  // Sibling alias: tools -> scripts (not an ancestor cycle).
  await symlink(join(skill, "scripts"), join(skill, "tools"), "junction");

  const inspected = await inspectSkillDirectory(skill, [], "aliased-skill", { linkRoot: root });
  assert.ok(inspected);
  assert.equal(inspected.linked, true);
  const paths = inspected.bundle.files.map((file) => file.path).sort();
  assert.deepEqual(paths, ["SKILL.md", "scripts/run.sh", "tools/run.sh"]);

  // Ancestor loop inside the same tree must still fail.
  await symlink(skill, join(skill, "scripts", "back-to-root"), "junction");
  await assert.rejects(
    inspectSkillDirectory(skill, [], "aliased-skill", { linkRoot: root }),
    /loop/,
  );
});

test("syncing a full 250-skill library through MCP survives HTTP 429 rate limits", async (t) => {
  await useTemporaryConfig(t);
  const root = join(await tempRoot(t), "skills");
  const library = new Map(
    Array.from({ length: MAX_SKILLS_PER_PROFILE }, (_, i) => {
      const name = `skill-${String(i).padStart(3, "0")}`;
      return [name, stored(bundleOf(name), 1)] as const;
    }),
  );
  let windowCount = 0;
  let rateLimitHits = 0;
  const sleeps: number[] = [];
  const strap = await startFakeStrap(t);
  await deviceLogin(strap.mcpUrl, { ...virtualClock(), write: () => undefined });

  // Intercept MCP POST calls with a strict 120-request window that resets when the CLI waits out Retry-After.
  const throttledFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === strap.mcpUrl && init?.method === "POST") {
      windowCount += 1;
      if (windowCount > 120) {
        rateLimitHits += 1;
        return new Response(JSON.stringify({ error: "Too many requests." }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "1" },
        });
      }
      const rpc = JSON.parse(String(init.body ?? "{}")) as {
        id?: number | string;
        method?: string;
        params?: { name?: string; arguments?: { name?: string } };
      };
      if (rpc.method === "tools/call") {
        const toolName = rpc.params?.name;
        if (toolName === "strap_list_skills") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{
                type: "text",
                text: JSON.stringify({
                  strapId: "profile-a",
                  canManage: true,
                  skills: [...library.values()].map((skill) => ({ name: skill.name, archived: false })),
                }),
              }],
            },
          });
        }
        if (toolName === "strap_export_skill") {
          const skill = library.get(String(rpc.params?.arguments?.name ?? ""));
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: JSON.stringify({ skill }) }] },
          });
        }
      }
    }
    return fetch(input, init);
  };

  const connection = await connectStrap(strap.mcpUrl, {
    fetchFn: throttledFetch,
    session: {
      sleep: async (ms) => {
        sleeps.push(ms);
        windowCount = 0;
      },
    },
  });
  try {
    const results = await syncSkills({
      root,
      server: strap.mcpUrl,
      remote: mcpSkillRemote(connection.client),
      push: false,
      dryRun: true,
      wait: async () => undefined,
    });
    assert.equal(results.length, MAX_SKILLS_PER_PROFILE);
    assert.ok(results.every((entry) => entry.action === "install"));
    assert.ok(rateLimitHits >= 2, `expected at least 2 rate-limit windows for 250 skills, got ${rateLimitHits}`);
    assert.equal(sleeps.length, rateLimitHits);
  } finally {
    await connection.close();
  }
});

test("a 60-second Retry-After hands off to the skill retry loop without stalling inside transport fetch", async (t) => {
  await useTemporaryConfig(t);
  const root = join(await tempRoot(t), "skills");
  const skill = stored(bundleOf("alpha"), 1);
  let exportAttempts = 0;
  const sessionSleeps: number[] = [];
  const syncWaits: number[] = [];
  const strap = await startFakeStrap(t);
  await deviceLogin(strap.mcpUrl, { ...virtualClock(), write: () => undefined });

  const throttledFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === strap.mcpUrl && init?.method === "POST") {
      const rpc = JSON.parse(String(init.body ?? "{}")) as {
        id?: number | string;
        method?: string;
        params?: { name?: string };
      };
      if (rpc.method === "tools/call") {
        if (rpc.params?.name === "strap_list_skills") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ strapId: "profile-a", canManage: true, skills: [{ name: "alpha", archived: false }] }) }],
            },
          });
        }
        if (rpc.params?.name === "strap_export_skill") {
          exportAttempts += 1;
          if (exportAttempts === 1) {
            return new Response(JSON.stringify({ error: "Too many requests." }), {
              status: 429,
              headers: { "Content-Type": "application/json", "Retry-After": "60" },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: JSON.stringify({ skill }) }] },
          });
        }
      }
    }
    return fetch(input, init);
  };

  const connection = await connectStrap(strap.mcpUrl, {
    fetchFn: throttledFetch,
    session: { sleep: async (ms) => { sessionSleeps.push(ms); } },
  });
  try {
    const results = await syncSkills({
      root,
      server: strap.mcpUrl,
      remote: mcpSkillRemote(connection.client),
      push: false,
      dryRun: true,
      wait: async (ms) => { syncWaits.push(ms); },
    });
    assert.equal(results.length, 1);
    assert.equal(results[0]?.action, "install");
    assert.deepEqual(sessionSleeps, []);
    assert.deepEqual(syncWaits, [60_000]);
  } finally {
    await connection.close();
  }
});
