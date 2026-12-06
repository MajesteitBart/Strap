import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { parse } from "yaml";
import {
  buildSkillEntry,
  createSkillEntryCache,
  decodeSkillsCursor,
  encodeSkillsCursor,
  listSkillDirectory,
  parseSkillUri,
  SKILL_MD_HEAD_CHARS,
  skillFileUri,
  skillMimeType,
  SKILLS_PAGE_PARSE_BUDGET_CHARS,
  SKILLS_PAGE_SIZE,
  type SkillManifest,
} from "../lib/skill-extension.ts";
import { isSkillPayloadBatch } from "../lib/skill-tools.ts";
import {
  encodeSkillFile,
  fileBytes,
  MAX_SKILL_FRONTMATTER_BYTES,
  parseSkillFrontmatter,
  validateSkillBundle,
  validateStoredSkill,
  type SkillBundle,
  type SkillFile,
} from "../packages/strap/src/skills/bundle.ts";
import { loadMcpModules, loadMcpRoute } from "./mcp-module-loader.ts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const PERSONAL = "11111111-1111-4111-8111-111111111111";
const COMPANY = "22222222-2222-4222-8222-222222222222";
const OWNER = "33333333-3333-4333-8333-333333333333";
const OUTSIDER = "44444444-4444-4444-8444-444444444444";

const FRONTMATTER_YAML = [
  "name: pdf-tools",
  "description: >-",
  "  Extract, fill, and assemble PDF documents.",
  "  Use for forms.",
  "license: Apache-2.0",
  "compatibility: Requires Python 3.12",
  "allowed-tools: Bash(python:*) Read",
  "metadata:",
  "  author: example-org",
  "  version: \"1.0\"",
  "  tags: [pdf, forms]",
  "  io.modelcontextprotocol/reserved: true",
  "  retries: 3",
  "  ratio: 0.5",
  "  draft: false",
  "  owner: null",
].join("\n");

function utf8(path: string, content: string, executable = false): SkillFile {
  return { path, content, encoding: "utf8", executable };
}

const BINARY = Uint8Array.from({ length: 256 }, (_, index) => index);

function pdfTools(): SkillBundle {
  return validateSkillBundle({
    files: [
      utf8("SKILL.md", `---\n${FRONTMATTER_YAML}\n---\n\n# PDF tools\n\nChoose a template from \`templates/\`.\n`),
      utf8("templates/invoice.md", "# Invoice\r\n\r\nCustomer: Zoë ✓ 😀\r\n"),
      utf8("templates/regional/eu.md", "# EU\n"),
      utf8("docs/read me.md", "Spaces in paths.\n"),
      utf8("scripts/extract.py", "print('hi')\n", true),
      encodeSkillFile("assets/logo.bin", BINARY),
    ],
  });
}

function simple(name: string, description = `The ${name} skill.`): SkillBundle {
  return validateSkillBundle({
    files: [utf8("SKILL.md", `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.\n`)],
  });
}

type FakeSkill = SkillBundle & { revision: number; archived: boolean };
type FakeLibrary = { members: Set<string>; skills: FakeSkill[] };

class FakeSkillError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

// Mirrors strap_skill_manifests / strap_skill_file: membership check, archived
// skills hidden, byte-order names, the stored manifest (digests over raw
// bytes) and the stored SKILL.md head.
function fakeSkills(libraries: Map<string, FakeLibrary>) {
  const calls: Array<Record<string, unknown>> = [];
  const access = (userId: string, strapId: string) => {
    const library = libraries.get(strapId);
    if (!library?.members.has(userId)) throw new FakeSkillError("Skill library access denied.", 403);
    return library;
  };
  return {
    calls,
    SkillError: FakeSkillError,
    async listSkillManifests(
      userId: string,
      strapId: string,
      options: { name?: string; after?: string; limit?: number } = {},
    ) {
      calls.push({ method: "listSkillManifests", userId, strapId, ...options });
      const active = access(userId, strapId)
        .skills.filter(
          (skill) =>
            !skill.archived &&
            (options.name === undefined || skill.name === options.name) &&
            (options.after === undefined || skill.name > options.after),
        )
        .sort((a, b) => (a.name < b.name ? -1 : 1));
      const page = options.limit ? active.slice(0, options.limit) : active;
      return {
        skills: page.map((skill): SkillManifest => ({
          name: skill.name,
          revision: skill.revision,
          skillMdHead: skill.files.find((file) => file.path === "SKILL.md")?.content.slice(0, SKILL_MD_HEAD_CHARS) ?? null,
          files: skill.files.map((file) => {
            const bytes = fileBytes(file);
            return { path: file.path, encoding: file.encoding, size: bytes.length, sha256: sha256(bytes) };
          }),
        })),
        hasMore: Boolean(options.limit) && active.length > page.length,
      };
    },
    async readSkillFile(userId: string, strapId: string, name: string, path: string) {
      calls.push({ method: "readSkillFile", userId, strapId, name, path });
      const skill = access(userId, strapId).skills.find((entry) => entry.name === name && !entry.archived);
      const file = skill?.files.find((entry) => entry.path === path);
      if (!skill || !file) throw new FakeSkillError("Skill file not found.", 404);
      return { path: file.path, content: file.content, encoding: file.encoding, revision: skill.revision };
    },
  };
}

function setup(options: { personal?: FakeSkill[]; company?: FakeSkill[] } = {}) {
  const libraries = new Map<string, FakeLibrary>([
    [PERSONAL, { members: new Set([OWNER]), skills: options.personal ?? [] }],
    [COMPANY, { members: new Set([OWNER]), skills: options.company ?? [] }],
  ]);
  const skills = fakeSkills(libraries);
  const modules = loadMcpModules(skills);
  let nextId = 1;
  const call = async (
    method: string,
    params: Record<string, unknown> = {},
    context: { creedId?: string; userId?: string } = { creedId: PERSONAL },
  ) => {
    const response = await modules.dispatch.handleRpcRequest(
      new Request("https://strap.test/mcp", { method: "POST" }),
      { jsonrpc: "2.0", id: nextId++, method, params },
      { creedId: context.creedId, sections: [], creeds: [] },
      { id: context.userId ?? OWNER },
      null,
      "read-only",
      null,
    );
    assert.ok(response, `${method} returned no response`);
    return response;
  };
  return { call, skills, libraries, modules };
}

const active = (bundle: SkillBundle, revision = 1): FakeSkill => ({ ...bundle, revision, archived: false });
const archived = (bundle: SkillBundle): FakeSkill => ({ ...bundle, revision: 2, archived: true });
const modern = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } };

