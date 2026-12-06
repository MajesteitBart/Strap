// MCP Skills extension (io.modelcontextprotocol/skills, SEP-2640): skills/list,
// skills/get, skill:// reads and resources/directory/read. Every read is scoped
// to the connected Strap (state.creedId) and the user, and the database checks
// membership again. Archived skills are never served. A connection without a
// skill library does not declare the extension, so its methods are unknown.

import { log } from "@/lib/observability";
import {
  createSkillEntryCache,
  decodeSkillsCursor,
  describeUri,
  encodeSkillsCursor,
  frontmatterParseCost,
  SKILLS_PAGE_PARSE_BUDGET_CHARS,
  listSkillDirectory,
  parseSkillUri,
  SKILL_CACHE_TTL_MS,
  SKILL_ENTRY_PATH,
  skillMimeType,
  SKILLS_PAGE_SIZE,
  type SkillEntry,
  type SkillManifest,
} from "@/lib/skill-extension";
import { listSkillManifests, readSkillFile, SkillError } from "@/lib/skills";
import { MAX_SKILLS_PER_PROFILE } from "@/packages/strap/src/skills/bundle";
import type { StrapState } from "@/lib/strap-data";
import { type JsonRpcRequest, errorFor, responseFor } from "./protocol";

const SKILL_CACHE = { ttlMs: SKILL_CACHE_TTL_MS, cacheScope: "private" } as const;
// Frontmatter parsed once per skill revision for this server process.
const entries = createSkillEntryCache();
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

type Access = { state: Pick<StrapState, "creedId">; userId: string };

function params(rpcRequest: JsonRpcRequest): Record<string, unknown> {
  return rpcRequest.params ?? {};
}

function noLibrary(rpcRequest: JsonRpcRequest) {
  return errorFor(
    rpcRequest.id,
    -32601,
    `Unsupported MCP method: ${rpcRequest.method}. This connection has no skill library.`,
  );
}

// Access lost mid-request, an unknown skill or file and an archived skill all
// mean the URI is not served to this caller. Anything else is internal.
function isNotServed(error: unknown) {
  return error instanceof SkillError && [400, 403, 404, 410].includes(error.status);
}

function internalError(rpcRequest: JsonRpcRequest, error: unknown, userId: string) {
  log.error(
    "mcp.skills_extension_failed",
    { userId, method: rpcRequest.method, status: error instanceof SkillError ? error.status : undefined },
    error instanceof SkillError ? undefined : error,
  );
  return errorFor(rpcRequest.id, INTERNAL_ERROR, "The skill library is unavailable. Try again.");
}

export async function listSkillsRpc(rpcRequest: JsonRpcRequest, { state, userId }: Access) {
  if (!state.creedId) return noLibrary(rpcRequest);
  const after = decodeSkillsCursor(params(rpcRequest).cursor);
  if (after === null) return errorFor(rpcRequest.id, INVALID_PARAMS, "Invalid skills/list cursor.");
  try {
    const skills: SkillEntry[] = [];
    let skipped = 0;
    let parsed = 0;
    let processed = 0;
    let last = after;
    let more = false;
    // Usually one round. A round whose skills are all unservable (stored
    // under older rules) reads the next one rather than return an empty page
    // with a cursor; the library cap bounds the rounds.
    rounds: for (let round = 0; round * SKILLS_PAGE_SIZE < MAX_SKILLS_PER_PROFILE; round++) {
      const page = await listSkillManifests(userId, state.creedId, {
        after: last,
        limit: SKILLS_PAGE_SIZE,
      });
      more = page.hasMore;
      for (const manifest of page.skills) {
        if (!entries.isCached(state.creedId, manifest)) {
          // End the page rather than parse past the budget: normally once it
          // holds an entry, and at a hard ceiling even without one. The
          // cursor resumes after the last skill covered, and what was parsed
          // stays cached, so every call makes progress.
          const cost = frontmatterParseCost(manifest);
          if (
            (skills.length > 0 && parsed + cost > SKILLS_PAGE_PARSE_BUDGET_CHARS) ||
            (processed > 0 && parsed + cost > SKILLS_PAGE_PARSE_BUDGET_CHARS * 4)
          ) {
            more = true;
            break rounds;
          }
          parsed += cost;
        }
        processed++;
        last = manifest.name;
        const entry = entries.entryFor(state.creedId, manifest);
        // A listing may be partial; one unservable stored skill must not hide the rest.
        if (entry) skills.push(entry);
        else skipped++;
      }
      if (skills.length > 0 || !page.hasMore) break;
    }
    if (skipped) log.warn("mcp.skills_list_skipped_invalid", { userId, skipped });
    return responseFor(rpcRequest.id, {
      resultType: "complete",
      skills,
      ...(more && last ? { nextCursor: encodeSkillsCursor(last) } : {}),
      ...SKILL_CACHE,
    });
  } catch (error) {
    if (error instanceof SkillError && error.status === 403)
      return errorFor(rpcRequest.id, -32000, "This connection no longer has access to a skill library.");
    return internalError(rpcRequest, error, userId);
  }
}

