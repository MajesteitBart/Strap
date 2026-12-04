// Read helpers for MCP tools: write policy, section resolution, search and the
// stored quality report.

import { serviceContext } from "@/lib/db/service";
import type { StrapQualityReport } from "@/lib/quality-report";
import { readLatestQualityReport, validateQualityReport } from "@/lib/quality-report";
import type { GovernedSectionId, StrapSection, StrapState } from "@/lib/strap-data";
import { MCP_ACCENT_KEYS } from "./constants";

// The canonical machine-readable view of what an agent can do. Mirrors the
// AgentWritePolicy shape in lib/strap-data.ts but exposed as its own MCP
// tool so agents can poll it without reading the full markdown contract.
const PROPOSAL_DRAFT_KINDS = [
  "rich-text",
  "new-section",
  "delete-section",
  "rename-section",
  "recolor-section",
  "reorder-section",
] as const;

const DIRECT_EDIT_OPERATIONS = [
  "update_section",
  "append_to_section",
  "create_section",
  "delete_section",
  "rename_section",
  "recolor_section",
  "reorder_section",
] as const;

export function buildWritePolicy(state: StrapState) {
  // Permissions are per-section now. Hidden sections are excluded entirely;
  // writable = propose | direct; direct-edit targets = direct only.
  const readableSections = state.sections.filter(
    (section) => section.agentPermission !== "hidden" && !section.archived
  );
  const writableSectionIds: GovernedSectionId[] = readableSections
    .filter((section) => section.agentWritable)
    .map((section) => section.id);
  const editableSections = readableSections
    .filter((section) => section.agentWritable)
    .map((section) => ({
      id: section.id,
      name: section.name,
      kind: section.kind,
    }));
  const sectionPermissions = readableSections.map((section) => ({
    id: section.id,
    name: section.name,
    permission: section.agentPermission,
  }));
  const directSectionIds = readableSections
    .filter((section) => section.agentPermission === "direct")
    .map((section) => section.id);
  const anyDirect = directSectionIds.length > 0;

  const proposalTargets = [...writableSectionIds, "new-section"];
  const directEditTargets = anyDirect ? [...directSectionIds, "new-section"] : [];
  const proposeSectionIds = readableSections
    .filter((section) => section.agentPermission === "propose")
    .map((section) => section.id);

  return {
    preferredMode: anyDirect ? "direct_edit" : "proposals_only",
    requireApproval: !anyDirect,
    modeIsMixed: new Set(readableSections.map((s) => s.agentPermission)).size > 1,
    sectionPermissions,
    // The recommended surface for every agent. These five tools have flat
    // parameters, no mode-picking, no nested discriminators. Use them.
    recommendedTools: [
      "strap_update_section",
      "strap_append_to_section",
      "strap_create_section",
      "strap_delete_section",
      "strap_rename_section",
      "strap_recolor_section",
      "strap_reorder_section",
      "strap_get_section",
      "strap_search",
      "strap_get_recent_activity",
      "strap_get_quality_report",
    ],
    // What kinds of proposal drafts the legacy `propose_creed_update` tool
    // accepts. Same list regardless of approval setting - proposals are
    // how agents do meta operations (delete/rename/recolor) when approval
    // is on. Prefer the recommended tools above.
    proposalDraftKinds: [...PROPOSAL_DRAFT_KINDS],
    // What operations the legacy `direct_edit_creed` tool accepts (only
    // meaningful for sections whose permission is "direct").
    directEditOperations: anyDirect ? [...DIRECT_EDIT_OPERATIONS] : [],
    proposalTargets,
    proposalTargetSections: [...proposalTargets],
    directEditTargets,
    directEditTargetSections: [...directEditTargets],
    proposeSections: proposeSectionIds,
    directSections: directSectionIds,
    // Both keys point to the same agent-writable section list so consumers
    // don't have to reconcile two near-identical terms. `writableSections`
    // is kept as an alias for older agents already trained on the name.
    editableSections,
    writableSections: editableSections,
    validAccentKeys: [...MCP_ACCENT_KEYS],
  };
}

// ---------------------------------------------------------------------------
// Helpers for the bulletproof tools
// ---------------------------------------------------------------------------