test("initialize negotiates 2026-07-28, 2025-11-25 and 2025-06-18 and keeps 2025-06-18 for unknown versions", async () => {
  const { call } = setup();
  for (const version of ["2026-07-28", "2025-11-25", "2025-06-18"]) {
    const response = await call("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(response.result?.protocolVersion, version);
  }
  for (const requested of ["2024-11-05", "2025-03-26", "1900-01-01", undefined, 42]) {
    const response = await call("initialize", { protocolVersion: requested });
    assert.equal(response.result?.protocolVersion, "2025-06-18");
  }
  const response = await call("initialize", { protocolVersion: "2025-06-18" });
  assert.deepEqual(response.result?.serverInfo, { name: "Strap", version: "0.1.0" });
  assert.equal(typeof response.result?.instructions, "string");
  assert.equal("resultType" in (response.result ?? {}), false, "legacy results stay unchanged");
});

test("capabilities declare resources and the Skills extension only with a skill library", async () => {
  const { call } = setup();
  const withLibrary = await call("initialize", { protocolVersion: "2025-11-25" });
  assert.deepEqual(withLibrary.result?.capabilities, {
    tools: { listChanged: false },
    resources: { listChanged: false },
    prompts: { listChanged: false },
    extensions: { "io.modelcontextprotocol/skills": { directoryRead: true } },
  });
  const without = await call("initialize", { protocolVersion: "2025-11-25" }, { creedId: undefined });
  assert.deepEqual(without.result?.capabilities, {
    tools: { listChanged: false },
    resources: { listChanged: false },
    prompts: { listChanged: false },
  });
});

test("server/discover returns the cacheable 2026-07-28 discovery result", async () => {
  const { call } = setup();
  const response = await call("server/discover", modern);
  const result = response.result!;
  assert.equal(result.resultType, "complete");
  assert.deepEqual(result.supportedVersions, ["2026-07-28", "2025-11-25", "2025-06-18"]);
  assert.equal(result.cacheScope, "private");
  assert.ok(Number.isInteger(result.ttlMs) && (result.ttlMs as number) >= 0);
  assert.deepEqual((result.capabilities as Record<string, unknown>).extensions, {
    "io.modelcontextprotocol/skills": { directoryRead: true },
  });
  assert.ok("resources" in (result.capabilities as Record<string, unknown>));
  assert.deepEqual((result._meta as Record<string, unknown>)["io.modelcontextprotocol/serverInfo"], {
    name: "Strap",
    version: "0.1.0",
  });
  const legacy = await call("server/discover");
  assert.equal(legacy.result?.resultType, "complete", "discover is answered without per-request metadata too");
  const none = await call("server/discover", modern, { creedId: undefined });
  assert.equal("extensions" in (none.result?.capabilities as Record<string, unknown>), false);
});

test("modern requests with an unsupported version get UnsupportedProtocolVersionError", async () => {
  const { call } = setup();
  for (const requested of ["1900-01-01", "2025-03-26", 7]) {
    const response = await call("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": requested } });
    assert.deepEqual(response.error, {
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: ["2026-07-28", "2025-11-25", "2025-06-18"], requested: String(requested) },
    });
  }
});

test("modern results carry resultType and cache fields; legacy results are unchanged", async () => {
  const { call } = setup();
  const modernTools = await call("tools/list", modern);
  assert.equal(modernTools.result?.resultType, "complete");
  assert.equal(modernTools.result?.cacheScope, "private");
  assert.equal(typeof modernTools.result?.ttlMs, "number");
  const modernProfile = await call("resources/read", { ...modern, uri: "strap://profile" });
  assert.equal(modernProfile.result?.ttlMs, 0, "profile reads are never cached");
  const modernPrompt = await call("prompts/get", { ...modern, name: "tighten-my-strap" });
  assert.equal(modernPrompt.result?.resultType, "complete");
  assert.equal("ttlMs" in (modernPrompt.result ?? {}), false, "prompts/get is not cacheable");
  const legacyTools = await call("tools/list");
  assert.deepEqual(Object.keys(legacyTools.result ?? {}), ["tools"]);
  const legacyResources = await call("resources/list");
  assert.deepEqual(Object.keys(legacyResources.result ?? {}), ["resources"]);
});

test("resources/list stays focused on the profile resources", async () => {
  const { call } = setup({ personal: [active(pdfTools())] });
  const response = await call("resources/list");
  assert.deepEqual(
    (response.result?.resources as Array<{ uri: string }>).map((resource) => resource.uri),
    ["strap://profile", "strap://profile/core", "creed://profile"],
  );
});

test("strap://profile, strap://profile/core and creed://profile reads are unchanged", async () => {
  const { call } = setup();
  for (const uri of ["strap://profile", "strap://profile/core", "creed://profile"]) {
    const response = await call("resources/read", { uri });
    const contents = response.result?.contents as Array<Record<string, unknown>>;
    assert.equal(contents[0].uri, uri);
    assert.equal(contents[0].mimeType, "text/markdown");
    assert.equal(typeof contents[0].text, "string");
    assert.deepEqual(Object.keys(response.result ?? {}), ["contents"]);
  }
  const unknown = await call("resources/read", { uri: "strap://elsewhere" });
  assert.equal(unknown.error?.code, -32602);
});

