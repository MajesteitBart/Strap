import assert from "node:assert/strict";
import * as nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import * as procedures from "../../lib/db/procedures.ts";
import {
  encodeSkillFile,
  fileBytes,
  validateSkillBundle,
  type SkillBundle,
  type SkillFile,
} from "../../packages/strap/src/skills/bundle.ts";
import * as bundleModule from "../../packages/strap/src/skills/bundle.ts";
import { loadMcpModules, loadModule, silentLog } from "../mcp-module-loader.ts";
import { createTestDatabase, databaseTestsEnabled, sqlState } from "./harness.ts";

const sha256 = (bytes: Uint8Array) => nodeCrypto.createHash("sha256").update(bytes).digest("hex");
const utf8 = (path: string, content: string, executable = false): SkillFile => ({ path, content, encoding: "utf8", executable });

const BINARY = Uint8Array.from({ length: 1024 }, (_, index) => (index * 37) % 256);

function rich(name: string): SkillBundle {
  return validateSkillBundle({
    files: [
      utf8("SKILL.md", `﻿---\r\nname: ${name}\r\ndescription: Exercise byte fidelity.\r\nlicense: MIT\r\nmetadata:\r\n  author: test\r\n  version: "2.0"\r\n---\r\n\r\n# ${name}\r\n`),
      utf8("references/unicode.md", "Zoë ✓ 😀 \u0007 tab\there\n"),
      utf8("references/crlf.txt", "line one\r\nline two\r\n"),
      utf8("docs/read me.md", "spaces\n"),
      utf8("scripts/run.sh", "#!/bin/sh\necho hi\n", true),
      encodeSkillFile("assets/data.bin", BINARY),
      encodeSkillFile("assets/zero-byte.txt", new TextEncoder().encode("has\0nul")),
      encodeSkillFile("assets/latin1.txt", Uint8Array.from([0x63, 0x61, 0x66, 0xe9])),
    ],
  });
}

const simple = (name: string) =>
  validateSkillBundle({ files: [utf8("SKILL.md", `---\nname: ${name}\ndescription: Simple ${name}.\n---\n`)] });

