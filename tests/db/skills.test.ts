import assert from "node:assert/strict";
import test from "node:test";
import { createTestDatabase, databaseTestsEnabled, sqlState } from "./harness.ts";

test("shared skill membership, history and quota on plain Postgres", { skip: !databaseTestsEnabled }, async (t) => {
  const { connection: sql, close } = await createTestDatabase();
  t.after(close);
  const owner = "51000000-0000-4000-8000-000000000001";
  const member = "51000000-0000-4000-8000-000000000002";
  const outsider = "51000000-0000-4000-8000-000000000003";
  const profile = "52000000-0000-4000-8000-000000000001";
  await sql`insert into users(id,name,email) values (${owner},'Owner','skill-owner@example.invalid'),(${member},'Member','skill-member@example.invalid'),(${outsider},'Outsider','skill-outsider@example.invalid')`;
  await sql`insert into creeds(id,type,name,owner_user_id) values (${profile},'company','Skills test',${owner})`;
  await sql`insert into creed_members(creed_id,user_id,role) values (${profile},${owner},'owner'),(${profile},${member},'member')`;
  const publish = (user: string, revision: number, content: string) => sql`select strap_skill_publish(${user},${profile},'test',${revision},${content},${JSON.stringify([{path:'SKILL.md',content,encoding:'utf8',executable:false}])}::jsonb,${(revision ? 'b' : 'a').repeat(64)},${content.length}) as skill`;
  await t.test("owner publishes and member reads", async () => {
    assert.equal((await publish(owner, 0, "Test workflow"))[0].skill.revision, 1);
    const [row] = await sql`select strap_skills_read(${member},${profile}) as library`;
    assert.equal(row.library.skills.length, 1);
  });
  await t.test("outsider reads and member publication are denied", async () => {
    await assert.rejects(sql`select strap_skills_read(${outsider},${profile})`, sqlState("42501"));
    await assert.rejects(publish(member, 1, "denied"), sqlState("42501"));
  });
  await t.test("publication keeps history and rejects stale changes", async () => {
    assert.equal((await publish(owner, 1, "Changed"))[0].skill.revision, 2);
    await assert.rejects(publish(owner, 1, "Stale"), sqlState("PT409"));
    const [row] = await sql`select strap_skills_read(${owner},${profile},'test',1) as document`;
    assert.equal(row.document.skill.description, "Test workflow");
  });
  await t.test("archive retry is idempotent, admin can restore, removed members lose access", async () => {
    const archive = () => sql`select strap_skill_publish(${owner},${profile},'test',2,p_archived=>true) as skill`;
    assert.equal((await archive())[0].skill.archived, true);
    assert.equal((await archive())[0].skill.revision, 3);
    await sql`update creed_members set role='admin' where creed_id=${profile} and user_id=${member}`;
    assert.equal((await sql`select strap_skill_publish(${member},${profile},'test',3,p_archived=>false) as skill`)[0].skill.revision, 4);
    await sql`delete from creed_members where creed_id=${profile} and user_id=${member}`;
    await assert.rejects(sql`select strap_skills_read(${member},${profile})`, sqlState("42501"));
    await assert.rejects(publish(member, 4, "denied"), sqlState("42501"));
  });
  await t.test("the 128 MiB quota prunes history, preserves current revisions and rolls back overflow", async () => {
    // Each 2 MiB skill stores its bundle twice (current row and current version),
    // so 32 fit in 128 MiB once history is pruned and the 33rd overflows.
    const quota = 134217728;
    await sql`delete from strap_skills where strap_id=${profile}`;
    const largeFiles = Array.from({length:4}, (_, i) => ({path:i ? `asset-${i}.txt` : 'SKILL.md',content:'x'.repeat(523264),encoding:'utf8',executable:false}));
    const largePublish = (name: string, revision: number) => sql`select strap_skill_publish(${owner},${profile},${name},${revision},'Large skill',${JSON.stringify(largeFiles)}::jsonb,${'a'.repeat(64)},2093056)`;
    for (let skill = 1; skill <= 4; skill++) for (let revision = 0; revision < 20; revision++) await largePublish(`large-${skill}`,revision);
    const usage = async () => (await sql`select (select coalesce(sum(storage_bytes),0) from strap_skills)+(select coalesce(sum(storage_bytes),0) from strap_skill_versions) as bytes`)[0].bytes;
    assert.ok(Number(await usage()) <= quota);
    assert.ok(Number((await sql`select count(*) as count from strap_skill_versions`)[0].count) < 80);
    assert.equal((await sql`select count(*)::int as count from strap_skills s join strap_skill_versions v on v.skill_id=s.id and v.revision=s.revision`)[0].count, 4);
    const library = (await sql`select strap_skills_read(${owner},${profile}) as library`)[0].library;
    assert.equal(library.skills.length, 4);
    assert.ok(library.skills.every((skill: Record<string, unknown>) => !("files" in skill)));
    assert.equal((await sql`select count(*)::int as count from strap_skill_versions where summary ? 'files' or octet_length(summary::text)>2048`)[0].count, 0);
    assert.equal(Number(library.storageBytes),Number(await usage()));
    for (let skill = 5; skill <= 32; skill++) await largePublish(`large-${skill}`,0);
    await assert.rejects(largePublish('large-33',0), sqlState("54000"));
    assert.equal((await sql`select count(*)::int as count from strap_skills`)[0].count, 32);
    assert.ok(Number(await usage()) <= quota);
    assert.equal((await sql`select strap_skill_publish(${owner},${profile},'large-1',20,p_archived=>true) as skill`)[0].skill.revision, 21);
  });
  await t.test("per-skill check constraints accept up to 512 files, 10 MiB raw, and 24 MiB JSON and reject larger bundles", async () => {
    await sql`delete from strap_skills where strap_id=${profile}`;
    const manyFiles = [
      { path: "SKILL.md", content: "---\nname: many\ndescription: Many files.\n---\n", encoding: "utf8", executable: false },
      ...Array.from({ length: 299 }, (_, i) => ({ path: `ref-${i}.md`, content: "ok", encoding: "utf8", executable: false })),
    ];
    assert.equal(
      (await sql`select strap_skill_publish(${owner},${profile},'many',0,'Many files',${JSON.stringify(manyFiles)}::jsonb,${"c".repeat(64)},7340032) as skill`)[0].skill.revision,
      1,
    );
    // Serialized JSON above the old 12 MiB limit (~13.3 MiB base64 for 10 MiB raw) must succeed.
    const over12MibJsonFiles = [
      { path: "SKILL.md", content: "---\nname: wide-json\ndescription: Large encoded bundle.\n---\n", encoding: "utf8", executable: false },
      ...Array.from({ length: 5 }, (_, i) => ({ path: `blob-${i}.bin`, content: "A".repeat(2_750_000), encoding: "base64", executable: false })),
    ];
    const over12MibJson = JSON.stringify(over12MibJsonFiles);
    assert.ok(Buffer.byteLength(over12MibJson) > 12 * 1024 * 1024 && Buffer.byteLength(over12MibJson) <= 24 * 1024 * 1024);
    assert.equal(
      (await sql`select strap_skill_publish(${owner},${profile},'wide-json',0,'Large encoded bundle',${over12MibJson}::jsonb,${"f".repeat(64)},10485760) as skill`)[0].skill.revision,
      1,
    );
    // Serialized JSON above 24 MiB must be rejected by strap_skills_files_check.
    const over24MibJsonFiles = [
      { path: "SKILL.md", content: "---\nname: too-wide-json\ndescription: Over 24 MiB JSON.\n---\n", encoding: "utf8", executable: false },
      ...Array.from({ length: 10 }, (_, i) => ({ path: `blob-${i}.bin`, content: "A".repeat(2_600_000), encoding: "base64", executable: false })),
    ];
    const over24MibJson = JSON.stringify(over24MibJsonFiles);
    assert.ok(Buffer.byteLength(over24MibJson) > 24 * 1024 * 1024);
    await assert.rejects(
      sql`select strap_skill_publish(${owner},${profile},'too-wide-json',0,'Over 24 MiB JSON',${over24MibJson}::jsonb,${"1".repeat(64)},10485760)`,
      sqlState("23514"),
    );
    const tooManyFiles = Array.from({ length: 513 }, (_, i) => ({ path: i ? `f-${i}.md` : "SKILL.md", content: "x", encoding: "utf8", executable: false }));
    await assert.rejects(
      sql`select strap_skill_publish(${owner},${profile},'too-many',0,'Too many',${JSON.stringify(tooManyFiles)}::jsonb,${"d".repeat(64)},513)`,
      sqlState("23514"),
    );
    const smallFile = JSON.stringify([{ path: "SKILL.md", content: "x", encoding: "utf8", executable: false }]);
    await assert.rejects(
      sql`select strap_skill_publish(${owner},${profile},'too-large',0,'Too large',${smallFile}::jsonb,${"e".repeat(64)},10485761)`,
      sqlState("23514"),
    );
  });
  await t.test("a profile holds 250 skills, archived ones included", async () => {
    await sql`delete from strap_skills where strap_id=${profile}`;
    const files = JSON.stringify([{path:'SKILL.md',content:'x',encoding:'utf8',executable:false}]);
    await sql`insert into strap_skills(strap_id,name,description,revision,digest,files,byte_count,archived,updated_by)
      select ${profile},'bulk-'||g,'Bulk',1,${'a'.repeat(64)},${files}::jsonb,1,g%2=0,${owner} from generate_series(1,249) g`;
    const small = (name: string) => sql`select strap_skill_publish(${owner},${profile},${name},0,'Small',${files}::jsonb,${'a'.repeat(64)},1) as skill`;
    assert.equal((await small('last-allowed'))[0].skill.revision, 1);
    await assert.rejects(small('over-limit'), sqlState("54000"));
    assert.equal((await sql`select count(*)::int as count from strap_skills where strap_id=${profile}`)[0].count, 250);
  });
});
