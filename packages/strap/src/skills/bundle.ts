// Portable skill format shared by the CLI, browser editor, and server validator.
import { isScalar, parseDocument, visit } from "yaml";

export const MAX_SKILL_FILES = 512;
export const MAX_SKILL_BYTES = 10 * 1024 * 1024;
export const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024;
/** Maximum serialized JSON payload accepted for one skill bundle (fits a 10 MiB worst-case bundle). */
export const MAX_SKILL_JSON_BYTES = 24 * 1024 * 1024;
/** Skills per profile, archived ones included. strap_skill_publish enforces the same cap. */
export const MAX_SKILLS_PER_PROFILE = 250;
/** Current bundles plus retained history per profile, as enforced by strap_skill_publish. */
export const MAX_SKILL_LIBRARY_BYTES = 128 * 1024 * 1024;
/** UTF-8 bytes between the SKILL.md frontmatter delimiters. Bounds synchronous YAML parsing. */
export const MAX_SKILL_FRONTMATTER_BYTES = 16 * 1024;

export type SkillFile = {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
  executable: boolean;
};
export type SkillBundle = {
  name: string;
  description: string;
  files: SkillFile[];
};
export type SkillSummary = {
  id: string;
  strapId: string;
  name: string;
  description: string;
  revision: number;
  digest: string;
  fileCount: number;
  byteCount: number;
  updatedAt: string;
  archived: boolean;
};
export type StoredSkill = SkillSummary & { files: SkillFile[] };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateSkillName(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 64 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
  ) {
    throw new Error(
      "Use a skill name of 1–64 lowercase letters, numbers, and single hyphens.",
    );
  }
  // Windows device names remain reserved even with an extension.
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(value))
    throw new Error("That skill name is reserved by the operating system.");
  return value;
}

export function validateSkillPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 240 ||
    value.split("/").length > 12
  )
    throw new Error("Invalid skill file path.");
  const parts = value.split("/");
  if (
    parts.some(
      (part) =>
        !/^[a-zA-Z0-9_][a-zA-Z0-9_. -]*$/.test(part) ||
        /[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part),
    )
  ) {
    throw new Error(
      "Skill paths must be portable relative paths without hidden folders, traversal, or device names.",
    );
  }
  if (
    parts.some((part) =>
      /^(node_modules|credentials(?:\..*)?|id_(rsa|ed25519)(?:\..*)?)$/i.test(
        part,
      ),
    )
  ) {
    throw new Error("Keep dependencies and credentials outside skill bundles.");
  }
  return value;
}

export function fileBytes(
  file: Pick<SkillFile, "content" | "encoding">,
): Uint8Array {
  if (file.encoding === "utf8") return new TextEncoder().encode(file.content);
  if (
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      file.content,
    )
  )
    throw new Error("Invalid base64 skill file.");
  const decoded = atob(file.content);
  if (btoa(decoded) !== file.content)
    throw new Error("Non-canonical base64 skill file.");
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

export function encodeSkillFile(
  path: string,
  bytes: Uint8Array,
  executable = false,
): SkillFile {
  validateSkillPath(path);
  try {
    const content = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    // Escaped control bytes can expand sixfold in JSON. Keep the manifest
    // editable, but use base64 for assets when it gives a smaller wire value.
    const textBytes = new TextEncoder().encode(JSON.stringify(content)).length;
    const base64Bytes = 4 * Math.ceil(bytes.length / 3) + 2;
    if (!content.includes("\0") && (path === "SKILL.md" || textBytes <= base64Bytes))
      return { path, content, encoding: "utf8", executable };
  } catch {
    // Invalid UTF-8 is retained losslessly below.
  }
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { path, content: btoa(binary), encoding: "base64", executable };
}

/**
 * How strictly SKILL.md frontmatter is checked. Publication and serving over
 * MCP use `strict`: a 16 KiB limit, unique string keys, no YAML 1.1 tags,
 * values that read the same under YAML 1.1 and 1.2, and only values JSON
 * carries unchanged. Reading skills that were stored earlier (CLI sync,
 * folder inspection) keeps the lenient rules they were published under.
 */
export type FrontmatterPolicy = { strict?: boolean };

/** The YAML between the SKILL.md frontmatter delimiters, or null without frontmatter. */
export function skillFrontmatterSource(content: string): string | null {
  const frontmatter = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(
    content,
  );
  return frontmatter?.[1] || null;
}

