// Shared helpers for skill tests. Not a test file: the runner only loads *.test.js.
import type { TestContext } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateSkillBundle, type SkillBundle, type StoredSkill } from "../src/skills/bundle.js";
import { skillDigest } from "../src/skills/files.js";
import type { SkillRemote } from "../src/skills/sync.js";

export function manifest(name: string, body = "Do the work.") {
  return `---\nname: ${name}\ndescription: Test skill ${name}.\n---\n\n${body}\n`;
}

export function bundleOf(name: string, body?: string): SkillBundle {
  return validateSkillBundle({
    files: [{ path: "SKILL.md", content: manifest(name, body), encoding: "utf8", executable: false }],
  });
}

export async function writeSkill(root: string, name: string, body?: string) {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, name, "SKILL.md"), manifest(name, body));
}

export async function tempRoot(t: TestContext, prefix = "strap-skill-test-") {
  const root = await mkdtemp(join(tmpdir(), prefix));
  // This exact temporary directory is created and owned by this test.
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export function stored(bundle: SkillBundle, revision: number, archived = false): StoredSkill {
  return {
    ...bundle,
    id: bundle.name,
    strapId: "profile-a",
    revision,
    digest: skillDigest(bundle),
    fileCount: bundle.files.length,
    byteCount: 10,
    updatedAt: new Date().toISOString(),
    archived,
  };
}

export function memoryRemote(options: { canManage?: boolean } = {}) {
  const store = new Map<string, StoredSkill>();
  const published: string[] = [];
  let failNext: Error | undefined;
  const remote: SkillRemote = {
    async list() {
      return {
        strapId: "profile-a",
        canManage: options.canManage ?? true,
        skills: [...store.values()].map(({ name, archived }) => ({ name, archived })),
      };
    },
    async get(name) {
      const value = store.get(name);
      if (!value) throw new Error("Missing skill");
      return structuredClone(value);
    },
    async publish(value, baseRevision) {
      if (failNext) {
        const error = failNext;
        failNext = undefined;
        throw error;
      }
      const current = store.get(value.name);
      if ((current?.revision ?? 0) !== baseRevision) throw new Error("Revision conflict");
      published.push(value.name);
      const next = stored(value, baseRevision + 1);
      store.set(value.name, next);
      return structuredClone(next);
    },
  };
  return {
    remote,
    store,
    published,
    failOnce(error: Error) {
      failNext = error;
    },
  };
}
