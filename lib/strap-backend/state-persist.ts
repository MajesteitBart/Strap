// Saves the personal Strap's full state from the editor.

import * as tables from "@/db/schema/application";
import { authorizeValues } from "@/lib/authz/policies";
import type { DatabaseContext } from "@/lib/db/context";
import { conflictSet, query } from "@/lib/db/query";
import {
  normalizeLegacySectionId,
  type AccentKey,
  type StrapSection,
  type StrapState,
} from "@/lib/strap-data";
import { getPersonalStrapId } from "@/lib/strap-membership";
import { and, eq, inArray } from "drizzle-orm";
import { assertNoError } from "./helpers";
import { ensureTokenRow } from "./tokens";
import { serializeSectionPayload, isNoopActivityEntry } from "./hydrate";
import "server-only";

export async function persistCreedState(
  client: DatabaseContext,
  userId: string,
  state: StrapState,
) {
  const db = client;
  const creedId = await getPersonalStrapId(db, userId);
  if (!creedId) {
    throw new Error("Could not resolve the personal Strap.");
  }
  const [currentSectionsResult, existingProposalsResult] = await Promise.all([
    query(db, tables.creed_sections, "select", (database, scope) => database.select({ section_id: tables.creed_sections.section_id, kind: tables.creed_sections.kind, name: tables.creed_sections.name, accent: tables.creed_sections.accent, payload: tables.creed_sections.payload, revision: tables.creed_sections.revision, last_edited_at: tables.creed_sections.last_edited_at, archived_at: tables.creed_sections.archived_at }).from(tables.creed_sections).where(and(scope, eq(tables.creed_sections.creed_id, creedId)))),
    query(db, tables.creed_proposals, "select", (database, scope) => database.select({ id: tables.creed_proposals.id }).from(tables.creed_proposals).where(and(scope, eq(tables.creed_proposals.creed_id, creedId)))),
  ]);

  assertNoError(
    currentSectionsResult.error,
    "Could not load current section revisions.",
  );
  assertNoError(
    existingProposalsResult.error,
    "Could not load current proposals.",
  );

  const currentSectionRows =
    (currentSectionsResult.data as Array<{
      section_id: string;
      kind: StrapSection["kind"];
      name: string;
      accent: AccentKey;
      payload: Record<string, unknown>;
      revision: number;
      last_edited_at?: string;
      archived_at?: string | null;
    }> | null) ?? [];
  const currentSections = new Map<
    string,
    {
      kind: StrapSection["kind"];
      name: string;
      accent: AccentKey;
      payload: Record<string, unknown>;
      revision: number;
      lastEditedAt?: string;
      archivedAt?: string | null;
    }
  >(
    currentSectionRows.map((row) => [
      normalizeLegacySectionId(row.section_id),
      {
        kind: row.kind,
        name: row.name,
        accent: row.accent,
        payload: row.payload,
        revision: row.revision,
        lastEditedAt: row.last_edited_at,
        archivedAt: row.archived_at,
      },
    ]),
  );
  const existingProposalIds = new Set(
    ((existingProposalsResult.data as Array<{ id: string }> | null) ?? []).map(
      (row) => row.id,
    ),
  );

  const now = new Date().toISOString();
  const sectionRows = state.sections.map((section, index) => {
    const payload = serializeSectionPayload(section);
    const current = currentSections.get(section.id);
    const changed =
      JSON.stringify(current?.payload ?? null) !== JSON.stringify(payload) ||
      current?.kind !== section.kind ||
      current?.name !== section.name ||
      current?.accent !== section.accent;

    return {
      creed_id: creedId,
      user_id: userId,
      section_id: section.id,
      position: index,
      kind: section.kind,
      name: section.name,
      accent: section.accent,
      payload,
      agent_permission: section.agentPermission,
      last_edited_by: section.lastEditedBy,
      last_edited_type: section.lastEditedType,
      last_edited_at: changed ? now : (current?.lastEditedAt ?? now),
      revision: changed
        ? (current?.revision ?? 0) + 1
        : (current?.revision ?? 1),
      // Preserve the original archive time so "archived" ordering is stable;
      // null clears it on restore. Metadata only - does not bump revision.
      archived_at: section.archived ? (current?.archivedAt ?? now) : null,
      created_at: now,
      updated_at: now,
    };
  });

  // Stale proposals are resolved, not persisted: they used to be written back
  // with status "stale" forever (removable only covered accepted/rejected), so
  // every refresh reloaded them and they accumulated. The client now drops
  // them from its list on resolution; this filter is the belt-and-braces.
  const persistableProposals = state.proposals.filter(
    (proposal) => proposal.status !== "stale",
  );
  const proposalRows = persistableProposals.map((proposal) => ({
    id: proposal.id,
    creed_id: creedId,
    user_id: userId,
    section_id: proposal.sectionId,
    section_name: proposal.sectionName,
    accent: proposal.accent,
    agent_name: proposal.agentName,
    change_type: proposal.changeType,
    reason: proposal.reason,
    impact: proposal.impact,
    confidence: proposal.confidence,
    draft: proposal.draft,
    status: proposal.status,
    base_revision: proposal.baseRevision ?? null,
    created_at: proposal.createdAt ?? now,
    updated_at: now,
  }));

  const proposalIds = persistableProposals.map((proposal) => proposal.id);
  const knownProposalIds = new Set(proposalIds);
  const activityRows = state.activity
    .filter((entry) => !isNoopActivityEntry(entry))
    .map((entry) => ({
      id: entry.id,
      creed_id: creedId,
      user_id: userId,
      proposal_id:
        entry.proposalId && knownProposalIds.has(entry.proposalId)
          ? entry.proposalId
          : null,
      section_id: entry.sectionId,
      section_name: entry.sectionName,
      accent: entry.accent,
      actor: entry.actor,
      actor_type: entry.actorType,
      summary: entry.summary,
      status: entry.status,
      change_type: entry.changeType,
      reason: entry.reason,
      impact: entry.impact,
      confidence: entry.confidence,
      before_text: entry.beforeText ?? null,
      after_text: entry.afterText,
      created_at: entry.createdAt ?? now,
    }));

  const sectionIds = state.sections.map((section) => section.id);

  if (sectionRows.length > 0) {
    const { error } = await query(db, tables.creed_sections, "insert", async (database, scope) => {
    const values = sectionRows as typeof tables.creed_sections.$inferInsert[];
    await authorizeValues(db, tables.creed_sections, "insert", values);
    return database.insert(tables.creed_sections).values(values).onConflictDoUpdate({ target: [tables.creed_sections.creed_id, tables.creed_sections.section_id], set: conflictSet(tables.creed_sections, values), setWhere: scope });
  });
    assertNoError(error, "Could not persist Strap sections.");
  }

  if (proposalRows.length > 0) {
    const { error } = await query(db, tables.creed_proposals, "insert", async (database, scope) => {
    const values = proposalRows as typeof tables.creed_proposals.$inferInsert[];
    await authorizeValues(db, tables.creed_proposals, "insert", values);
    return database.insert(tables.creed_proposals).values(values).onConflictDoUpdate({ target: [tables.creed_proposals.id], set: conflictSet(tables.creed_proposals, values), setWhere: scope });
  });
    assertNoError(error, "Could not persist Strap proposals.");
  }

  if (activityRows.length > 0) {
    const { error } = await query(db, tables.creed_activity, "insert", async (database, scope) => {
    const values = activityRows as typeof tables.creed_activity.$inferInsert[];
    await authorizeValues(db, tables.creed_activity, "insert", values);
    return database.insert(tables.creed_activity).values(values).onConflictDoUpdate({ target: [tables.creed_activity.id], set: conflictSet(tables.creed_activity, values), setWhere: scope });
  });
    assertNoError(error, "Could not persist Strap activity.");
  }

  const versionControlRow = {
    user_id: userId,
    provider: "github" as const,
    repo_owner: state.settings.versionControl.repoOwner || null,
    repo_name: state.settings.versionControl.repoName || null,
    branch: state.settings.versionControl.branch || null,
    path: state.settings.versionControl.path,
    last_remote_sha: state.settings.versionControl.lastRemoteSha ?? null,
    last_remote_message:
      state.settings.versionControl.lastRemoteMessage ?? null,
    last_remote_committed_at:
      state.settings.versionControl.lastRemoteCommittedAt ?? null,
    last_synced_content_hash:
      state.settings.versionControl.lastSyncedContentHash ?? null,
    sync_status:
      state.settings.versionControl.repoOwner &&
      state.settings.versionControl.repoName &&
      state.settings.versionControl.branch
        ? state.settings.versionControl.syncStatus
        : "not-configured",
    updated_at: now,
    created_at: now,
  };

  const { error: versionControlError } = await query(db, tables.creed_version_control, "insert", async (database, scope) => {
    const values = versionControlRow as typeof tables.creed_version_control.$inferInsert;
    await authorizeValues(db, tables.creed_version_control, "insert", values);
    return database.insert(tables.creed_version_control).values(values).onConflictDoUpdate({ target: [tables.creed_version_control.user_id], set: conflictSet(tables.creed_version_control, values), setWhere: scope });
  });
  assertNoError(
    versionControlError,
    "Could not persist version control settings.",
  );

  if (sectionIds.length > 0) {
    const removableSectionIds = currentSectionRows
      .map((row) => row.section_id)
      .filter(
        (id) =>
          !sectionIds.includes(normalizeLegacySectionId(id)) ||
          (id === "conventions" && sectionIds.includes("operating-principles")),
      );

    // Only issue the delete when there's something to remove. The previous
    // guard swallowed any error whose message merely contained "in" (which
    // catches "timeout", "connection", "invalid input") to tolerate an empty
    // `.in()` list; skipping the call when the list is empty is the real fix
    // and lets every genuine delete error surface.
    if (removableSectionIds.length > 0) {
      const { error } = await query(db, tables.creed_sections, "delete", (database, scope) => database.delete(tables.creed_sections).where(and(scope, eq(tables.creed_sections.creed_id, creedId), inArray(tables.creed_sections.section_id, removableSectionIds))));
      assertNoError(error, "Could not remove deleted sections.");
    }
  }

  const resolvedProposalIds = new Set(
    state.activity
      .filter(
        (entry) =>
          (entry.status === "accepted" ||
            entry.status === "rejected" ||
            entry.status === "stale") &&
          Boolean(entry.proposalId),
      )
      .map((entry) => entry.proposalId as string),
  );
  const removableProposalIds = Array.from(existingProposalIds).filter(
    (id) => !knownProposalIds.has(id) && resolvedProposalIds.has(id),
  );

  if (removableProposalIds.length > 0) {
    const { error: removeError } = await query(db, tables.creed_proposals, "delete", (database, scope) => database.delete(tables.creed_proposals).where(and(scope, eq(tables.creed_proposals.creed_id, creedId), inArray(tables.creed_proposals.id, removableProposalIds))));
    assertNoError(removeError, "Could not remove resolved proposals.");
  }

  await ensureTokenRow(db, userId);
  const { error: tokenError } = await query(db, tables.creed_tokens, "update", async (database, scope) => {
    const values = {
      require_approval: state.settings.requireApproval,
      updated_at: now,
    } as Partial<typeof tables.creed_tokens.$inferInsert>;
    await authorizeValues(db, tables.creed_tokens, "update", values);
    return database.update(tables.creed_tokens).set(values).where(and(scope, eq(tables.creed_tokens.user_id, userId)));
  });
  assertNoError(tokenError, "Could not persist Strap settings.");
}