export function resolveSectionOrThrow(state: StrapState, sectionId: string): StrapSection {
  // Hidden sections are invisible to agents - they can't be read or targeted,
  // so resolution (used by read + every mutation tool) operates on the
  // non-hidden set only.
  const sections = state.sections.filter(
    (section) => section.agentPermission !== "hidden" && !section.archived
  );
  if (!sectionId) {
    const available = sections
      .map((s) => `${s.name} (${s.id})`)
      .join("; ");
    throw new Error(
      `Missing sectionId. Available sections: ${available || "none"}.`
    );
  }
  const exact = sections.find((section) => section.id === sectionId);
  if (exact) return exact;

  // Be forgiving: agents sometimes pass the section *name* (e.g. "Beliefs")
  // instead of the slug ID ("beliefs"). Resolve case-insensitively against
  // both the ID and the display name before failing.
  const lower = sectionId.toLowerCase();
  const fuzzy = sections.find(
    (section) =>
      section.id.toLowerCase() === lower ||
      section.name.toLowerCase() === lower
  );
  if (fuzzy) return fuzzy;

  const available = sections
    .map((s) => `${s.name} (${s.id})`)
    .join("; ");
  throw new Error(
    `No section matches "${sectionId}". Available sections: ${available || "none"}.`
  );
}

// ---------------------------------------------------------------------------
// Search + quality report helpers. Pure read paths.
// ---------------------------------------------------------------------------

function stripHtmlForSearch(html: string): string {
  // Strip tags, collapse whitespace. Keep accents/casing - we lowercase at
  // the match site, not here, so snippets preserve the original casing.
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

export function searchSections(state: StrapState, query: string, limit: number) {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.trim())
    .filter(Boolean);
  if (terms.length === 0) return [];

  const results: Array<{
    sectionId: string;
    sectionName: string;
    score: number;
    snippet: string;
    matchedTerms: string[];
  }> = [];

  for (const section of state.sections) {
    if (section.agentPermission === "hidden" || section.archived) continue;
    const plainBody = stripHtmlForSearch(section.content ?? "");
    const haystack = `${section.name} ${plainBody}`.toLowerCase();
    const matched = terms.filter((term) => haystack.includes(term));
    if (matched.length === 0) continue;

    // Score: terms matched + bonus if any term hits the name.
    const nameLower = section.name.toLowerCase();
    const nameHits = terms.filter((term) => nameLower.includes(term)).length;
    const score = matched.length * 10 + nameHits * 5;

    // Build a snippet centered on the first matching term within the body.
    const bodyLower = plainBody.toLowerCase();
    const firstHitTerm = matched.find((term) => bodyLower.includes(term));
    let snippet = "";
    if (firstHitTerm) {
      const hitIndex = bodyLower.indexOf(firstHitTerm);
      const start = Math.max(0, hitIndex - 60);
      const end = Math.min(plainBody.length, hitIndex + firstHitTerm.length + 60);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < plainBody.length ? "…" : "";
      snippet = `${prefix}${plainBody.slice(start, end)}${suffix}`;
    } else {
      // All matches were against the name. Fall back to the start of the body.
      snippet = plainBody.slice(0, 120) + (plainBody.length > 120 ? "…" : "");
    }

    results.push({
      sectionId: section.id,
      sectionName: section.name,
      score,
      snippet,
      matchedTerms: matched,
    });
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

export async function loadLatestQualityReport(
  state: StrapState,
  userId: string
): Promise<StrapQualityReport | null> {
  // userId is threaded down from the request entry where we already
  // resolved it once via findOAuthAccessToken - avoids a second indexed
  // lookup + token hashing pass on every quality-report read.
  const admin = serviceContext("server/mcp/route.ts");
  // Company Straps share one report keyed by creed_id; Personal reports stay
  // keyed by the owner's user_id.
  const row = await readLatestQualityReport(
    admin as never,
    userId,
    state.creedType === "company" ? state.creedId : undefined
  );
  if (!row?.report) return null;
  try {
    return validateQualityReport(
      row.report,
      state.sections,
      typeof row.content_hash === "string" ? row.content_hash : "",
      // Company Straps share one report: return the stored shared overall score +
      // full narrative (the same the owner sees), not a recompute over the
      // connecting member's visible subset. No effect for personal.
      state.creedType === "company",
    );
  } catch {
    // Stored report doesn't validate against the current sections (probably
    // schema drift or a section was deleted). Return null - agents should
    // re-run analysis rather than act on a stale report.
    return null;
  }
}