/** Parse SKILL.md YAML frontmatter into the plain object an author wrote. */
export function parseSkillFrontmatter(
  content: string,
  policy: FrontmatterPolicy = {},
): Record<string, unknown> {
  const source = skillFrontmatterSource(content);
  if (!source)
    throw new Error(
      "SKILL.md needs YAML frontmatter with name and description.",
    );
  const strict = policy.strict === true;
  // YAML parsing is synchronous and superlinear in the worst case; bound it.
  if (strict && new TextEncoder().encode(source).length > MAX_SKILL_FRONTMATTER_BYTES)
    throw new Error(
      `SKILL.md frontmatter exceeds ${MAX_SKILL_FRONTMATTER_BYTES / 1024} KiB. Move long content into the body or a supporting file.`,
    );
  if (strict && YAML11_LINE_BREAKS.test(source))
    throw new Error(
      "SKILL.md frontmatter contains a U+0085, U+2028 or U+2029 character, which YAML 1.1 parsers read as a line break. Write it as the escape \\N, \\L or \\P inside double quotes.",
    );
  const document = parseDocument(source, {
    // yaml's own duplicate-key check is quadratic; strict mode checks linearly below.
    uniqueKeys: !strict,
    schema: "core",
    prettyErrors: false,
    // Strict: exact integers, so ones a JSON parser would round can be
    // refused, and YAML 1.1 tags (!!timestamp, !!binary, ...) are unresolved.
    ...(strict ? { intAsBigInt: true, resolveKnownTags: false } : {}),
  });
  if (document.errors.length || document.warnings.length)
    throw new Error(
      "SKILL.md frontmatter contains invalid or unsupported YAML.",
    );
  if (strict && hasUnportableKeys(document))
    throw new Error(
      "SKILL.md frontmatter keys must be unique strings. Quote numeric or boolean keys, and don't use YAML merge keys (<<).",
    );
  let metadata: unknown;
  try {
    metadata = document.toJS({ maxAliasCount: 0 });
  } catch {
    throw new Error("YAML aliases are not supported in skill metadata.");
  }
  if (!isRecord(metadata))
    throw new Error("SKILL.md frontmatter must be a mapping.");
  if (!strict) return metadata;
  const portable = jsonSafeFrontmatter(metadata) as Record<string, unknown>;
  if (!readsTheSameAsYaml11(source, metadata))
    throw new Error(
      "SKILL.md frontmatter has unquoted keys or values that YAML 1.1 parsers read differently, such as yes, no, on, off, dates, or numbers with leading zeros or underscores. Quote them as strings.",
    );
  return portable;
}

// MCP hosts compare served frontmatter with their own parse of SKILL.md, and
// JSON object keys are strings: a YAML key such as 1 or true would reach them
// renamed and could collide with "1". Keys must be unique strings, checked in
// linear time (yaml's uniqueKeys option is quadratic). YAML 1.1 merge keys
// (<<) are refused too, because some hosts merge them and Strap would serve a
// literal key.
function hasUnportableKeys(document: ReturnType<typeof parseDocument>): boolean {
  let rejected = false;
  visit(document, {
    Map(_, map) {
      const seen = new Set<string>();
      for (const pair of map.items) {
        const key = isScalar(pair.key) ? pair.key.value : undefined;
        const merge = key === "<<" && isScalar(pair.key) && pair.key.type === "PLAIN";
        if (typeof key !== "string" || merge || seen.has(key)) {
          rejected = true;
          return visit.BREAK;
        }
        seen.add(key);
      }
    },
  });
  return rejected;
}

// YAML 1.1 parsers (PyYAML among them) treat these characters as line breaks
// and fold them away, while YAML 1.2 keeps them, even inside quotes.
const YAML11_LINE_BREAKS = new RegExp(`[${String.fromCharCode(0x85, 0x2028, 0x2029)}]`);

// Many hosts still resolve unquoted scalars by YAML 1.1 rules, where yes, on,
// 2026-01-01, 0777 and 1_000 are not the strings YAML 1.2 reads. Strict
// frontmatter must read the same under both, so every host's parse matches
// what Strap serves.
function readsTheSameAsYaml11(source: string, value: unknown): boolean {
  const document = parseDocument(source, {
    version: "1.1",
    uniqueKeys: false,
    intAsBigInt: true,
    prettyErrors: false,
  });
  if (document.errors.length || document.warnings.length) return false;
  try {
    return typedJson(document.toJS({ maxAliasCount: 0 })) === typedJson(value);
  } catch {
    return false;
  }
}

// JSON that keeps YAML's scalar types apart, so the string "2026-01-01" and a
// date, or 1 and 1.0, never compare equal.
function typedJson(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key: string, item: unknown) {
    const raw = this[key];
    if (typeof raw === "bigint") return { int: raw.toString() };
    if (raw instanceof Date) return { date: raw.toISOString() };
    return item;
  });
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xdc00 && code <= 0xdfff) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    }
  }
  return false;
}

const UNSAFE_NUMBER =
  "SKILL.md frontmatter numbers must be finite, and integers no larger than 2^53. Quote other values as strings.";

