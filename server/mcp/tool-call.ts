// Dispatches one tools/call request to the skill, Vault, read or write handler
// for that tool.

import type { User } from "@/lib/auth/user";
import { getSiteUrl } from "@/lib/env";
import type { StrapGrantMode } from "@/lib/oauth";
import { callSkillTool } from "@/lib/skill-mcp";
import { SKILL_TOOLS } from "@/lib/skill-tools";
import { callVaultTool } from "@/lib/vault-mcp";
import { VAULT_TOOLS, type VaultCallerGrant } from "@/lib/vault-tools";
import type { StrapState } from "@/lib/strap-data";
import { buildAgentReadPayload, isAccentKey } from "@/lib/strap-data";
import { MCP_ACCENT_KEYS } from "./constants";
import {
  type JsonRpcRequest,
  type McpToolCallParams,
  jsonToolResult,
  resolveMcpAgentName,
  textToolResult,
  stringArg,
} from "./protocol";
import { LEGACY_TOOL_NAMES } from "./tools-schema";
import {
  buildWritePolicy,
  resolveSectionOrThrow,
  searchSections,
  loadLatestQualityReport,
} from "./handlers-read";
import {
  runCompanyWrite,
  callInternalStrapRoute,
  runSectionMutation,
  runCreate,
  runAppend,
  runReorder,
} from "./handlers-write";
import {
  companyOpFromDraft,
  normalizeLegacyProposalArgs,
  companyOpFromOperation,
  normalizeLegacyDirectEditArgs,
  directEditAsProposalBody,
} from "./legacy-args";

