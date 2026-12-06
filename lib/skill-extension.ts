// MCP Skills extension (io.modelcontextprotocol/skills, SEP-2640): skill://
// URIs, Skill entries and directory listings for the connected skill library.
// Pure helpers only; server/mcp/skills-extension.ts performs the reads.
import {
  MAX_SKILL_FRONTMATTER_BYTES,
  parseSkillFrontmatter,
  skillFrontmatterSource,
  validateSkillName,
  validateSkillPath,
} from "../packages/strap/src/skills/bundle.ts";

export const SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";
export const SKILL_ENTRY_PATH = "SKILL.md";
export const DIRECTORY_MIME_TYPE = "inode/directory";
/** Skills per skills/list page. Bounds the SKILL.md text and hashing per request. */
export const SKILLS_PAGE_SIZE = 25;
/** Freshness hint for skill listings, entries, directories and file reads. */
export const SKILL_CACHE_TTL_MS = 60_000;

const SKILL_SCHEME = "skill://";
const MAX_SKILL_URI_LENGTH = 1024;
const CURSOR_PREFIX = "strap-skills:v1:";

/**
 * Characters of SKILL.md stored as strap_skills.skill_md_head. Covers a
 * frontmatter block at MAX_SKILL_FRONTMATTER_BYTES plus its delimiters, so
 * parsing the head yields exactly the frontmatter of the whole file; a longer
 * block fails the frontmatter limit either way. Matches the 0006 migration.
 */
export const SKILL_MD_HEAD_CHARS = 16_400;

/** One file in strap_skills.manifest, maintained by trigger at publication. */
export type SkillManifestFile = {
  path: string;
  encoding: "utf8" | "base64";
  size: number;
  /** Lowercase hex SHA-256 of the raw bytes. */
  sha256: string;
};

export type SkillManifest = {
  name: string;
  revision: number;
  /** The first SKILL_MD_HEAD_CHARS of SKILL.md, or null without a UTF-8 SKILL.md. */
  skillMdHead: string | null;
  files: SkillManifestFile[];
};

export type SkillResource = { uri: string; digest: string; size: number };

export type SkillEntry = {
  uri: string;
  frontmatter: Record<string, unknown> & { name: string; description: string };
  resources: SkillResource[];
};

export type SkillDirectoryChild = {
  uri: string;
  name: string;
  mimeType: string;
  size?: number;
};

export function isSkillUri(value: unknown): value is string {
  return typeof value === "string" && /^skill:/i.test(value);
}

function decodeSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment);
    // An encoded separator would let one URI segment name a different path.
    return /[/\\]/.test(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

/**
 * Parse `skill://<name>` or `skill://<name>/<path>` into a validated skill name
 * and a portable relative path ("" for the skill root). Returns null for any
 * URI the library could not serve, including traversal, hidden folders,
 * trailing slashes, queries and fragments.
 */
export function parseSkillUri(
  uri: unknown,
): { name: string; path: string } | null {
  if (
    typeof uri !== "string" ||
    !uri.startsWith(SKILL_SCHEME) ||
    uri.length > MAX_SKILL_URI_LENGTH
  )
    return null;
  const segments = uri.slice(SKILL_SCHEME.length).split("/").map(decodeSegment);
  if (segments.some((segment) => segment === null)) return null;
  const [name, ...rest] = segments as string[];
  try {
    validateSkillName(name);
    if (rest.length === 0) return { name, path: "" };
    return { name, path: validateSkillPath(rest.join("/")) };
  } catch {
    return null;
  }
}

/** Resource URI of a skill file. Path segments are percent-encoded (spaces become %20). */
export function skillFileUri(name: string, path: string): string {
  return `${SKILL_SCHEME}${name}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** Directory resource URI, written without a trailing slash. */
export function skillDirectoryUri(name: string, path: string): string {
  return path ? skillFileUri(name, path) : `${SKILL_SCHEME}${name}`;
}

export function skillEntryUri(name: string): string {
  return skillFileUri(name, SKILL_ENTRY_PATH);
}

/** Shorten a client-supplied value before echoing it in an error message. */
export function describeUri(uri: unknown): string {
  const text = typeof uri === "string" ? uri : String(uri);
  return text.length > 200 ? `${text.slice(0, 200)}...` : text;
}

const MIME_TYPES: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  text: "text/plain",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  jsx: "text/javascript",
  ts: "text/x-typescript",
  tsx: "text/x-typescript",
  py: "text/x-python",
  rb: "text/x-ruby",
  go: "text/x-go",
  rs: "text/x-rust",
  java: "text/x-java",
  sh: "application/x-sh",
  bash: "application/x-sh",
  json: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
  toml: "application/toml",
  xml: "application/xml",
  sql: "application/sql",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  pdf: "application/pdf",
  zip: "application/zip",
  wasm: "application/wasm",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
};

/** MIME type for a skill file. Unknown extensions fall back by storage encoding. */
export function skillMimeType(path: string, encoding: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  const extension = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
  // Own keys only: an extension such as "__proto__" must not reach Object.prototype.
  const known = Object.hasOwn(MIME_TYPES, extension) ? MIME_TYPES[extension] : undefined;
  return known ?? (encoding === "utf8" ? "text/plain" : "application/octet-stream");
}

/**
 * Build the SEP-2640 Skill entry: verbatim frontmatter and a complete manifest
 * of SKILL.md and every supporting file. Throws when the stored skill cannot
 * produce a valid entry.
 */
export function buildSkillEntry(
  manifest: SkillManifest,
  frontmatter: SkillEntry["frontmatter"] = skillFrontmatter(manifest),
): SkillEntry {
  if (!manifest.files.some((file) => file.path === SKILL_ENTRY_PATH))
    throw new Error("The skill manifest omits SKILL.md.");
  const resources = manifest.files.map((file) => {
    if (
      typeof file.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(file.sha256) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0
    )
      throw new Error("The skill manifest has an invalid digest or size.");
    return {
      uri: skillFileUri(manifest.name, file.path),
      digest: `sha256:${file.sha256}`,
      size: file.size,
    };
  });
  return { uri: skillEntryUri(manifest.name), frontmatter, resources };
}

/** Verbatim frontmatter from the stored SKILL.md head. Throws when it is not servable. */
export function skillFrontmatter(manifest: SkillManifest): SkillEntry["frontmatter"] {
  if (typeof manifest.skillMdHead !== "string")
    throw new Error("The skill has no UTF-8 SKILL.md.");
  const frontmatter = parseSkillFrontmatter(manifest.skillMdHead, { strict: true });
  if (frontmatter.name !== manifest.name || typeof frontmatter.description !== "string")
    throw new Error("SKILL.md frontmatter does not match the stored skill.");
  return frontmatter as SkillEntry["frontmatter"];
}

/**
 * YAML characters a skills/list page may parse for revisions not yet cached.
 * About two frontmatters at the 16 KiB limit, or a hundred typical ones;
 * a page that reaches it ends early with a cursor, bounding synchronous
 * parsing per request whatever the cache holds.
 */
export const SKILLS_PAGE_PARSE_BUDGET_CHARS = 64 * 1024;

/**
 * Characters of frontmatter YAML a manifest would cost to parse. Strict
 * parsing reads the YAML twice (as YAML 1.2 and as YAML 1.1). A block over
 * the 16 KiB limit is refused before parsing, so it costs nothing.
 */
export function frontmatterParseCost(manifest: SkillManifest): number {
  const source = manifest.skillMdHead ? skillFrontmatterSource(manifest.skillMdHead) : null;
  return source && source.length <= MAX_SKILL_FRONTMATTER_BYTES ? 2 * source.length : 0;
}

/**
 * Parses each skill revision's frontmatter at most once. A revision's files
 * never change, so repeated listings skip synchronous YAML parsing; a
 * frontmatter that cannot be served is remembered as unservable. Entries are
 * kept as compact JSON (strict frontmatter round-trips through JSON exactly)
 * and evicted least recently used once they exceed `budgetChars`. JSON can be
 * three times the YAML, about 48 Ki characters for a frontmatter at the 16 KiB
 * limit, so the default holds about three such full libraries of 250 skills;
 * typical frontmatter is a few hundred characters.
 */
export function createSkillEntryCache(budgetChars = 40 * 1024 * 1024) {
  type Cached = { json: string | null; weight: number };
  const parsed = new Map<string, Cached>();
  let total = 0;
  const keyFor = (strapId: string, manifest: SkillManifest) =>
    `${strapId}\n${manifest.name}\n${manifest.revision}`;
  return {
    isCached(strapId: string, manifest: SkillManifest): boolean {
      return parsed.has(keyFor(strapId, manifest));
    },
    /** The Skill entry for one manifest, or null when the stored skill cannot produce one. */
    entryFor(strapId: string, manifest: SkillManifest): SkillEntry | null {
      const key = keyFor(strapId, manifest);
      let cached = parsed.get(key);
      if (cached) {
        parsed.delete(key);
      } else {
        let json: string | null;
        try {
          json = JSON.stringify(skillFrontmatter(manifest));
        } catch {
          json = null;
        }
        cached = { json, weight: key.length + (json?.length ?? 0) };
        total += cached.weight;
      }
      parsed.set(key, cached);
      while (total > budgetChars && parsed.size > 1) {
        const [oldest, value] = parsed.entries().next().value as [string, Cached];
        parsed.delete(oldest);
        total -= value.weight;
      }
      if (cached.json === null) return null;
      try {
        return buildSkillEntry(manifest, JSON.parse(cached.json) as SkillEntry["frontmatter"]);
      } catch {
        return null;
      }
    },
    get size() {
      return parsed.size;
    },
  };
}

/**
 * Direct children of a skill directory ("" is the skill root), sorted by name.
 * Returns "not-directory" when the path names a file and null when no such
 * directory exists.
 */
export function listSkillDirectory(
  name: string,
  directory: string,
  files: ReadonlyArray<Pick<SkillManifestFile, "path" | "encoding" | "size">>,
): SkillDirectoryChild[] | "not-directory" | null {
  if (directory && files.some((file) => file.path === directory)) return "not-directory";
  const prefix = directory ? `${directory}/` : "";
  const children = new Map<string, SkillDirectoryChild>();
  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue;
    const rest = file.path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash === -1) {
      children.set(rest, {
        uri: skillFileUri(name, file.path),
        name: rest,
        mimeType: skillMimeType(file.path, file.encoding),
        size: file.size,
      });
    } else {
      const child = rest.slice(0, slash);
      if (!children.has(child))
        children.set(child, {
          uri: skillDirectoryUri(name, `${prefix}${child}`),
          name: child,
          mimeType: DIRECTORY_MIME_TYPE,
        });
    }
  }
  if (directory && children.size === 0) return null;
  return [...children.values()].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
}

/** Opaque skills/list cursor naming the last skill of the previous page. */
export function encodeSkillsCursor(lastName: string): string {
  return btoa(`${CURSOR_PREFIX}${lastName}`);
}

/**
 * The skill name a cursor resumes after. Returns undefined when no cursor was
 * sent and null when the cursor is not one this server issued.
 */
export function decodeSkillsCursor(cursor: unknown): string | null | undefined {
  if (cursor === undefined || cursor === null) return undefined;
  if (typeof cursor !== "string" || cursor.length > 256) return null;
  try {
    const decoded = atob(cursor);
    if (!decoded.startsWith(CURSOR_PREFIX)) return null;
    return validateSkillName(decoded.slice(CURSOR_PREFIX.length));
  } catch {
    return null;
  }
}