// Frontmatter is served to MCP clients as JSON and must survive that
// unchanged: YAML escapes can produce lone surrogates, and YAML numbers can be
// infinite, NaN, or integers JSON parsers round. Returns the frontmatter with
// exact integers converted back to numbers.
function jsonSafeFrontmatter(value: unknown): unknown {
  if (typeof value === "string") {
    if (hasLoneSurrogate(value))
      throw new Error("SKILL.md frontmatter must be valid Unicode.");
    return value;
  }
  if (typeof value === "bigint") {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER))
      throw new Error(UNSAFE_NUMBER);
    return Number(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(UNSAFE_NUMBER);
    return value;
  }
  if (Array.isArray(value)) return value.map(jsonSafeFrontmatter);
  if (isRecord(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new Error(
        "SKILL.md frontmatter can hold only strings, numbers, booleans, null, lists and mappings.",
      );
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      jsonSafeFrontmatter(key);
      // defineProperty keeps a "__proto__" key an ordinary own property.
      Object.defineProperty(result, key, {
        value: jsonSafeFrontmatter(item),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return result;
  }
  return value;
}

export function validateSkillBundle(
  input: unknown,
  policy: FrontmatterPolicy = {},
): SkillBundle {
  if (
    !isRecord(input) ||
    !Array.isArray(input.files) ||
    input.files.length === 0 ||
    input.files.length > MAX_SKILL_FILES
  ) {
    throw new Error(
      `A skill needs 1–${MAX_SKILL_FILES} files, including SKILL.md.`,
    );
  }
  let total = 0;
  const paths = new Set<string>();
  const casing = new Map<string, string>();
  const files = input.files
    .map((raw): SkillFile => {
      if (
        !isRecord(raw) ||
        typeof raw.content !== "string" ||
        !["utf8", "base64"].includes(String(raw.encoding)) ||
        typeof raw.executable !== "boolean"
      )
        throw new Error("Invalid skill file.");
      const path = validateSkillPath(raw.path);
      const folded = path.toLowerCase();
      if (paths.has(folded))
        throw new Error(
          "Duplicate skill paths, including case-only differences, are not supported.",
        );
      paths.add(folded);
      const segments = path.split("/");
      for (let index = 1; index <= segments.length; index++) {
        const prefix = segments.slice(0, index).join("/");
        const previous = casing.get(prefix.toLowerCase());
        if (previous && previous !== prefix) throw new Error("Use consistent file and folder casing across the skill bundle.");
        casing.set(prefix.toLowerCase(), prefix);
      }
      if (raw.content.length > MAX_SKILL_FILE_BYTES * 2)
        throw new Error("A skill file exceeds 2 MiB.");
      const file: SkillFile = {
        path,
        content: raw.content,
        encoding: raw.encoding as SkillFile["encoding"],
        executable: raw.executable,
      };
      const bytes = fileBytes(file);
      if (bytes.length > MAX_SKILL_FILE_BYTES)
        throw new Error("A skill file exceeds 2 MiB.");
      // UTF-8 text must round-trip, including rejecting lone surrogate code units.
      if (
        file.encoding === "utf8" &&
        new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes) !==
          file.content
      )
        throw new Error("Skill text must be valid UTF-8.");
      total += bytes.length;
      if (total > MAX_SKILL_BYTES)
        throw new Error("The skill bundle exceeds 10 MiB.");
      return encodeSkillFile(path, bytes, file.executable);
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++)
      if (paths.has(parts.slice(0, i).join("/")))
        throw new Error("A skill path cannot be both a file and a folder.");
  }
  const main = files.find((file) => file.path === "SKILL.md");
  if (!main || main.encoding !== "utf8")
    throw new Error("Include a UTF-8 SKILL.md file at the root of the skill.");
  const metadata = parseSkillFrontmatter(main.content, policy);
  const name = validateSkillName(metadata.name);
  const description = metadata.description;
  if (
    typeof description !== "string" ||
    !description.trim() ||
    description.length > 1024
  )
    throw new Error("SKILL.md needs a description of 1–1024 characters.");
  if (input.name !== undefined && input.name !== name)
    throw new Error(
      "The skill name must match SKILL.md frontmatter and its directory name.",
    );
  return { name, description: description.trim(), files };
}

// Hash this representation rather than input JSON property order. No EOL rewriting.
export function canonicalSkillContent(bundle: SkillBundle): string {
  return JSON.stringify(
    bundle.files.map(({ path, content, encoding, executable }) => ({
      path,
      content,
      encoding,
      executable,
    })),
  );
}

export function validateStoredSkill(value: unknown): StoredSkill {
  if (!isRecord(value)) throw new Error("Invalid skill response.");
  const bundle = validateSkillBundle(value);
  if (
    typeof value.id !== "string" ||
    typeof value.strapId !== "string" ||
    !Number.isSafeInteger(value.revision) ||
    Number(value.revision) < 1 ||
    typeof value.digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.digest) ||
    typeof value.updatedAt !== "string" ||
    typeof value.archived !== "boolean"
  )
    throw new Error("Invalid skill revision metadata.");
  return {
    ...bundle,
    id: value.id,
    strapId: value.strapId,
    revision: Number(value.revision),
    digest: value.digest,
    updatedAt: value.updatedAt,
    archived: value.archived,
    fileCount: bundle.files.length,
    byteCount: bundle.files.reduce(
      (size, file) => size + fileBytes(file).length,
      0,
    ),
  };
}