test("MCP Skills extension reads on plain Postgres", { skip: !databaseTestsEnabled }, async (t) => {
  const { db, connection: sql, close } = await createTestDatabase();
  t.after(close);
  const skills = loadModule<{
    publishSkill(userId: string, strapId: string, name: string, baseRevision: number, input: unknown, archived?: boolean): Promise<{ revision: number }>;
    listSkillManifests(userId: string, strapId: string, options?: Record<string, unknown>): Promise<{ skills: Array<Record<string, unknown>>; hasMore: boolean }>;
    readSkillFile(userId: string, strapId: string, name: string, path: string): Promise<Record<string, unknown>>;
    SkillError: new (...args: never[]) => Error;
  }>("lib/skills.ts", {
    "@/lib/db/procedures": procedures,
    "@/lib/db/service": { serviceContext: (purpose: string) => ({ database: db, actor: { kind: "service", purpose } }) },
    "@/lib/observability": silentLog,
    "@/lib/setup-strap-skill": { seedSetupStrapSkill: async () => ({ status: "skipped" }) },
    "@/packages/strap/src/skills/bundle": bundleModule,
    "node:crypto": nodeCrypto,
  });
  const { dispatch } = loadMcpModules(skills);

  const owner = "61000000-0000-4000-8000-000000000001";
  const member = "61000000-0000-4000-8000-000000000002";
  const outsider = "61000000-0000-4000-8000-000000000003";
  const personal = "62000000-0000-4000-8000-000000000001";
  const company = "62000000-0000-4000-8000-000000000002";
  await sql`insert into users(id,name,email) values (${owner},'Owner','manifest-owner@example.invalid'),(${member},'Member','manifest-member@example.invalid'),(${outsider},'Outsider','manifest-outsider@example.invalid')`;
  await sql`insert into creeds(id,type,name,owner_user_id) values (${personal},'personal','Personal',${owner}),(${company},'company','Company',${owner})`;
  await sql`insert into creed_members(creed_id,user_id,role) values (${personal},${owner},'owner'),(${company},${owner},'owner'),(${company},${member},'member')`;

  const alpha = rich("alpha");
  await skills.publishSkill(owner, personal, "alpha", 0, alpha);
  await skills.publishSkill(owner, personal, "retired", 0, simple("retired"));
  await skills.publishSkill(owner, personal, "retired", 1, null, true);
  // Byte order puts "a-b" before "ab"; a linguistic collation would not.
  for (const name of ["ab", "a-b", "zed"]) await skills.publishSkill(owner, personal, name, 0, simple(name));
  await skills.publishSkill(owner, company, "company-only", 0, simple("company-only"));

  let nextId = 1;
  const call = async (method: string, params: Record<string, unknown>, creedId: string | undefined = personal, userId = owner) => {
    const response = await dispatch.handleRpcRequest(
      new Request("https://strap.test/mcp", { method: "POST" }),
      { jsonrpc: "2.0", id: nextId++, method, params },
      { creedId, sections: [], creeds: [] },
      { id: userId },
      null,
      "read-only",
      null,
    );
    assert.ok(response);
    return response;
  };

  const expectManifest = (files: Array<Record<string, unknown>>, bundle: SkillBundle) => {
    assert.deepEqual(files.map((file) => file.path), bundle.files.map((file) => file.path));
    for (const file of bundle.files) {
      const bytes = fileBytes(file);
      const listed = files.find((entry) => entry.path === file.path)!;
      assert.equal(listed.encoding, file.encoding, file.path);
      assert.equal(listed.size, bytes.length, file.path);
      assert.equal(listed.sha256, sha256(bytes), file.path);
    }
  };

  await t.test("the publish trigger stores a manifest hashed in Postgres exactly as Node hashes", async () => {
    const [row] = await sql`select strap_skill_manifests(${owner},${personal},'alpha') as page`;
    const [manifest] = row.page.skills;
    assert.equal(manifest.name, "alpha");
    assert.equal(manifest.skillMdHead, alpha.files.find((file) => file.path === "SKILL.md")!.content);
    expectManifest(manifest.files, alpha);
    assert.equal(alpha.files.find((file) => file.path === "assets/latin1.txt")!.encoding, "base64");
  });

  await t.test("republishing refreshes the manifest; archiving keeps it", async () => {
    const changed = validateSkillBundle({ files: [utf8("SKILL.md", `---\nname: zed\ndescription: Changed.\n---\n${"long body ".repeat(3000)}`), utf8("new.md", "new\n")] });
    await skills.publishSkill(owner, personal, "zed", 1, changed);
    const [stored] = await sql`select manifest, skill_md_head from strap_skills where strap_id=${personal} and name='zed'`;
    expectManifest(stored.manifest, changed);
    assert.equal(stored.skill_md_head, changed.files[0].content.slice(0, 16400));
    assert.equal(stored.skill_md_head.length, 16400, "the head is truncated to 16400 characters");
    await sql`update strap_skills set manifest='[]'::jsonb where strap_id=${personal} and name='retired'`;
    await sql`select strap_skill_publish(${owner},${personal},'retired',2,p_archived=>false)`;
    const [unarchived] = await sql`select manifest from strap_skills where strap_id=${personal} and name='retired'`;
    assert.deepEqual(unarchived.manifest, [], "an unchanged bundle is not rehashed");
    await sql`select strap_skill_publish(${owner},${personal},'retired',3,p_archived=>true)`;
  });

  await t.test("publication applies the strict frontmatter rules", async () => {
    for (const yaml of [
      `name: strict\ndescription: d\nmetadata:\n  notes: "${"x".repeat(17_000)}"`,
      "name: strict\ndescription: d\nmetadata:\n  id: 12345678901234567890",
      "name: strict\ndescription: d\nmetadata:\n  released: !!timestamp 2001-12-14",
    ]) {
      await assert.rejects(
        skills.publishSkill(owner, personal, "strict", 0, { files: [utf8("SKILL.md", `---\n${yaml}\n---\n`)] }),
        (error: Error & { status?: number }) => error.status === 400,
        yaml.slice(0, 50),
      );
    }
    assert.equal((await sql`select count(*)::int as count from strap_skills where name='strict'`)[0].count, 0);
  });

  await t.test("the migration is re-runnable and backfills skills stored before it", async () => {
    await sql`update strap_skills set manifest='[]'::jsonb, skill_md_head=null where strap_id=${personal} and name='alpha'`;
    const journal = JSON.parse(readFileSync(new URL("../../db/migrations/meta/_journal.json", import.meta.url), "utf8")) as { entries: Array<{ tag: string; when: number }> };
    const when = journal.entries.find((entry) => entry.tag === "0006_skill_manifests")!.when;
    await sql`delete from drizzle.__drizzle_migrations where created_at >= ${when}`;
    await migrate(db, { migrationsFolder: "db/migrations" });
    const [row] = await sql`select manifest, skill_md_head from strap_skills where strap_id=${personal} and name='alpha'`;
    expectManifest(row.manifest, alpha);
    assert.equal(row.skill_md_head, alpha.files.find((file) => file.path === "SKILL.md")!.content);
  });

  await t.test("manifests page active skills in byte order and never return archived skills", async () => {
    const all = await skills.listSkillManifests(owner, personal);
    assert.deepEqual(all.skills.map((skill) => skill.name), ["a-b", "ab", "alpha", "zed"]);
    assert.equal(all.hasMore, false);
    const first = await skills.listSkillManifests(owner, personal, { limit: 2 });
    assert.deepEqual(first.skills.map((skill) => skill.name), ["a-b", "ab"]);
    assert.equal(first.hasMore, true);
    const second = await skills.listSkillManifests(owner, personal, { limit: 2, after: "ab" });
    assert.deepEqual(second.skills.map((skill) => skill.name), ["alpha", "zed"]);
    assert.equal(second.hasMore, false);
    assert.deepEqual((await skills.listSkillManifests(owner, personal, { name: "retired" })).skills, []);
    await assert.rejects(sql`select strap_skill_manifests(${owner},${personal},p_limit=>0)`, sqlState("22023"));
    await assert.rejects(sql`select strap_skill_manifests(${owner},${personal},p_limit=>251)`, sqlState("22023"));
  });

  await t.test("file reads return stored content and hide archived or unknown files", async () => {
    const file = await skills.readSkillFile(owner, personal, "alpha", "assets/data.bin");
    assert.deepEqual({ ...file, revision: undefined }, { path: "assets/data.bin", content: alpha.files.find((entry) => entry.path === "assets/data.bin")!.content, encoding: "base64", revision: undefined });
    await assert.rejects(sql`select strap_skill_file(${owner},${personal},'retired','SKILL.md')`, sqlState("P0002"));
    await assert.rejects(sql`select strap_skill_file(${owner},${personal},'alpha','missing.md')`, sqlState("P0002"));
    await assert.rejects(sql`select strap_skill_file(${owner},${personal},'alpha','ASSETS/data.bin')`, sqlState("P0002"));
  });

  await t.test("membership is checked on every read", async () => {
    await assert.rejects(sql`select strap_skill_manifests(${outsider},${personal})`, sqlState("42501"));
    await assert.rejects(sql`select strap_skill_file(${outsider},${personal},'alpha','SKILL.md')`, sqlState("42501"));
    await assert.rejects(sql`select strap_skill_manifests(${member},${personal})`, sqlState("42501"));
    const [row] = await sql`select strap_skill_manifests(${member},${company}) as page`;
    assert.deepEqual(row.page.skills.map((skill: { name: string }) => skill.name), ["company-only"]);
  });

  await t.test("skills/list digests and sizes match resources/read bytes end to end", async () => {
    const list = await call("skills/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } });
    const entries = list.result?.skills as Array<{ uri: string; frontmatter: Record<string, unknown>; resources: Array<{ uri: string; digest: string; size: number }> }>;
    assert.deepEqual(entries.map((entry) => entry.uri), ["skill://a-b/SKILL.md", "skill://ab/SKILL.md", "skill://alpha/SKILL.md", "skill://zed/SKILL.md"]);
    const entry = entries.find((candidate) => candidate.uri === "skill://alpha/SKILL.md")!;
    assert.deepEqual(entry.frontmatter, { name: "alpha", description: "Exercise byte fidelity.", license: "MIT", metadata: { author: "test", version: "2.0" } });
    assert.equal(entry.resources.length, alpha.files.length);
    for (const resource of entry.resources) {
      const read = await call("resources/read", { uri: resource.uri });
      const [content] = read.result?.contents as Array<{ uri: string; text?: string; blob?: string }>;
      const bytes = content.text !== undefined ? new TextEncoder().encode(content.text) : Uint8Array.from(Buffer.from(content.blob!, "base64"));
      assert.equal(bytes.length, resource.size, resource.uri);
      assert.equal(`sha256:${sha256(bytes)}`, resource.digest, resource.uri);
    }
    const get = await call("skills/get", { uri: "skill://alpha/SKILL.md" });
    assert.deepEqual(get.result?.skill, entry);
    assert.equal((await call("skills/get", { uri: "skill://retired/SKILL.md" })).error?.code, -32602);
    assert.equal((await call("resources/read", { uri: "skill://retired/SKILL.md" })).error?.code, -32602);
    const directory = await call("resources/directory/read", { uri: "skill://alpha/assets" });
    assert.deepEqual((directory.result?.resources as Array<{ name: string; size: number }>).map((child) => [child.name, child.size]), [
      ["data.bin", BINARY.length],
      ["latin1.txt", 4],
      ["zero-byte.txt", 7],
    ]);
  });

  await t.test("Company and Personal libraries stay separate and revoked members fail closed", async () => {
    const asMember = await call("skills/list", {}, company, member);
    assert.deepEqual((asMember.result?.skills as Array<{ uri: string }>).map((skill) => skill.uri), ["skill://company-only/SKILL.md"]);
    assert.equal((await call("resources/read", { uri: "skill://alpha/SKILL.md" }, company, member)).error?.code, -32602);
    await sql`delete from creed_members where creed_id=${company} and user_id=${member}`;
    assert.equal((await call("skills/list", {}, company, member)).error?.code, -32000);
    assert.equal((await call("skills/get", { uri: "skill://company-only/SKILL.md" }, company, member)).error?.code, -32602);
    assert.equal((await call("resources/read", { uri: "skill://company-only/SKILL.md" }, company, member)).error?.code, -32602);
    assert.equal((await call("resources/directory/read", { uri: "skill://company-only" }, company, member)).error?.code, -32602);
  });
});