test("skills/list returns complete entries with verbatim frontmatter, digests and sizes", async () => {
  const bundle = pdfTools();
  const { call } = setup({ personal: [active(bundle), archived(simple("retired"))] });
  const response = await call("skills/list", modern);
  const result = response.result!;
  assert.equal(result.resultType, "complete");
  assert.equal(result.cacheScope, "private");
  assert.equal(typeof result.ttlMs, "number");
  assert.equal("nextCursor" in result, false);
  const skills = result.skills as Array<Record<string, unknown>>;
  assert.equal(skills.length, 1, "archived skills are excluded");
  const [entry] = skills;
  assert.equal(entry.uri, "skill://pdf-tools/SKILL.md");
  const frontmatter = entry.frontmatter as Record<string, unknown>;
  assert.deepEqual(frontmatter, parse(FRONTMATTER_YAML, { schema: "core" }));
  assert.deepEqual(frontmatter, {
    name: "pdf-tools",
    description: "Extract, fill, and assemble PDF documents. Use for forms.",
    license: "Apache-2.0",
    compatibility: "Requires Python 3.12",
    "allowed-tools": "Bash(python:*) Read",
    metadata: {
      author: "example-org",
      version: "1.0",
      tags: ["pdf", "forms"],
      "io.modelcontextprotocol/reserved": true,
      retries: 3,
      ratio: 0.5,
      draft: false,
      owner: null,
    },
  });
  assert.deepEqual(Object.keys(frontmatter), ["name", "description", "license", "compatibility", "allowed-tools", "metadata"]);
  const resources = entry.resources as Array<{ uri: string; digest: string; size: number }>;
  assert.equal(resources.length, bundle.files.length);
  for (const file of bundle.files) {
    const bytes = fileBytes(file);
    const resource = resources.find((candidate) => candidate.uri === skillFileUri("pdf-tools", file.path));
    assert.ok(resource, `missing ${file.path}`);
    assert.equal(resource.digest, `sha256:${sha256(bytes)}`);
    assert.match(resource.digest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(resource.size, bytes.length);
  }
  assert.ok(resources.some((resource) => resource.uri === entry.uri), "SKILL.md is listed in resources");
  assert.ok(resources.some((resource) => resource.uri === "skill://pdf-tools/docs/read%20me.md"));
});

test("skills/list returns an empty listing for an empty library", async () => {
  const { call } = setup();
  const response = await call("skills/list");
  assert.deepEqual(response.result, { resultType: "complete", skills: [], ttlMs: 60_000, cacheScope: "private" });
});

test("skills/list pages with an opaque cursor and never splits an entry", async () => {
  const names = Array.from({ length: SKILLS_PAGE_SIZE + 5 }, (_, index) => `skill-${String(index).padStart(2, "0")}`);
  const { call } = setup({ personal: names.map((name) => active(simple(name))) });
  const first = await call("skills/list");
  const firstSkills = first.result?.skills as Array<{ uri: string }>;
  assert.equal(firstSkills.length, SKILLS_PAGE_SIZE);
  assert.equal(typeof first.result?.nextCursor, "string");
  const second = await call("skills/list", { cursor: first.result?.nextCursor });
  const secondSkills = second.result?.skills as Array<{ uri: string }>;
  assert.equal(secondSkills.length, 5);
  assert.equal("nextCursor" in (second.result ?? {}), false);
  assert.deepEqual(
    [...firstSkills, ...secondSkills].map((skill) => skill.uri),
    names.map((name) => `skill://${name}/SKILL.md`),
  );
  for (const cursor of ["garbage", 42, btoa("other:skill-01"), btoa("strap-skills:v1:../x")]) {
    const response = await call("skills/list", { cursor });
    assert.equal(response.error?.code, -32602);
  }
  assert.equal((await call("skills/list", { cursor: null })).result?.resultType, "complete");
});

test("skills/get returns one entry and -32602 for invalid, unknown or archived URIs", async () => {
  const { call } = setup({ personal: [active(pdfTools()), archived(simple("retired"))] });
  const listed = (await call("skills/list")).result?.skills as unknown[];
  const response = await call("skills/get", { ...modern, uri: "skill://pdf-tools/SKILL.md" });
  assert.equal(response.result?.resultType, "complete");
  assert.equal(response.result?.cacheScope, "private");
  assert.equal(typeof response.result?.ttlMs, "number");
  assert.deepEqual(response.result?.skill, listed[0], "skills/get and skills/list entries are identical");
  for (const uri of [
    "skill://retired/SKILL.md",
    "skill://missing/SKILL.md",
    "skill://pdf-tools/templates/invoice.md",
    "skill://pdf-tools",
    "skill://pdf-tools/",
    "skill://PDF-tools/SKILL.md",
    "skill://pdf-tools/../pdf-tools/SKILL.md",
    "file:///SKILL.md",
    42,
    undefined,
  ]) {
    const failure = await call("skills/get", { uri });
    assert.equal(failure.error?.code, -32602, `skills/get ${String(uri)}`);
  }
});

function bytesOf(content: Record<string, unknown>): Uint8Array {
  if (typeof content.text === "string") return new TextEncoder().encode(content.text);
  return Uint8Array.from(Buffer.from(String(content.blob), "base64"));
}

test("skill:// reads return text and base64 blobs whose bytes match the advertised digest and size", async () => {
  const bundle = pdfTools();
  const { call } = setup({ personal: [active(bundle)] });
  const entry = ((await call("skills/list")).result?.skills as Array<Record<string, unknown>>)[0];
  const resources = entry.resources as Array<{ uri: string; digest: string; size: number }>;
  for (const resource of resources) {
    const response = await call("resources/read", { uri: resource.uri });
    assert.equal(response.result?.resultType, "complete");
    assert.equal(response.result?.cacheScope, "private");
    const [content] = response.result?.contents as Array<Record<string, unknown>>;
    assert.equal(content.uri, resource.uri);
    const bytes = bytesOf(content);
    assert.equal(bytes.length, resource.size, `size of ${resource.uri}`);
    assert.equal(`sha256:${sha256(bytes)}`, resource.digest, `digest of ${resource.uri}`);
  }
  const binary = (await call("resources/read", { uri: "skill://pdf-tools/assets/logo.bin" })).result?.contents as Array<Record<string, unknown>>;
  assert.equal(binary[0].mimeType, "application/octet-stream");
  assert.equal("text" in binary[0], false);
  assert.deepEqual(bytesOf(binary[0]), BINARY);
  const markdown = (await call("resources/read", { uri: "skill://pdf-tools/SKILL.md" })).result?.contents as Array<Record<string, unknown>>;
  assert.equal(markdown[0].mimeType, "text/markdown");
  const crlf = (await call("resources/read", { uri: "skill://pdf-tools/templates/invoice.md" })).result?.contents as Array<Record<string, unknown>>;
  assert.equal(crlf[0].text, "# Invoice\r\n\r\nCustomer: Zoë ✓ 😀\r\n");
});

test("skill:// reads reject unknown, archived, directory and traversal URIs with -32602", async () => {
  const { call, skills } = setup({ personal: [active(pdfTools()), archived(simple("retired"))] });
  for (const uri of [
    "skill://retired/SKILL.md",
    "skill://missing/SKILL.md",
    "skill://pdf-tools/missing.md",
    "skill://pdf-tools",
    "skill://pdf-tools/templates",
    "skill://pdf-tools/../retired/SKILL.md",
    "skill://pdf-tools/templates/%2E%2E/SKILL.md",
    "skill://pdf-tools/templates%2Finvoice.md",
    "skill://pdf-tools/templates%5Cinvoice.md",
    "skill://pdf-tools/.hidden/SKILL.md",
    "skill://pdf-tools/SKILL.md?raw",
    "skill://pdf-tools/SKILL.md#top",
    "skill://pdf-tools//SKILL.md",
    "skill://pdf-tools/%E0%A4%A",
    "SKILL://pdf-tools/SKILL.md",
    `skill://pdf-tools/${"a/".repeat(600)}SKILL.md`,
  ]) {
    const response = await call("resources/read", { uri });
    assert.equal(response.error?.code, -32602, `resources/read ${uri}`);
  }
  // Malformed URIs never reach the database; only well-formed paths are looked up.
  const lookedUp = skills.calls.filter((entry) => entry.method === "readSkillFile").map((entry) => entry.path);
  assert.deepEqual(lookedUp.sort(), ["SKILL.md", "SKILL.md", "missing.md", "templates"]);
});

test("resources/directory/read lists direct children of root and nested skill directories", async () => {
  const { call } = setup({ personal: [active(pdfTools())] });
  const root = await call("resources/directory/read", { ...modern, uri: "skill://pdf-tools" });
  assert.equal(root.result?.resultType, "complete");
  assert.equal(root.result?.cacheScope, "private");
  assert.deepEqual(root.result?.resources, [
    { uri: "skill://pdf-tools/SKILL.md", name: "SKILL.md", mimeType: "text/markdown", size: fileBytes(pdfTools().files.find((file) => file.path === "SKILL.md")!).length },
    { uri: "skill://pdf-tools/assets", name: "assets", mimeType: "inode/directory" },
    { uri: "skill://pdf-tools/docs", name: "docs", mimeType: "inode/directory" },
    { uri: "skill://pdf-tools/scripts", name: "scripts", mimeType: "inode/directory" },
    { uri: "skill://pdf-tools/templates", name: "templates", mimeType: "inode/directory" },
  ]);
  const templates = await call("resources/directory/read", { uri: "skill://pdf-tools/templates" });
  assert.deepEqual(templates.result?.resources, [
    { uri: "skill://pdf-tools/templates/invoice.md", name: "invoice.md", mimeType: "text/markdown", size: new TextEncoder().encode("# Invoice\r\n\r\nCustomer: Zoë ✓ 😀\r\n").length },
    { uri: "skill://pdf-tools/templates/regional", name: "regional", mimeType: "inode/directory" },
  ]);
  const nested = await call("resources/directory/read", { uri: "skill://pdf-tools/templates/regional" });
  assert.deepEqual((nested.result?.resources as Array<{ uri: string }>).map((child) => child.uri), ["skill://pdf-tools/templates/regional/eu.md"]);
  const spaced = await call("resources/directory/read", { uri: "skill://pdf-tools/docs" });
  assert.deepEqual((spaced.result?.resources as Array<{ uri: string }>).map((child) => child.uri), ["skill://pdf-tools/docs/read%20me.md"]);
  for (const uri of ["skill://pdf-tools/SKILL.md", "skill://pdf-tools/templates/invoice.md", "skill://pdf-tools/missing", "skill://missing", "skill://pdf-tools/", "skill://pdf-tools/../x"]) {
    const failure = await call("resources/directory/read", { uri });
    assert.equal(failure.error?.code, -32602, `directory ${uri}`);
  }
  const notDirectory = await call("resources/directory/read", { uri: "skill://pdf-tools/SKILL.md" });
  assert.match(notDirectory.error?.message ?? "", /is not a directory resource/);
  const cursor = await call("resources/directory/read", { uri: "skill://pdf-tools", cursor: "next" });
  assert.equal(cursor.error?.code, -32602);
});

test("Company and Personal libraries are scoped to the connected Strap and fail closed", async () => {
  const { call, libraries, skills } = setup({
    personal: [active(simple("personal-only"))],
    company: [active(simple("company-only"))],
  });
  const company = await call("skills/list", {}, { creedId: COMPANY });
  assert.deepEqual((company.result?.skills as Array<{ uri: string }>).map((skill) => skill.uri), ["skill://company-only/SKILL.md"]);
  assert.equal((await call("skills/get", { uri: "skill://personal-only/SKILL.md" }, { creedId: COMPANY })).error?.code, -32602);
  assert.equal((await call("resources/read", { uri: "skill://personal-only/SKILL.md" }, { creedId: COMPANY })).error?.code, -32602);
  assert.ok(skills.calls.every((entry) => entry.strapId === PERSONAL || entry.strapId === COMPANY));
  assert.ok(skills.calls.filter((entry) => entry.method !== undefined).every((entry) => entry.strapId === COMPANY));

  // A grant that resolved away (revoked membership) leaves no Strap id: nothing
  // is served and nothing falls back to the Personal library.
  skills.calls.length = 0;
  for (const method of ["skills/list", "resources/directory/read"]) {
    const response = await call(method, { uri: "skill://personal-only/SKILL.md" }, { creedId: undefined });
    assert.equal(response.error?.code, -32601, method);
  }
  // A skill URI is simply not served, the same answer as access lost mid-read.
  for (const method of ["skills/get", "resources/read"]) {
    const response = await call(method, { uri: "skill://personal-only/SKILL.md" }, { creedId: undefined });
    assert.equal(response.error?.code, -32602, method);
  }
  assert.equal(skills.calls.length, 0, "no library is read without a resolved Strap");

  // Membership removed after the state resolved: the database denies the read.
  libraries.get(COMPANY)!.members.delete(OWNER);
  assert.equal((await call("skills/list", {}, { creedId: COMPANY })).error?.code, -32000);
  assert.equal((await call("skills/get", { uri: "skill://company-only/SKILL.md" }, { creedId: COMPANY })).error?.code, -32602);
  assert.equal((await call("resources/read", { uri: "skill://company-only/SKILL.md" }, { creedId: COMPANY })).error?.code, -32602);
  assert.equal((await call("resources/directory/read", { uri: "skill://company-only" }, { creedId: COMPANY })).error?.code, -32602);
  assert.equal((await call("skills/list", {}, { creedId: PERSONAL, userId: OUTSIDER })).error?.code, -32000);
});

test("library failures become internal errors without leaking details", async () => {
  const failing = {
    SkillError: FakeSkillError,
    async listSkillManifests() {
      throw new FakeSkillError("The skill library is unavailable. Try again.", 503);
    },
    async readSkillFile() {
      throw new Error("connection reset with secret detail");
    },
  };
  const { dispatch } = loadMcpModules(failing);
  const run = (method: string, params: Record<string, unknown>) =>
    dispatch.handleRpcRequest(new Request("https://strap.test/mcp"), { jsonrpc: "2.0", id: 1, method, params }, { creedId: PERSONAL, sections: [], creeds: [] }, { id: OWNER }, null, "read-only", null);
  for (const [method, params] of [
    ["skills/list", {}],
    ["skills/get", { uri: "skill://x/SKILL.md" }],
    ["resources/read", { uri: "skill://x/SKILL.md" }],
    ["resources/directory/read", { uri: "skill://x" }],
  ] as const) {
    const response = await run(method, params);
    assert.equal(response?.error?.code, -32603, method);
    assert.doesNotMatch(response?.error?.message ?? "", /secret/);
  }
});

test("a malformed stored skill is left out of skills/list instead of failing the page", async () => {
  const broken = active(simple("broken"));
  broken.files = [utf8("SKILL.md", "no frontmatter")];
  // Published under the earlier rules, which allowed values YAML 1.1 reads differently.
  const legacy = active(validateSkillBundle({ files: [utf8("SKILL.md", skillMd("name: legacy\ndescription: d\nreviewed: yes"))] }));
  const { call } = setup({ personal: [broken, active(simple("fine")), legacy] });
  const response = await call("skills/list");
  assert.deepEqual((response.result?.skills as Array<{ uri: string }>).map((skill) => skill.uri), ["skill://fine/SKILL.md"]);
  // Not served by skills/list, so no URI of it is served: unknown, not an internal failure.
  for (const name of ["broken", "legacy"]) {
    for (const [method, uri] of [
      ["skills/get", `skill://${name}/SKILL.md`],
      ["resources/read", `skill://${name}/SKILL.md`],
      ["resources/directory/read", `skill://${name}`],
    ] as const) {
      assert.equal((await call(method, { uri })).error?.code, -32602, `${method} ${name}`);
    }
  }
  assert.equal((await call("resources/read", { uri: "skill://fine/SKILL.md" })).error, undefined);
});

test("skill URIs parse strictly and round-trip through percent-encoding", () => {
  assert.deepEqual(parseSkillUri("skill://git-flow/SKILL.md"), { name: "git-flow", path: "SKILL.md" });
  assert.deepEqual(parseSkillUri("skill://git-flow"), { name: "git-flow", path: "" });
  assert.deepEqual(parseSkillUri("skill://git-flow/docs/read%20me.md"), { name: "git-flow", path: "docs/read me.md" });
  assert.equal(skillFileUri("git-flow", "docs/read me.md"), "skill://git-flow/docs/read%20me.md");
  for (const uri of ["skill://", "skill:///SKILL.md", "skill://con/SKILL.md", "skill://a_b/SKILL.md", "skill://git-flow/node_modules/x.js", "skill://git-flow/a%2Fb", null]) {
    assert.equal(parseSkillUri(uri), null, String(uri));
  }
});

test("skill entries reject manifests that cannot be verified", () => {
  const manifest: SkillManifest = {
    name: "ok",
    revision: 1,
    skillMdHead: "---\nname: ok\ndescription: Fine.\n---\n",
    files: [{ path: "SKILL.md", encoding: "utf8", size: 36, sha256: "a".repeat(64) }],
  };
  assert.equal(buildSkillEntry(manifest).resources[0].digest, `sha256:${"a".repeat(64)}`);
  assert.throws(() => buildSkillEntry({ ...manifest, skillMdHead: null }));
  assert.throws(() => buildSkillEntry({ ...manifest, name: "other" }));
  assert.throws(() => buildSkillEntry({ ...manifest, files: [{ ...manifest.files[0], sha256: "not-hex" }] }));
  assert.throws(() => buildSkillEntry({ ...manifest, files: [{ ...manifest.files[0], sha256: "A".repeat(64) }] }));
  assert.throws(() => buildSkillEntry({ ...manifest, files: [{ ...manifest.files[0], size: -1 }] }));
  assert.throws(() => buildSkillEntry({ ...manifest, files: [{ ...manifest.files[0], path: "README.md" }] }));
});

const skillMd = (yaml: string, body = "\nBody.\n") => `---\n${yaml}\n---\n${body}`;

const strict = { strict: true } as const;

test("frontmatter is limited to 16 KiB at publication and when served", () => {
  const filler = (bytes: number) => `metadata:\n  notes: "${"x".repeat(bytes)}"`;
  const head = "name: big\ndescription: Big frontmatter.\n";
  const fits = head + filler(MAX_SKILL_FRONTMATTER_BYTES - head.length - 30);
  assert.ok(new TextEncoder().encode(fits).length <= MAX_SKILL_FRONTMATTER_BYTES);
  assert.equal(validateSkillBundle({ files: [utf8("SKILL.md", skillMd(fits))] }, strict).name, "big");
  const tooBig = head + filler(MAX_SKILL_FRONTMATTER_BYTES);
  assert.throws(() => validateSkillBundle({ files: [utf8("SKILL.md", skillMd(tooBig))] }, strict), /frontmatter exceeds 16 KiB/);
  // Multi-byte characters count in UTF-8 bytes.
  assert.throws(() => parseSkillFrontmatter(skillMd(`${head}metadata:\n  notes: "${"é".repeat(MAX_SKILL_FRONTMATTER_BYTES / 2)}"`), strict), /exceeds/);
});

test("the stored SKILL.md head yields exactly the frontmatter of the whole file", () => {
  const head = "name: edge\ndescription: Edge.\n";
  const largest = head + `metadata:\n  notes: "${"y".repeat(MAX_SKILL_FRONTMATTER_BYTES - head.length - 30)}"`;
  const bom = String.fromCharCode(0xfeff);
  for (const content of [
    `${bom}---\r\n${largest.replace(/\n/g, "\r\n")}\r\n---\r\n${"body ".repeat(10_000)}`,
    skillMd(largest, "z".repeat(50_000)),
  ]) {
    assert.deepEqual(parseSkillFrontmatter(content.slice(0, SKILL_MD_HEAD_CHARS), strict), parseSkillFrontmatter(content, strict));
  }
  // A frontmatter too long for the head never parses from it, even when the
  // cut lands right after a "---" that the full file continues past.
  const long = `---\n${head}notes: ${"w".repeat(SKILL_MD_HEAD_CHARS)}\n---\n`;
  const cut = long.slice(0, SKILL_MD_HEAD_CHARS - 4) + "\n---" + "more\n---\n";
  assert.throws(() => parseSkillFrontmatter(cut.slice(0, SKILL_MD_HEAD_CHARS), strict));
  assert.throws(() => parseSkillFrontmatter(long.slice(0, SKILL_MD_HEAD_CHARS), strict));
});

// YAML text (backslash escapes are YAML escapes, not JavaScript ones).
const BS = String.fromCharCode(92);
const UNSERVABLE = [
  `name: s\ndescription: "Lone ${BS}uD800 surrogate"`,
  `name: s\ndescription: d\nlicense: "x${BS}uD83Dy"`,
  `name: s\ndescription: d\n"${BS}uDC00k": v`,
  "name: s\ndescription: d\nmetadata:\n  ratio: .inf",
  "name: s\ndescription: d\nmetadata:\n  ratio: -.Inf",
  "name: s\ndescription: d\nmetadata:\n  ratio: .nan",
  "name: s\ndescription: d\nmetadata:\n  id: 12345678901234567890",
  "name: s\ndescription: d\nmetadata:\n  ids: [1, 9007199254740993]",
  "name: s\ndescription: d\nmetadata:\n  released: !!timestamp 2001-12-14",
  "name: s\ndescription: d\nlicense: !!timestamp 2001-12-14t21:59:43.10-05:00",
  "name: s\ndescription: d\nmetadata:\n  logo: !!binary aGVsbG8=",
  "name: s\ndescription: d\nmetadata:\n  tags: !!set {a, b}",
];

test("publication and serving reject frontmatter that JSON cannot carry unchanged", () => {
  for (const yaml of UNSERVABLE) {
    assert.throws(() => validateSkillBundle({ files: [utf8("SKILL.md", skillMd(yaml))] }, strict), /valid Unicode|numbers must be finite|invalid or unsupported YAML/, yaml);
  }
  const accepted = parseSkillFrontmatter(skillMd(`name: s\ndescription: "Paired ${BS}uD83D${BS}uDE00 emoji"\nmetadata:\n  id: "12345678901234567890"\n  max: 9007199254740991\n  ratio: 1.5e+300\n  released: "2001-12-14"\n  label: !!str 12`), strict);
  assert.equal(accepted.description, `Paired ${String.fromCodePoint(0x1f600)} emoji`);
  assert.deepEqual(accepted.metadata, { id: "12345678901234567890", max: 9007199254740991, ratio: 1.5e300, released: "2001-12-14", label: "12" });
  const proto = parseSkillFrontmatter(skillMd("name: s\ndescription: d\n__proto__: kept"), strict);
  assert.equal(Object.getPrototypeOf(proto), Object.prototype);
  assert.deepEqual(Object.keys(proto), ["name", "description", "__proto__"]);
});

test("duplicate frontmatter keys are rejected in both modes, in linear time when strict", () => {
  for (const yaml of ["name: s\ndescription: d\nname: t", "name: s\ndescription: d\nmetadata:\n  a: 1\n  a: 2", "name: s\ndescription: d\nlist:\n  - x: 1\n    x: 2"]) {
    assert.throws(() => parseSkillFrontmatter(skillMd(yaml), strict), /keys must be unique strings/, yaml);
    assert.throws(() => parseSkillFrontmatter(skillMd(yaml)), /invalid or unsupported YAML/, yaml);
  }
  const manyKeys = "name: s\ndescription: d\n" + Array.from({ length: 2200 }, (_, index) => `k${index}:`).join("\n");
  assert.ok(new TextEncoder().encode(manyKeys).length <= MAX_SKILL_FRONTMATTER_BYTES);
  const started = performance.now();
  assert.equal(Object.keys(parseSkillFrontmatter(skillMd(manyKeys), strict)).length, 2202);
  assert.ok(performance.now() - started < 1000, "a key-heavy frontmatter at the limit parses quickly");
});

test("skills stored under the earlier rules still validate when read back (CLI sync)", () => {
  const legacy = [
    ...UNSERVABLE,
    `name: s\ndescription: d\nmetadata:\n  notes: "${"x".repeat(MAX_SKILL_FRONTMATTER_BYTES + 100)}"`,
  ];
  for (const yaml of legacy) {
    const bundle = validateSkillBundle({ files: [utf8("SKILL.md", skillMd(yaml))] });
    assert.equal(bundle.name, "s", yaml.slice(0, 60));
    const stored = validateStoredSkill({
      ...bundle,
      id: "11111111-1111-4111-8111-000000000001",
      strapId: PERSONAL,
      revision: 3,
      digest: "c".repeat(64),
      updatedAt: "2026-12-01T00:00:00.000Z",
      archived: true,
    });
    assert.equal(stored.name, "s");
  }
});

test("frontmatter is parsed once per skill revision and the cache is bounded", () => {
  const cache = createSkillEntryCache(40_000);
  const manifest = (name: string, revision: number, description = "Cached."): SkillManifest => ({
    name,
    revision,
    skillMdHead: skillMd(`name: ${name}\ndescription: ${description}`),
    files: [{ path: "SKILL.md", encoding: "utf8", size: 1, sha256: "b".repeat(64) }],
  });
  assert.equal(cache.isCached(PERSONAL, manifest("one", 1)), false);
  const first = cache.entryFor(PERSONAL, manifest("one", 1));
  assert.equal(cache.isCached(PERSONAL, manifest("one", 1)), true);
  const again = cache.entryFor(PERSONAL, manifest("one", 1, "Ignored: same revision."));
  assert.ok(first && again);
  assert.equal(again.frontmatter.description, "Cached.", "a cached revision is not parsed again");
  assert.notEqual(again.frontmatter, first.frontmatter, "each entry gets its own copy");
  assert.equal(cache.entryFor(PERSONAL, manifest("one", 2, "New revision."))?.frontmatter.description, "New revision.");
  assert.equal(cache.entryFor(COMPANY, manifest("one", 1, "Other Strap."))?.frontmatter.description, "Other Strap.");
  const broken = { ...manifest("bad", 1), skillMdHead: "no frontmatter" };
  assert.equal(cache.entryFor(PERSONAL, broken), null);
  assert.equal(cache.isCached(PERSONAL, broken), true, "failures are remembered");
  assert.equal(cache.entryFor(PERSONAL, broken), null);
  for (let index = 0; index < 2000; index++) cache.entryFor(PERSONAL, manifest(`bulk-${index}`, 1));
  assert.ok(cache.size < 2000, "least recently used revisions are evicted");
  assert.ok(cache.size > 100);
  // Entries are weighed by their frontmatter, not the stored SKILL.md head:
  // a long body does not shrink how many revisions fit.
  const roomy = createSkillEntryCache(16 * 1024 * 1024);
  for (let index = 0; index < 250; index++) roomy.entryFor(PERSONAL, { ...manifest(`long-${index}`, 1), skillMdHead: skillMd(`name: long-${index}\ndescription: Long body.`, "b".repeat(SKILL_MD_HEAD_CHARS)) });
  assert.equal(roomy.size, 250);
});

test("a skills/list page stops at its parse budget and the cursor resumes after it", async () => {
  const heavy = (name: string) =>
    active(validateSkillBundle({ files: [utf8("SKILL.md", skillMd(`name: ${name}\ndescription: Heavy.\nmetadata:\n  notes: "${"n".repeat(15_000)}"`))] }, strict));
  const names = Array.from({ length: 30 }, (_, index) => `heavy-${String(index).padStart(2, "0")}`);
  const { call } = setup({ personal: names.map(heavy) });
  const walk = async () => {
    const pages: string[][] = [];
    let cursor: unknown;
    do {
      const response = await call("skills/list", cursor ? { cursor } : {});
      pages.push((response.result?.skills as Array<{ uri: string }>).map((skill) => skill.uri));
      cursor = response.result?.nextCursor;
    } while (cursor && pages.length < 40);
    return pages;
  };
  const cold = await walk();
  assert.ok(cold[0].length < SKILLS_PAGE_SIZE && cold[0].length >= 1, `first cold page holds ${cold[0].length} skills`);
  assert.ok(cold.every((page) => page.length <= Math.ceil(SKILLS_PAGE_PARSE_BUDGET_CHARS / 15_000) + 1));
  assert.deepEqual(cold.flat(), names.map((name) => `skill://${name}/SKILL.md`), "every skill is listed exactly once");
  const warm = await walk();
  assert.deepEqual(warm.map((page) => page.length), [25, 5], "cached revisions fill whole pages");
});

test("strict frontmatter keys are unique strings, so served JSON keeps every field", () => {
  for (const yaml of [
    // "1" and 1 would collapse into one JSON field.
    "name: s\ndescription: d\na: 1\n\"1\": 2\n1: 3",
    "name: s\ndescription: d\nmetadata:\n  1: primary\n  1.0: fallback",
    "name: s\ndescription: d\nmetadata:\n  0x10: a\n  16: b",
    "name: s\ndescription: d\nmetadata:\n  1: one",
    "name: s\ndescription: d\nmetadata:\n  true: on",
    "name: s\ndescription: d\nmetadata:\n  null: x",
    "name: s\ndescription: d\nmetadata:\n  ? [a, b]\n  : x",
    "name: s\ndescription: d\n<<: {allowed-tools: \"Bash(*)\"}",
    "name: s\ndescription: d\nmetadata:\n  <<: {x: 1}",
  ]) {
    assert.throws(() => parseSkillFrontmatter(skillMd(yaml), strict), /keys must be unique strings/, yaml);
  }
  // Quoted keys are ordinary strings, including "<<".
  assert.deepEqual(parseSkillFrontmatter(skillMd("name: s\ndescription: d\n\"<<\": literal\n\"1\": one\n\"true\": yes-ish"), strict), { name: "s", description: "d", "<<": "literal", "1": "one", "true": "yes-ish" });
});

test("strict frontmatter reads the same under YAML 1.1, so every host's parse matches what Strap serves", () => {
  for (const value of ["yes", "No", "ON", "off", "y", "2026-01-01", "2001-12-14t21:59:43.10-05:00", "0777", "1_000", "12:30", "0b101", "0o17", "n", "Y"]) {
    const yaml = `name: s\ndescription: d\nmetadata:\n  value: ${value}`;
    assert.throws(() => parseSkillFrontmatter(skillMd(yaml), strict), /YAML 1.1 parsers read differently/, value);
    // Quoted, the same value is a plain string everywhere.
    assert.equal((parseSkillFrontmatter(skillMd(`name: s\ndescription: d\nmetadata:\n  value: "${value}"`), strict).metadata as Record<string, unknown>).value, value);
    // The earlier rules accepted it, and stored skills keep reading back.
    assert.equal(parseSkillFrontmatter(skillMd(yaml)).name, "s", value);
  }
  assert.throws(() => parseSkillFrontmatter(skillMd("name: s\ndescription: d\nyes: x"), strict), /YAML 1.1 parsers read differently/);
  // YAML 1.1 reads U+0085, U+2028 and U+2029 as line breaks, even inside quotes; the escapes read the same everywhere.
  for (const code of [0x85, 0x2028, 0x2029]) {
    const raw = `name: s\ndescription: "A${String.fromCharCode(code)}  B"`;
    assert.throws(() => parseSkillFrontmatter(skillMd(raw), strict), /read as a line break/, code.toString(16));
    assert.equal(parseSkillFrontmatter(skillMd(raw)).name, "s", "stored skills keep reading back");
  }
  assert.equal(parseSkillFrontmatter(skillMd(`name: s\ndescription: "A${BS}L B"`), strict).description, `A${String.fromCharCode(0x2028)} B`);
  assert.throws(() => parseSkillFrontmatter(skillMd("name: s\ndescription: d\nlist: [a, on]"), strict), /YAML 1.1 parsers read differently/);
  assert.deepEqual(
    parseSkillFrontmatter(skillMd("name: s\ndescription: d\nmetadata:\n  count: 3\n  big: 9007199254740991\n  hex: 0x1F\n  f: 0.25\n  e: 1.5e+3\n  t: true\n  F: False\n  z: null\n  tilde: ~\n  version: 1.0.1"), strict).metadata,
    { count: 3, big: 9007199254740991, hex: 31, f: 0.25, e: 1500, t: true, F: false, z: null, tilde: null, version: "1.0.1" },
  );
});

test("strict publication never accepts frontmatter that lenient read-back rejects", () => {
  const corpus = [
    "name: s\ndescription: d",
    "name: s\ndescription: >-\n  Folded\n  text.\nlicense: MIT\nmetadata:\n  author: a\n  version: \"1.0\"\n  tags: [a, b]\n  count: 3\n  f: 0.25\n  t: true\n  z: null",
    "name: s\ndescription: d\nmetadata:\n  \"1\": one\n  \"2\": two\n  \"1.5\": half",
    "name: s\ndescription: d\nnested:\n  - {a: 1, b: [1, 2]}\n  - c: {d: e}",
    "name: s\ndescription: d\n\"<<\": literal\n__proto__: kept",
  ];
  for (const yaml of corpus) {
    const bundle = validateSkillBundle({ files: [utf8("SKILL.md", skillMd(yaml))] }, strict);
    assert.equal(validateStoredSkill({ ...bundle, id: "x", strapId: PERSONAL, revision: 1, digest: "d".repeat(64), updatedAt: "2026-12-01T00:00:00.000Z", archived: false }).name, "s", yaml);
  }
});

test("skills/list skips unservable legacy skills without returning an empty page", async () => {
  // Published under the earlier rules: large but parseable, then refused by strict serving.
  const legacy = (name: string) =>
    active(validateSkillBundle({ files: [utf8("SKILL.md", skillMd(`name: ${name}\ndescription: Legacy.\nmetadata:\n  id: 12345678901234567890\n  notes: "${"l".repeat(15_000)}"`))] }));
  const fine = (name: string) => active(simple(name));
  const walk = async (call: ReturnType<typeof setup>["call"]) => {
    const pages: string[][] = [];
    let cursor: unknown;
    do {
      const response = await call("skills/list", cursor ? { cursor } : {});
      pages.push((response.result?.skills as Array<{ uri: string }>).map((skill) => skill.uri));
      cursor = response.result?.nextCursor;
    } while (cursor && pages.length < 60);
    return pages;
  };
  const leading = setup({ personal: [...["a-0", "a-1", "a-2", "a-3", "a-4"].map(legacy), ...["b-0", "b-1", "b-2"].map(fine)] });
  const first = await walk(leading.call);
  assert.ok(first[0].length > 0, "the first page holds the servable skills after the legacy ones");
  assert.deepEqual(first.flat(), ["b-0", "b-1", "b-2"].map((name) => `skill://${name}/SKILL.md`));

  // A whole database page of legacy skills is read past, within a hard parse ceiling.
  const legacyNames = Array.from({ length: 30 }, (_, index) => `a-${String(index).padStart(2, "0")}`);
  const deep = setup({ personal: [...legacyNames.map(legacy), ...["z-0", "z-1"].map(fine)] });
  const cold = await walk(deep.call);
  assert.deepEqual(cold.flat(), ["z-0", "z-1"].map((name) => `skill://${name}/SKILL.md`), "servable skills are listed exactly once");
  // Each call parses up to the hard ceiling: four page budgets, two parses per character.
  const ceiling = Math.ceil((legacyNames.length * 2 * 15_100) / (SKILLS_PAGE_PARSE_BUDGET_CHARS * 4)) + 1;
  assert.ok(cold.length <= ceiling, `a cold walk takes ${cold.length} calls`);
  assert.deepEqual(await walk(deep.call), [["skill://z-0/SKILL.md", "skill://z-1/SKILL.md"]], "a warm walk is one page");
});

test("directory listings, MIME types and cursors", () => {
  const files = [
    { path: "SKILL.md", encoding: "utf8" as const, size: 1 },
    { path: "b/c.txt", encoding: "utf8" as const, size: 2 },
    { path: "b/d/e.png", encoding: "base64" as const, size: 3 },
  ];
  assert.deepEqual(listSkillDirectory("s", "b", files), [
    { uri: "skill://s/b/c.txt", name: "c.txt", mimeType: "text/plain", size: 2 },
    { uri: "skill://s/b/d", name: "d", mimeType: "inode/directory" },
  ]);
  assert.equal(listSkillDirectory("s", "SKILL.md", files), "not-directory");
  assert.equal(listSkillDirectory("s", "x", files), null);
  assert.equal(skillMimeType("a/b.unknown", "utf8"), "text/plain");
  assert.equal(skillMimeType("a/b.unknown", "base64"), "application/octet-stream");
  assert.equal(skillMimeType("Makefile", "utf8"), "text/plain");
  assert.equal(skillMimeType("a/.png", "base64"), "application/octet-stream");
  assert.equal(skillMimeType("logo.PNG", "base64"), "image/png");
  // Extensions that name Object.prototype members fall back like any unknown one.
  for (const name of ["config.__proto__", "a.constructor", "a.toString", "a.hasOwnProperty"]) {
    assert.equal(skillMimeType(name, "utf8"), "text/plain", name);
  }
  assert.equal(decodeSkillsCursor(encodeSkillsCursor("abc-1")), "abc-1");
  assert.equal(decodeSkillsCursor(undefined), undefined);
  assert.equal(decodeSkillsCursor("%%%"), null);
});

test("skill payload batches are rejected for the Skills extension and skill:// reads", () => {
  const request = (method: string, params: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
  for (const payload of [
    request("skills/list"),
    request("skills/get", { uri: "skill://x/SKILL.md" }),
    request("resources/read", { uri: "skill://x/SKILL.md" }),
    request("resources/read", { uri: "SKILL://x/SKILL.md" }),
    request("resources/directory/read", { uri: "skill://x" }),
  ]) {
    assert.equal(isSkillPayloadBatch([payload]), false, "a single request is allowed");
    assert.equal(isSkillPayloadBatch([payload, request("tools/list")]), true);
    assert.equal(isSkillPayloadBatch(Array.from({ length: 64 }, () => payload)), true);
  }
  assert.equal(isSkillPayloadBatch([request("resources/read", { uri: "strap://profile" }), request("resources/read", { uri: "strap://profile/core" })]), false);
  assert.equal(isSkillPayloadBatch([request("initialize"), request("tools/list")]), false);
});

test("2026-07-28 header validation and HTTP status mapping", () => {
  const { versioning } = setup().modules;
  const headers = (values: Record<string, string>) => new Request("https://strap.test/mcp", { method: "POST", headers: values });
  const body = { jsonrpc: "2.0", id: 1, method: "resources/read", params: { ...modern, uri: "skill://x/read me.md" } };
  const complete = { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "resources/read", "Mcp-Name": "skill://x/read me.md" };
  assert.equal(versioning.headerMismatch(headers(complete), body), null);
  assert.equal(versioning.headerMismatch(headers({ ...complete, "Mcp-Name": `=?base64?${btoa("skill://x/read me.md")}?=` }), body), null);
  // Exactly one wrong value per case.
  assert.match(versioning.headerMismatch(headers({ ...complete, "MCP-Protocol-Version": "2025-11-25" }), body) ?? "", /MCP-Protocol-Version header value/);
  assert.match(versioning.headerMismatch(headers({ ...complete, "Mcp-Method": "tools/call" }), body) ?? "", /Mcp-Method header value/);
  assert.match(versioning.headerMismatch(headers({ ...complete, "Mcp-Name": "skill://x/other.md" }), body) ?? "", /Mcp-Name header value/);
  assert.match(versioning.headerMismatch(headers({ ...complete, "Mcp-Name": "=?base64?!!!?=" }), body) ?? "", /Mcp-Name/);
  // The sentinel markers are case-sensitive: an uppercase one is a literal name.
  assert.match(versioning.headerMismatch(headers({ ...complete, "Mcp-Name": `=?BASE64?${btoa("skill://x/read me.md")}?=` }), body) ?? "", /Mcp-Name header value/);
  // Characters outside printable ASCII are never normalized away.
  const nbsp = String.fromCharCode(0xa0);
  const latin1Request = new Request("https://strap.test/mcp", { method: "POST", headers: new Headers([["MCP-Protocol-Version", "2026-07-28"], ["Mcp-Method", `resources/read${nbsp}`], ["Mcp-Name", "skill://x/read me.md"]]) });
  assert.match(versioning.headerMismatch(latin1Request, body) ?? "", /outside printable ASCII/);
  // A 2026-07-28 request must carry the standard headers.
  assert.match(versioning.headerMismatch(headers({}), body) ?? "", /required MCP-Protocol-Version, Mcp-Method, Mcp-Name header missing/);
  for (const omitted of Object.keys(complete)) {
    const partial = Object.fromEntries(Object.entries(complete).filter(([key]) => key !== omitted));
    assert.match(versioning.headerMismatch(headers(partial), body) ?? "", new RegExp(`required ${omitted} header missing`), omitted);
  }
  const listBody = { jsonrpc: "2.0", id: 2, method: "skills/list", params: { ...modern } };
  assert.equal(versioning.headerMismatch(headers({ "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "skills/list" }), listBody), null, "Mcp-Name applies only to named methods");
  // The header version must match a body version of any era.
  const olderBody = { jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25" } } };
  assert.match(versioning.headerMismatch(headers({ "MCP-Protocol-Version": "2026-07-28" }), olderBody) ?? "", /MCP-Protocol-Version/);
  // Mirrored headers are checked even on legacy bodies, so a gateway that
  // routes on Mcp-Method cannot be bypassed by omitting _meta.
  const legacy = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  assert.match(versioning.headerMismatch(headers({ "MCP-Protocol-Version": "2025-11-25", "Mcp-Method": "skills/list" }), legacy) ?? "", /Mcp-Method/);
  assert.match(versioning.headerMismatch(headers({ "Mcp-Name": "x" }), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "strap_publish_skill" } }) ?? "", /Mcp-Name/);
  assert.equal(versioning.headerMismatch(headers({ "MCP-Protocol-Version": "2025-06-18" }), legacy), null, "legacy clients are unaffected");
  // A 2026-07-28 header declares a modern request: its body must carry the version.
  assert.match(versioning.headerMismatch(headers({ "MCP-Protocol-Version": "2026-07-28" }), legacy) ?? "", /no matching protocol version/);
  const initialize = { jsonrpc: "2.0", id: 4, method: "initialize", params: { protocolVersion: "2026-07-28" } };
  assert.equal(versioning.headerMismatch(headers({ "MCP-Protocol-Version": "2026-07-28" }), initialize), null, "initialize predates per-request metadata");
  assert.equal(versioning.headerMismatch(headers({ "MCP-Protocol-Version": "2026-07-28" }), { jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.equal(versioning.modernHttpStatus(body, { error: { code: -32022 } }), 400);
  assert.equal(versioning.modernHttpStatus(body, { error: { code: -32020 } }), 400);
  assert.equal(versioning.modernHttpStatus(body, { error: { code: -32601 } }), 404);
  assert.equal(versioning.modernHttpStatus(body, { error: { code: -32602 } }), 200);
  assert.equal(versioning.modernHttpStatus(body, { result: {} }), 200);
  assert.equal(versioning.modernHttpStatus(legacy, { error: { code: -32601 } }), 200, "legacy clients keep 200");
  assert.equal(versioning.modernHttpStatus(olderBody, { error: { code: -32601 } }), 200, "an older version in _meta keeps its 200");
  assert.equal(versioning.modernHttpStatus(olderBody, { error: { code: -32022 } }), 400);
});

test("the MCP route wires batch guards, header checks and HTTP status for the Skills extension", async () => {
  const libraries = new Map<string, FakeLibrary>([[PERSONAL, { members: new Set([OWNER]), skills: [active(pdfTools())] }]]);
  const skills = fakeSkills(libraries);
  const route = loadMcpRoute(skills, { userId: OWNER, creedId: PERSONAL });
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const response = await route.POST(new Request("https://strap.test/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer test-token", "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }));
    return { status: response.status, json: await response.json() };
  };
  const rpc = (method: string, params: Record<string, unknown> = {}, id = 1) => ({ jsonrpc: "2.0", id, method, params });
  const modernHeaders = (method: string, name?: string): Record<string, string> => ({
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    ...(name ? { "Mcp-Name": name } : {}),
  });

  const list = await post(rpc("skills/list", { ...modern }), modernHeaders("skills/list"));
  assert.equal(list.status, 200);
  assert.equal(list.json.result.skills[0].uri, "skill://pdf-tools/SKILL.md");
  const read = await post(rpc("resources/read", { ...modern, uri: "skill://pdf-tools/assets/logo.bin" }), modernHeaders("resources/read", "skill://pdf-tools/assets/logo.bin"));
  assert.equal(read.status, 200);
  assert.deepEqual(Uint8Array.from(Buffer.from(read.json.result.contents[0].blob, "base64")), BINARY);

  // Skill payloads may not be multiplied in a batch, mixed or not.
  skills.calls.length = 0;
  for (const batch of [
    [rpc("skills/list", {}, 1), rpc("tools/list", {}, 2)],
    Array.from({ length: 64 }, (_, index) => rpc("resources/read", { uri: "skill://pdf-tools/assets/logo.bin" }, index)),
    [rpc("skills/get", { uri: "skill://pdf-tools/SKILL.md" }, 1), rpc("resources/directory/read", { uri: "skill://pdf-tools" }, 2)],
  ]) {
    const response = await post(batch);
    assert.equal(response.status, 400);
    assert.equal(response.json.error.code, -32600);
  }
  assert.equal(skills.calls.length, 0, "rejected batches read nothing");
  const profiles = await post([rpc("resources/read", { uri: "strap://profile" }, 1), rpc("resources/read", { uri: "strap://profile/core" }, 2)]);
  assert.equal(profiles.status, 200);
  assert.equal(profiles.json.length, 2);

  // Header mismatches and modern batches are rejected before dispatch.
  const mismatch = await post(rpc("skills/list", { ...modern }), modernHeaders("tools/list"));
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.json.error.code, -32020);
  const missing = await post(rpc("skills/list", { ...modern }));
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error.code, -32020);
  const headerOnly = await post(rpc("tools/list"), { "MCP-Protocol-Version": "2026-07-28" });
  assert.equal(headerOnly.status, 400, "a 2026-07-28 header needs the version in the body too");
  assert.equal(headerOnly.json.error.code, -32020);
  const wrapped = await post([rpc("skills/list", { ...modern })], modernHeaders("tools/list"));
  assert.equal(wrapped.status, 400);
  assert.equal(wrapped.json.error.code, -32600);
  assert.equal(skills.calls.length, 0);

  // Modern errors carry their HTTP status; legacy requests keep 200.
  const unsupported = await post(rpc("skills/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } }), { "MCP-Protocol-Version": "2099-01-01", "Mcp-Method": "skills/list" });
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.json.error.code, -32022);
  const unknownModern = await post(rpc("nope/nope", { ...modern }), modernHeaders("nope/nope"));
  assert.equal(unknownModern.status, 404);
  const unknownLegacy = await post(rpc("nope/nope"));
  assert.equal(unknownLegacy.status, 200);
  assert.equal(unknownLegacy.json.error.code, -32601);
  const archived = await post(rpc("skills/get", { ...modern, uri: "skill://missing/SKILL.md" }), modernHeaders("skills/get"));
  assert.equal(archived.status, 200, "-32602 is an ordinary JSON-RPC error");
  assert.equal(archived.json.error.code, -32602);
});

test("batches carrying 2026-07-28 metadata or headers are rejected; legacy batches are not", () => {
  const { versioning } = setup().modules;
  const headers = (values: Record<string, string>) => new Request("https://strap.test/mcp", { method: "POST", headers: values });
  const legacy = [{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { jsonrpc: "2.0", id: 2, method: "prompts/list" }];
  assert.equal(versioning.modernBatchError(headers({}), legacy), null);
  assert.equal(versioning.modernBatchError(headers({ "MCP-Protocol-Version": "2025-06-18" }), legacy), null);
  const wrapped = [{ jsonrpc: "2.0", id: 1, method: "skills/list", params: { ...modern } }];
  assert.match(versioning.modernBatchError(headers({}), wrapped) ?? "", /not supported for 2026-07-28/);
  const modernHeaders: Array<Record<string, string>> = [{ "Mcp-Method": "tools/list" }, { "Mcp-Name": "x" }, { "MCP-Protocol-Version": "2026-07-28" }];
  for (const values of modernHeaders) {
    assert.match(versioning.modernBatchError(headers(values), legacy) ?? "", /not supported/, JSON.stringify(values));
  }
});