export async function getSkillRpc(rpcRequest: JsonRpcRequest, { state, userId }: Access) {
  const uri = params(rpcRequest).uri;
  const parsed = parseSkillUri(uri);
  const notServed = () =>
    errorFor(
      rpcRequest.id,
      INVALID_PARAMS,
      typeof uri === "string"
        ? `No skill is served at ${describeUri(uri)}`
        : "params.uri must be the URI of a skill's SKILL.md.",
    );
  // A connection whose grant resolved away serves no skill, so every URI is
  // unknown, the same answer as access lost during the database read.
  if (!state.creedId || !parsed || parsed.path !== SKILL_ENTRY_PATH) return notServed();
  try {
    const { skills } = await listSkillManifests(userId, state.creedId, {
      name: parsed.name,
      limit: 1,
    });
    if (!skills[0]) return notServed();
    const skill = entries.entryFor(state.creedId, skills[0]);
    // A skill stored under older rules that strict serving refuses is skipped
    // by skills/list, so it is not served here either.
    if (!skill) {
      log.warn("mcp.skills_get_skipped_invalid", { userId });
      return notServed();
    }
    return responseFor(rpcRequest.id, { resultType: "complete", skill, ...SKILL_CACHE });
  } catch (error) {
    return isNotServed(error) ? notServed() : internalError(rpcRequest, error, userId);
  }
}

/**
 * Whether the active skill behind a manifest lookup is served by the
 * extension at all. A skill stored under older rules that strict serving
 * refuses is skipped by skills/list, so none of its URIs are served.
 */
function isServed(strapId: string, manifest: SkillManifest | undefined): manifest is SkillManifest {
  return manifest !== undefined && entries.entryFor(strapId, manifest) !== null;
}

/** resources/read for a skill:// URI. The text or base64 blob is exactly the bytes skills/list digests. */
export async function readSkillResource(rpcRequest: JsonRpcRequest, { state, userId }: Access) {
  const uri = params(rpcRequest).uri;
  const parsed = parseSkillUri(uri);
  const unknown = () =>
    errorFor(rpcRequest.id, INVALID_PARAMS, `Unknown resource: ${describeUri(uri)}.`);
  if (!state.creedId || !parsed || !parsed.path) return unknown();
  try {
    // The servability check runs beside the file read, so it adds no latency.
    const [manifests, file] = await Promise.all([
      listSkillManifests(userId, state.creedId, { name: parsed.name, limit: 1 }),
      readSkillFile(userId, state.creedId, parsed.name, parsed.path),
    ]);
    if (!isServed(state.creedId, manifests.skills[0])) return unknown();
    if (file.encoding !== "utf8" && file.encoding !== "base64")
      throw new Error("Unsupported stored skill file encoding.");
    const mimeType = skillMimeType(file.path, file.encoding);
    return responseFor(rpcRequest.id, {
      resultType: "complete",
      contents: [
        file.encoding === "utf8"
          ? { uri, mimeType, text: file.content }
          : { uri, mimeType, blob: file.content },
      ],
      ...SKILL_CACHE,
    });
  } catch (error) {
    return isNotServed(error) ? unknown() : internalError(rpcRequest, error, userId);
  }
}

export async function readSkillDirectoryRpc(rpcRequest: JsonRpcRequest, { state, userId }: Access) {
  if (!state.creedId) return noLibrary(rpcRequest);
  const { uri, cursor } = params(rpcRequest);
  // Directory listings are never paged, so no cursor is ever issued.
  if (cursor !== undefined && cursor !== null)
    return errorFor(rpcRequest.id, INVALID_PARAMS, "Invalid resources/directory/read cursor.");
  const parsed = parseSkillUri(uri);
  const notFound = () =>
    errorFor(rpcRequest.id, INVALID_PARAMS, `No directory resource at ${describeUri(uri)}.`);
  if (!parsed) return notFound();
  try {
    const { skills } = await listSkillManifests(userId, state.creedId, {
      name: parsed.name,
      limit: 1,
    });
    const manifest = skills[0];
    if (!isServed(state.creedId, manifest)) return notFound();
    const resources = listSkillDirectory(parsed.name, parsed.path, manifest.files);
    if (resources === "not-directory")
      return errorFor(rpcRequest.id, INVALID_PARAMS, `${describeUri(uri)} is not a directory resource.`);
    if (!resources) return notFound();
    return responseFor(rpcRequest.id, { resultType: "complete", resources, ...SKILL_CACHE });
  } catch (error) {
    return isNotServed(error) ? notFound() : internalError(rpcRequest, error, userId);
  }
}
