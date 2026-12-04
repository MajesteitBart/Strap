// Write runners for MCP tools. Each picks a direct edit or a proposal from the
// section's permission; Company Straps go through companyMcpWrite.

import type { User } from "@/lib/auth/user";
import { companyMcpWrite, type CompanyMcpOp } from "@/lib/company-sections";
import { getSiteUrl } from "@/lib/env";
import type { StrapGrantMode } from "@/lib/oauth";
import { markdownToRichHtml } from "@/lib/rich-text";
import type { AccentKey, StrapSection, StrapState } from "@/lib/strap-data";
import { jsonToolResult } from "./protocol";
import { credentialModeToPermission } from "./auth";

export async function callInternalStrapRoute(
  _request: Request,
  path: string,
  writeToken: string,
  body: Record<string, unknown>
) {
  const baseUrl = getSiteUrl();
  const response = await fetch(new URL(path, baseUrl), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${writeToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const payload = (await response.json()) as { error?: string };

  if (!response.ok) {
    throw new Error(payload.error || `Strap write failed with status ${response.status}.`);
  }

  return payload;
}

// Per-section gate for the flat creed_* mutation tools: read-only / hidden
// sections throw; the edit routes to direct-edit only when the section's
// permission is "direct", otherwise it becomes a proposal.
export function sectionUseDirectEdit(section: StrapSection): boolean {
  if (section.agentPermission === "read-only" || section.agentPermission === "hidden") {
    throw new Error(
      `Section ${section.id} is read-only - the user hasn't granted agent edits to it. Don't edit or propose against it.`
    );
  }
  return section.agentPermission === "direct";
}

// Company writes don't use the personal write tokens (company state carries
// none). They route through companyMcpWrite, which re-derives the member's
// effective agent permission per section, applies directly or files a proposal,
// and attributes the change to "[member]'s [agent]". This helper adapts its
// result into the same { ok, mode, ... } tool payload the personal runners
// return, so an agent sees identical behaviour on either kind of Strap.
export async function runCompanyWrite(
  state: StrapState,
  user: User,
  agentName: string,
  op: CompanyMcpOp,
  credentialMode: StrapGrantMode,
) {
  if (!state.creedId) {
    throw new Error("This company Strap can't be addressed right now.");
  }
  const result = await companyMcpWrite({
    creedId: state.creedId,
    user,
    agentName,
    op,
    permissionCeiling: credentialModeToPermission(credentialMode),
  });
  if (!result.ok) {
    throw new Error(result.error);
  }
  return jsonToolResult({
    ok: true,
    mode: result.filedProposal ? "proposed" : "direct",
    operation: op.kind === "create" ? "create_section" : `${op.kind}_section`,
    sectionId: "sectionId" in op ? op.sectionId : undefined,
    sectionName: op.kind === "create" ? op.name : undefined,
  });
}

type MutationKind = "update" | "delete" | "rename" | "recolor";

export async function runSectionMutation(
  request: Request,
  state: StrapState,
  kind: MutationKind,
  section: StrapSection,
  payload: {
    contentMarkdown?: string;
    name?: string;
    accent?: AccentKey;
    reason?: string;
  },
  agentName: string | null,
  user: User,
  credentialMode: StrapGrantMode,
) {
  if (state.creedType === "company") {
    const op: CompanyMcpOp =
      kind === "update"
        ? { kind: "update", sectionId: section.id, contentHtml: markdownToRichHtml(payload.contentMarkdown ?? "") }
        : kind === "delete"
          ? { kind: "delete", sectionId: section.id }
          : kind === "rename"
            ? { kind: "rename", sectionId: section.id, name: payload.name ?? "" }
            : { kind: "recolor", sectionId: section.id, accent: payload.accent ?? "custom" };
    return runCompanyWrite(state, user, agentName ?? "Connected agent", op, credentialMode);
  }

  const useDirectEdit = sectionUseDirectEdit(section);

  if (useDirectEdit) {
    const body =
      kind === "update"
        ? {
            operation: "update_section",
            sectionId: section.id,
            agentName,
            integration: "mcp",
            section: { kind: "rich-text", contentMarkdown: payload.contentMarkdown },
          }
        : kind === "delete"
          ? {
              operation: "delete_section",
              sectionId: section.id,
              agentName,
              integration: "mcp",
            }
          : kind === "rename"
            ? {
                operation: "rename_section",
                sectionId: section.id,
                name: payload.name,
                agentName,
                integration: "mcp",
              }
            : {
                operation: "recolor_section",
                sectionId: section.id,
                accent: payload.accent,
                agentName,
                integration: "mcp",
              };

    await callInternalStrapRoute(request, "/api/strap/write", state.directEditToken, body);
    return jsonToolResult({
      ok: true,
      mode: "direct",
      operation: directOperationName(kind),
      sectionId: section.id,
    });
  }

  // Approval is on - submit a proposal. Defaults handle the categorisation
  // fields server-side so the agent doesn't have to invent them.
  const draft =
    kind === "update"
      ? { kind: "rich-text", contentMarkdown: payload.contentMarkdown }
      : kind === "delete"
        ? { kind: "delete-section" }
        : kind === "rename"
          ? { kind: "rename-section", name: payload.name }
          : { kind: "recolor-section", accent: payload.accent };

  const proposalId = `mcp-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await callInternalStrapRoute(request, "/api/strap/proposals", state.writeToken, {
    id: proposalId,
    sectionId: section.id,
    sectionName: section.name,
    agentName,
    reason: payload.reason || defaultReasonFor(kind),
    draft,
    integration: "mcp",
  });
  return jsonToolResult({
    ok: true,
    mode: "proposed",
    operation: directOperationName(kind),
    sectionId: section.id,
    proposalId,
  });
}

export async function runCreate(
  request: Request,
  state: StrapState,
  payload: {
    name: string;
    contentMarkdown: string;
    accent?: AccentKey;
    insertAfterSectionId?: string;
    reason?: string;
  },
  agentName: string | null,
  user: User,
  credentialMode: StrapGrantMode,
) {
  if (state.creedType === "company") {
    return runCompanyWrite(
      state,
      user,
      agentName ?? "Connected agent",
      {
        kind: "create",
        name: payload.name,
        contentHtml: markdownToRichHtml(payload.contentMarkdown),
        accent: payload.accent,
        insertAfterSectionId: payload.insertAfterSectionId,
      },
      credentialMode,
    );
  }

  const useDirectEdit = !state.settings.requireApproval;

  if (useDirectEdit) {
    await callInternalStrapRoute(request, "/api/strap/write", state.directEditToken, {
      operation: "create_section",
      agentName,
      integration: "mcp",
      section: {
        kind: "rich-text",
        name: payload.name,
        accent: payload.accent,
        insertAfterSectionId: payload.insertAfterSectionId,
        contentMarkdown: payload.contentMarkdown,
      },
    });
    return jsonToolResult({
      ok: true,
      mode: "direct",
      operation: "create_section",
      sectionName: payload.name,
    });
  }

  const proposalId = `mcp-create-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await callInternalStrapRoute(request, "/api/strap/proposals", state.writeToken, {
    id: proposalId,
    sectionId: "new-section",
    sectionName: payload.name,
    agentName,
    reason: payload.reason || "Captured useful context that didn't fit an existing section.",
    draft: {
      kind: "new-section",
      name: payload.name,
      accent: payload.accent,
      insertAfterSectionId: payload.insertAfterSectionId,
      contentMarkdown: payload.contentMarkdown,
    },
    integration: "mcp",
  });
  return jsonToolResult({
    ok: true,
    mode: "proposed",
    operation: "create_section",
    sectionName: payload.name,
    proposalId,
  });
}

function directOperationName(kind: MutationKind) {
  return kind === "update"
    ? "update_section"
    : kind === "delete"
      ? "delete_section"
      : kind === "rename"
        ? "rename_section"
        : "recolor_section";
}

function defaultReasonFor(kind: MutationKind) {
  if (kind === "delete") return "Section is no longer useful.";
  if (kind === "rename") return "Clearer name.";
  if (kind === "recolor") return "Better-matching accent.";
  return "Captured durable context worth remembering.";
}

// ---------------------------------------------------------------------------
// Append / Reorder runners. Kept as separate functions from runSectionMutation
// because their state transitions (append merges content, reorder mutates an
// array) don't share the per-section update pattern.
// ---------------------------------------------------------------------------

export async function runAppend(
  request: Request,
  state: StrapState,
  section: StrapSection,
  payload: { contentMarkdown: string; reason?: string },
  agentName: string | null,
  user: User,
  credentialMode: StrapGrantMode,
) {
  if (state.creedType === "company") {
    return runCompanyWrite(
      state,
      user,
      agentName ?? "Connected agent",
      {
        kind: "append",
        sectionId: section.id,
        contentHtml: markdownToRichHtml(payload.contentMarkdown),
      },
      credentialMode,
    );
  }

  if (sectionUseDirectEdit(section)) {
    await callInternalStrapRoute(request, "/api/strap/write", state.directEditToken, {
      operation: "append_to_section",
      sectionId: section.id,
      agentName,
      integration: "mcp",
      contentMarkdown: payload.contentMarkdown,
    });
    return jsonToolResult({
      ok: true,
      mode: "direct",
      operation: "append_to_section",
      sectionId: section.id,
    });
  }

  // Approval-on path: submit a rich-text proposal with the merged body so
  // the user reviews the FULL resulting section (existing + appended). We
  // build the merged body here rather than relying on the user to mentally
  // combine the two snippets - they should accept/reject the actual end
  // state.
  const existing = (section.content ?? "").trim();
  const appendedHtml = markdownToRichHtml(payload.contentMarkdown);
  const separator = existing ? `<hr class="creed-hr" />` : "";
  const mergedHtml = `${existing}${separator}${appendedHtml}`;

  const proposalId = `mcp-append-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await callInternalStrapRoute(request, "/api/strap/proposals", state.writeToken, {
    id: proposalId,
    sectionId: section.id,
    sectionName: section.name,
    agentName,
    reason: payload.reason || "Captured new context that adds to the existing section.",
    draft: { kind: "rich-text", contentHtml: mergedHtml },
    integration: "mcp",
  });
  return jsonToolResult({
    ok: true,
    mode: "proposed",
    operation: "append_to_section",
    sectionId: section.id,
    proposalId,
  });
}

export async function runReorder(
  request: Request,
  state: StrapState,
  section: StrapSection,
  payload: {
    afterSectionId?: string;
    position?: "first" | "last";
    reason?: string;
  },
  agentName: string | null,
  user: User,
  credentialMode: StrapGrantMode,
) {
  if (state.creedType === "company") {
    return runCompanyWrite(
      state,
      user,
      agentName ?? "Connected agent",
      {
        kind: "reorder",
        sectionId: section.id,
        afterSectionId: payload.afterSectionId,
        position: payload.position,
      },
      credentialMode,
    );
  }

  if (sectionUseDirectEdit(section)) {
    await callInternalStrapRoute(request, "/api/strap/write", state.directEditToken, {
      operation: "reorder_section",
      sectionId: section.id,
      agentName,
      integration: "mcp",
      afterSectionId: payload.afterSectionId,
      position: payload.position,
    });
    return jsonToolResult({
      ok: true,
      mode: "direct",
      operation: "reorder_section",
      sectionId: section.id,
    });
  }

  const proposalId = `mcp-reorder-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await callInternalStrapRoute(request, "/api/strap/proposals", state.writeToken, {
    id: proposalId,
    sectionId: section.id,
    sectionName: section.name,
    agentName,
    reason: payload.reason || "Better-flowing section order.",
    draft: {
      kind: "reorder-section",
      afterSectionId: payload.afterSectionId,
      position: payload.position,
    },
    integration: "mcp",
  });
  return jsonToolResult({
    ok: true,
    mode: "proposed",
    operation: "reorder_section",
    sectionId: section.id,
    proposalId,
  });
}