export async function handleToolCall(
  request: Request,
  rpcRequest: JsonRpcRequest,
  state: StrapState,
  user: User,
  fallbackAgentName: string | null,
  credentialMode: StrapGrantMode,
  vaultCaller: VaultCallerGrant | null,
) {
  const userId = user.id;
  const params = (rpcRequest.params ?? {}) as McpToolCallParams;
  const requestedName = params.name;
  const name = requestedName
    ? LEGACY_TOOL_NAMES.get(requestedName) ?? requestedName
    : requestedName;
  const args = params.arguments ?? {};
  const calledToolName = requestedName ?? "unknown_tool";

  if (SKILL_TOOLS.some((tool) => tool.name === name)) {
    return jsonToolResult(await callSkillTool(name!, args, {
      userId,
      strapId: state.creedId,
      mode: credentialMode,
      role: state.creeds?.find((entry) => entry.id === state.creedId)?.role,
    }));
  }

  if (VAULT_TOOLS.some((tool) => tool.name === name)) {
    const profile = state.creeds?.find((entry) => entry.id === state.creedId);
    return jsonToolResult(await callVaultTool(params.arguments, {
      userId,
      strapId: state.creedId,
      role: profile?.role,
      profileType: profile?.type,
      caller: vaultCaller,
    }));
  }

  if (name === "list_creeds") {
    return jsonToolResult(
      (state.creeds ?? []).map((c) => ({
        id: c.id,
        strapId: c.id,
        name: c.type === "personal" ? "Personal" : c.name,
        type: c.type,
        role: c.role,
        access: credentialMode,
      }))
    );
  }

  // Per-section tools don't force the agent to pass `agentName`, and tool-call
  // requests carry no clientInfo, so getClientName can be null. Fall back to the
  // resolved connection name (then a generic label) so every proposal/write body
  // has a non-null author - otherwise /api/creed/proposals 400s "Malformed
  // proposal" and direct writes lose attribution.
  const agentName =
    resolveMcpAgentName(rpcRequest, args, fallbackAgentName) ?? "Connected agent";

  if (name === "read_creed") {
    return textToolResult(
      buildAgentReadPayload({
        ...state,
        // Scoped MCP credentials are the only bearer the client should ever
        // retain. Legacy HTTP write tokens stay server-side for tool dispatch
        // so revoking or expiring the MCP credential ends write access.
        writeToken: "",
        directEditToken: "",
      }, {
        docsUrl: `${getSiteUrl()}/docs`,
        mcpToolsAvailable: true,
      })
    );
  }

  if (name === "get_write_policy") {
    return jsonToolResult(buildWritePolicy(state));
  }

  if (name === "list_sections") {
    return jsonToolResult(
      state.sections
        .filter((section) => section.agentPermission !== "hidden" && !section.archived)
        .map((section) => ({
          id: section.id,
          name: section.name,
          kind: section.kind,
          accent: section.accent,
          permission: section.agentPermission,
        }))
    );
  }

  if (name === "propose_creed_update") {
    // On a Company Strap there are no personal write tokens; map the draft to a
    // company op and let companyMcpWrite enforce + route it (the server picks
    // direct vs proposal from the section's effective permission).
    if (state.creedType === "company") {
      return runCompanyWrite(
        state,
        user,
        agentName,
        companyOpFromDraft(state, args),
        credentialMode,
      );
    }
    const normalized = normalizeLegacyProposalArgs(state, args);
    const proposalBody = {
      id: typeof args.id === "string" ? args.id : `mcp-proposal-${Date.now()}`,
      sectionId: normalized.sectionId,
      sectionName: normalized.sectionName,
      agentName,
      changeType: stringArg(args, "changeType"),
      reason: stringArg(args, "reason"),
      impact: stringArg(args, "impact"),
      confidence: stringArg(args, "confidence"),
      draft: normalized.draft,
      integration: "mcp",
    };

    await callInternalStrapRoute(request, "/api/strap/proposals", state.writeToken, proposalBody);
    return jsonToolResult({ ok: true });
  }

  if (name === "direct_edit_creed") {
    if (state.creedType === "company") {
      return runCompanyWrite(
        state,
        user,
        agentName,
        companyOpFromOperation(state, args),
        credentialMode,
      );
    }
    // Per-section now: the write route 403s any non-direct target. Give an
    // early, clearer error only when no section allows direct edits at all.
    if (!state.sections.some((section) => section.agentPermission === "direct")) {
      const proposalToolName =
        calledToolName === "direct_edit_strap"
          ? "propose_strap_update"
          : "propose_creed_update";
      throw new Error(`No sections allow direct edits. Use ${proposalToolName} instead.`);
    }

    const normalized = normalizeLegacyDirectEditArgs(state, args);
    const directFallback = directEditAsProposalBody(state, normalized, agentName);
    if (directFallback) {
      await callInternalStrapRoute(request, "/api/strap/proposals", state.writeToken, directFallback);
      return jsonToolResult({
        ok: true,
        mode: "proposed",
        operation: normalized.operation,
        sectionId: directFallback.sectionId,
        proposalId: directFallback.id,
        note: `Target section requires approval, so ${calledToolName} safely filed a proposal instead.`,
      });
    }

    await callInternalStrapRoute(request, "/api/strap/write", state.directEditToken, {
      ...normalized,
      agentName,
      integration: "mcp",
    });
    return jsonToolResult({ ok: true });
  }

  // -----------------------------------------------------------------------
  // The bulletproof single-purpose tools below all flow through the same
  // dispatcher: resolve target section, pick direct vs proposal, return a
  // structured result. Errors include lists of valid section IDs / accent
  // keys so the agent can correct without re-reading docs.
  // -----------------------------------------------------------------------
  if (name === "creed_update_section") {
    const sectionId = stringArg(args, "sectionId");
    const contentMarkdown = stringArg(args, "contentMarkdown");
    const reason = stringArg(args, "reason");
    const section = resolveSectionOrThrow(state, sectionId);
    return await runSectionMutation(
      request,
      state,
      "update",
      section,
      { contentMarkdown, reason },
      agentName,
      user,
      credentialMode,
    );
  }

  if (name === "creed_create_section") {
    const newName = stringArg(args, "name");
    const contentMarkdown = stringArg(args, "contentMarkdown");
    const accent = args.accent;
    const insertAfterSectionId = stringArg(args, "insertAfterSectionId");
    const reason = stringArg(args, "reason");

    if (!newName.trim()) {
      throw new Error(`${calledToolName} requires a non-empty \`name\`.`);
    }
    if (!contentMarkdown.trim()) {
      throw new Error(`${calledToolName} requires a non-empty \`contentMarkdown\` (start the section with at least one heading or paragraph).`);
    }
    if (accent !== undefined && !isAccentKey(accent)) {
      throw new Error(
        `${calledToolName}: invalid accent. Use one of: ${MCP_ACCENT_KEYS.join(", ")}.`
      );
    }
    if (insertAfterSectionId) {
      // Be helpful: fail fast if the agent referenced a section that
      // doesn't exist, instead of silently appending at the end.
      resolveSectionOrThrow(state, insertAfterSectionId);
    }

    return await runCreate(
      request,
      state,
      {
        name: newName.trim(),
        contentMarkdown,
        accent: isAccentKey(accent) ? accent : undefined,
        insertAfterSectionId: insertAfterSectionId || undefined,
        reason,
      },
      agentName,
      user,
      credentialMode,
    );
  }

  if (name === "creed_delete_section") {
    const sectionId = stringArg(args, "sectionId");
    const reason = stringArg(args, "reason");
    const section = resolveSectionOrThrow(state, sectionId);
    return await runSectionMutation(
      request,
      state,
      "delete",
      section,
      { reason },
      agentName,
      user,
      credentialMode,
    );
  }

  if (name === "creed_rename_section") {
    const sectionId = stringArg(args, "sectionId");
    const newName = stringArg(args, "name");
    const reason = stringArg(args, "reason");
    if (!newName.trim()) {
      throw new Error(`${calledToolName} requires a non-empty \`name\`.`);
    }
    const section = resolveSectionOrThrow(state, sectionId);
    return await runSectionMutation(
      request,
      state,
      "rename",
      section,
      { name: newName.trim(), reason },
      agentName,
      user,
      credentialMode,
    );
  }

  if (name === "creed_recolor_section") {
    const sectionId = stringArg(args, "sectionId");
    const accent = args.accent;
    const reason = stringArg(args, "reason");
    if (!isAccentKey(accent)) {
      throw new Error(
        `${calledToolName}: invalid accent. Use one of: ${MCP_ACCENT_KEYS.join(", ")}.`
      );
    }
    const section = resolveSectionOrThrow(state, sectionId);
    return await runSectionMutation(
      request,
      state,
      "recolor",
      section,
      { accent, reason },
      agentName,
      user,
      credentialMode,
    );
  }

  // -----------------------------------------------------------------------
  // Targeted read tools
  // -----------------------------------------------------------------------
  if (name === "creed_get_section") {
    const sectionId = stringArg(args, "sectionId");
    const section = resolveSectionOrThrow(state, sectionId);
    return jsonToolResult({
      id: section.id,
      name: section.name,
      kind: section.kind,
      accent: section.accent,
      agentWritable: section.agentWritable,
      permission: section.agentPermission,
      loading: section.loading ?? "always",
      contentHtml: section.content,
      lastEditedBy: section.lastEditedBy,
      lastEditedType: section.lastEditedType,
      lastEditedLabel: section.lastEditedLabel,
    });
  }

  if (name === "creed_search") {
    const query = stringArg(args, "query");
    const rawLimit =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(25, Math.trunc(args.limit)))
        : 5;
    if (!query.trim()) {
      throw new Error(`${calledToolName} requires a non-empty \`query\`.`);
    }
    return jsonToolResult(searchSections(state, query, rawLimit));
  }

  if (name === "creed_get_recent_activity") {
    const rawLimit =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(100, Math.trunc(args.limit)))
        : 20;
    const sinceISO = stringArg(args, "sinceISO");
    const since = sinceISO ? Date.parse(sinceISO) : NaN;
    const entries = state.activity
      .filter((entry) => {
        if (!Number.isFinite(since)) return true;
        const createdAt = entry.createdAt ? Date.parse(entry.createdAt) : NaN;
        return Number.isFinite(createdAt) && createdAt > since;
      })
      .slice(0, rawLimit)
      .map((entry) => ({
        id: entry.id,
        proposalId: entry.proposalId,
        createdAt: entry.createdAt,
        sectionId: entry.sectionId,
        sectionName: entry.sectionName,
        accent: entry.accent,
        actor: entry.actor,
        actorType: entry.actorType,
        status: entry.status,
        summary: entry.summary,
        changeType: entry.changeType,
        reason: entry.reason,
        impact: entry.impact,
        confidence: entry.confidence,
      }));
    return jsonToolResult(entries);
  }

  if (name === "creed_get_quality_report") {
    const optionalSectionId = stringArg(args, "sectionId");
    const report = await loadLatestQualityReport(state, userId);
    if (!report) {
      return jsonToolResult({
        available: false,
        reason: "No historical quality report is available. Read the profile and propose improvements directly.",
      });
    }
    if (optionalSectionId) {
      const sectionReport = report.sections.find(
        (entry) => entry.sectionId === optionalSectionId
      );
      if (!sectionReport) {
        // Try fuzzy resolve through the regular section resolver, then
        // re-match by id.
        const section = resolveSectionOrThrow(state, optionalSectionId);
        const matched = report.sections.find((entry) => entry.sectionId === section.id);
        return jsonToolResult({
          available: true,
          generatedAt: report.generatedAt,
          section: matched ?? null,
        });
      }
      return jsonToolResult({
        available: true,
        generatedAt: report.generatedAt,
        section: sectionReport,
      });
    }
    return jsonToolResult({ available: true, report });
  }

  // -----------------------------------------------------------------------
  // append / reorder - single-purpose mutations that need their own runners
  // because their state transitions don't fit the shared section mutation
  // helper.
  // -----------------------------------------------------------------------
  if (name === "creed_append_to_section") {
    const sectionId = stringArg(args, "sectionId");
    const contentMarkdown = stringArg(args, "contentMarkdown");
    const reason = stringArg(args, "reason");
    if (!contentMarkdown.trim()) {
      throw new Error(`${calledToolName} requires non-empty \`contentMarkdown\`.`);
    }
    const section = resolveSectionOrThrow(state, sectionId);
    return await runAppend(
      request,
      state,
      section,
      { contentMarkdown, reason },
      agentName,
      user,
      credentialMode,
    );
  }

  if (name === "creed_reorder_section") {
    const sectionId = stringArg(args, "sectionId");
    const afterSectionId = stringArg(args, "afterSectionId");
    const positionArg = args.position;
    const position =
      positionArg === "first" || positionArg === "last" ? positionArg : undefined;
    const reason = stringArg(args, "reason");

    if (!afterSectionId && !position) {
      throw new Error(
        `${calledToolName} requires either \`afterSectionId\` or \`position\` ('first' | 'last').`
      );
    }
    if (afterSectionId && position) {
      throw new Error(
        `${calledToolName}: provide exactly one of \`afterSectionId\` or \`position\`, not both.`
      );
    }
    const section = resolveSectionOrThrow(state, sectionId);
    let resolvedAnchorId: string | undefined;
    if (afterSectionId) {
      const anchor = resolveSectionOrThrow(state, afterSectionId);
      if (anchor.id === section.id) {
        throw new Error(
          `${calledToolName}: afterSectionId cannot be the section being moved.`
        );
      }
      resolvedAnchorId = anchor.id;
    }
    return await runReorder(
      request,
      state,
      section,
      { afterSectionId: resolvedAnchorId, position, reason },
      agentName,
      user,
      credentialMode,
    );
  }

  throw new Error(`Unknown Strap MCP tool: ${name || "missing"}.`);
}
