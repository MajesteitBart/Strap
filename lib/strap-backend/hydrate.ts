// Turns database rows into the in-memory section, proposal and activity model.

import { richTextContentEquivalent } from "@/lib/rich-text";
import {
  inferSectionTemplate,
  legacyPayloadToRichTextContent,
  normalizeAgentPermission,
  normalizeLegacyAccent,
  normalizeLegacyProposalDraft,
  normalizeLegacySectionId,
  permissionToWritable,
  type ActivityEntry,
  type ActivityStatus,
  type Proposal,
  type SectionTemplate,
  type StrapSection,
} from "@/lib/strap-data";
import type { SectionRow, ProposalRow, ActivityRow } from "./types";
import { toRelativeTime, toDayLabel } from "./helpers";
import "server-only";

export function serializeSectionPayload(section: StrapSection) {
  return {
    content: section.content,
    template: section.template,
    agentWritable: section.agentWritable,
    agentPermission: section.agentPermission,
    ...(section.loading === "on-demand" ? { loading: "on-demand" } : {}),
  };
}

export function hydrateSection(row: SectionRow): StrapSection {
  const id = normalizeLegacySectionId(row.section_id);
  const payloadTemplate =
    typeof row.payload.template === "string"
      ? (row.payload.template as SectionTemplate)
      : undefined;
  // Read the per-section permission from the dedicated column (the legacy
  // payload `agentWritable` flag is ignored - the old GitHub-pull bug that set
  // it false is moot now). Anything outside the enum heals to "propose", the
  // safe writable default, so no section silently becomes read-only / hidden.
  const agentPermission = normalizeAgentPermission(row.agent_permission);
  const content = legacyPayloadToRichTextContent(row.kind, row.payload);

  return {
    id,
    kind: "rich-text",
    template: inferSectionTemplate(row.kind, payloadTemplate),
    name: row.section_id === "conventions" ? "Operating Principles" : row.name,
    accent: normalizeLegacyAccent(row.accent),
    content,
    agentWritable: permissionToWritable(agentPermission),
    agentPermission,
    lastEditedBy: row.last_edited_by,
    lastEditedType: row.last_edited_type,
    lastEditedLabel: toRelativeTime(row.last_edited_at) ?? "just now",
    archived: row.archived_at != null,
    ...(row.payload.loading === "on-demand" ? { loading: "on-demand" as const } : {}),
  };
}

export function hydrateProposal(row: ProposalRow): Proposal {
  return {
    id: row.id,
    sectionId: normalizeLegacySectionId(row.section_id),
    sectionName:
      row.section_id === "conventions"
        ? "Operating Principles"
        : row.section_name,
    accent: normalizeLegacyAccent(row.accent),
    agentName: row.agent_name,
    createdAt: row.created_at,
    timeLabel: toRelativeTime(row.created_at) ?? "just now",
    changeType: row.change_type,
    reason: row.reason,
    impact: row.impact,
    confidence: row.confidence,
    draft: normalizeLegacyProposalDraft(row.draft),
    status: row.status,
    baseRevision: row.base_revision,
  };
}

// Pending activity rows used to be persisted with `before_text = null`,
// which made the sidebar diff render only the proposed text as "added"
// with nothing on the removed side. We now snapshot the section content at
// proposal-creation time, but for any historic rows still missing it we
// fall back to the section's CURRENT content here - for a pending entry
// that's still the right "before" reference because the proposal hasn't
// been applied yet.
export function hydrateActivityEntries(
  rows: ActivityRow[],
  sectionRows: SectionRow[],
): ActivityEntry[] {
  const sectionContentById = new Map<string, string>();
  for (const row of sectionRows) {
    const section = hydrateSection(row);
    sectionContentById.set(section.id, section.content);
  }

  return rows.map((row) => {
    const entry = hydrateActivity(row);
    if (entry.status === "pending" && !entry.beforeText) {
      const fallback = sectionContentById.get(entry.sectionId);
      if (fallback) {
        entry.beforeText = fallback;
      }
    }
    return entry;
  });
}

function hydrateActivity(row: ActivityRow): ActivityEntry {
  const status: ActivityStatus =
    row.status === "accepted" &&
    row.reason === "Applied directly because approval was off."
      ? "direct"
      : row.status;

  return {
    id: row.id,
    proposalId: row.proposal_id ?? undefined,
    createdAt: row.created_at,
    dayLabel: toDayLabel(row.created_at),
    sectionId: normalizeLegacySectionId(row.section_id),
    sectionName:
      row.section_id === "conventions"
        ? "Operating Principles"
        : row.section_name,
    accent: normalizeLegacyAccent(row.accent),
    actor: row.actor,
    actorType: row.actor_type,
    summary: row.summary,
    timeLabel: toRelativeTime(row.created_at) ?? "just now",
    status,
    changeType: row.change_type,
    reason: row.reason,
    impact: row.impact,
    confidence: row.confidence,
    beforeText: row.before_text ?? undefined,
    afterText: row.after_text ?? "",
  };
}

export function isNoopActivityEntry(entry: ActivityEntry) {
  if (entry.status === "pending") return false;

  const before = entry.beforeText ?? "";
  const after = entry.afterText ?? "";
  const hasBefore = before.trim().length > 0;
  const hasAfter = after.trim().length > 0;

  if (
    (entry.status === "direct" || entry.status === "accepted") &&
    !hasBefore &&
    !hasAfter
  ) {
    return true;
  }

  return (
    entry.status === "direct" &&
    hasBefore &&
    hasAfter &&
    before !== after &&
    richTextContentEquivalent(before, after)
  );
}
