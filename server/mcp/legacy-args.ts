// Normalizes arguments of the legacy propose and direct-edit tools into
// proposal bodies, direct-edit payloads and Company Strap operations.

import type { CompanyMcpOp } from "@/lib/company-sections";
import { markdownToRichHtml } from "@/lib/rich-text";
import type { StrapSection, StrapState } from "@/lib/strap-data";
import { isAccentKey } from "@/lib/strap-data";
import { stringArg, objectArg } from "./protocol";
import { resolveSectionOrThrow } from "./handlers-read";
import { sectionUseDirectEdit } from "./handlers-write";

function resolveSectionFromLooseArgs(
  state: StrapState,
  args: Record<string, unknown>
): StrapSection {
  const candidate =
    stringArg(args, "sectionId") ||
    stringArg(args, "sectionName") ||
    stringArg(args, "name");
  return resolveSectionOrThrow(state, candidate);
}

export function normalizeLegacyProposalArgs(
  state: StrapState,
  args: Record<string, unknown>
): {
  sectionId: string;
  sectionName: string;
  draft: Record<string, unknown>;
} {
  const rawDraft = objectArg(args.draft);
  let draft: Record<string, unknown> = { ...rawDraft };
  const explicitKind = typeof draft.kind === "string" ? draft.kind : "";

  if (!explicitKind) {
    const contentMarkdown = stringArg(args, "contentMarkdown");
    const contentHtml = stringArg(args, "contentHtml");
    if (contentMarkdown || contentHtml) {
      draft = {
        kind: "rich-text",
        ...(contentMarkdown ? { contentMarkdown } : {}),
        ...(contentHtml ? { contentHtml } : {}),
      };
    }
  }

  const kind = typeof draft.kind === "string" ? draft.kind : "rich-text";
  if (kind === "new-section") {
    const name =
      typeof draft.name === "string" && draft.name.trim()
        ? draft.name.trim()
        : stringArg(args, "sectionName") || stringArg(args, "name") || "New Section";
    return {
      sectionId: "new-section",
      sectionName: name,
      draft: { ...draft, kind, name },
    };
  }

  const section = resolveSectionFromLooseArgs(state, args);
  return {
    sectionId: section.id,
    sectionName: stringArg(args, "sectionName") || section.name,
    draft: Object.keys(draft).length > 0 ? { kind, ...draft } : { kind: "rich-text" },
  };
}

export function normalizeLegacyDirectEditArgs(
  state: StrapState,
  args: Record<string, unknown>
): Record<string, unknown> {
  const operation = stringArg(args, "operation") || "update_section";
  const section = objectArg(args.section);
  const topLevelContent = {
    contentMarkdown: stringArg(args, "contentMarkdown"),
    contentHtml: stringArg(args, "contentHtml"),
  };

  if (operation === "create_section") {
    const name = stringArg(section, "name") || stringArg(args, "sectionName") || stringArg(args, "name");
    return {
      ...args,
      operation,
      section: {
        ...section,
        kind: "rich-text",
        name,
        contentMarkdown: stringArg(section, "contentMarkdown") || topLevelContent.contentMarkdown || undefined,
        contentHtml: stringArg(section, "contentHtml") || topLevelContent.contentHtml || undefined,
        accent: isAccentKey(section.accent) ? section.accent : undefined,
        insertAfterSectionId:
          typeof section.insertAfterSectionId === "string"
            ? section.insertAfterSectionId
            : stringArg(args, "insertAfterSectionId") || undefined,
      },
    };
  }

  const target = resolveSectionFromLooseArgs(state, args);
  if (operation === "update_section") {
    return {
      ...args,
      operation,
      sectionId: target.id,
      section:
        Object.keys(section).length > 0
          ? section
          : {
              kind: "rich-text",
              contentMarkdown: topLevelContent.contentMarkdown || undefined,
              contentHtml: topLevelContent.contentHtml || undefined,
            },
    };
  }

  if (operation === "append_to_section") {
    return {
      ...args,
      operation,
      sectionId: target.id,
      contentMarkdown:
        topLevelContent.contentMarkdown || stringArg(section, "contentMarkdown") || undefined,
      contentHtml: topLevelContent.contentHtml || stringArg(section, "contentHtml") || undefined,
    };
  }

  if (operation === "reorder_section") {
    const anchor = stringArg(args, "afterSectionId");
    return {
      ...args,
      operation,
      sectionId: target.id,
      afterSectionId: anchor ? resolveSectionOrThrow(state, anchor).id : undefined,
      position: args.position === "first" || args.position === "last" ? args.position : undefined,
    };
  }

  return {
    ...args,
    operation,
    sectionId: target.id,
  };
}

export function directEditAsProposalBody(
  state: StrapState,
  args: Record<string, unknown>,
  agentName: string
): Record<string, unknown> | null {
  const operation = stringArg(args, "operation");
  if (operation === "create_section") return null;

  const section = resolveSectionOrThrow(state, stringArg(args, "sectionId"));
  if (section.agentPermission === "direct") return null;
  sectionUseDirectEdit(section);

  const proposalId = `mcp-direct-fallback-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const sectionPayload = objectArg(args.section);
  let draft: Record<string, unknown>;
  let reason = "Target section requires approval, so this was filed as a proposal.";

  if (operation === "delete_section") {
    draft = { kind: "delete-section" };
    reason = "Section requires approval before deletion.";
  } else if (operation === "rename_section") {
    draft = { kind: "rename-section", name: stringArg(args, "name") };
    reason = "Section requires approval before renaming.";
  } else if (operation === "recolor_section") {
    draft = { kind: "recolor-section", accent: args.accent };
    reason = "Section requires approval before recolouring.";
  } else if (operation === "reorder_section") {
    draft = {
      kind: "reorder-section",
      afterSectionId: stringArg(args, "afterSectionId") || undefined,
      position: args.position === "first" || args.position === "last" ? args.position : undefined,
    };
    reason = "Section requires approval before moving.";
  } else if (operation === "append_to_section") {
    const contentMarkdown = stringArg(args, "contentMarkdown") || stringArg(sectionPayload, "contentMarkdown");
    const contentHtml = stringArg(args, "contentHtml") || stringArg(sectionPayload, "contentHtml");
    const appendedHtml = contentMarkdown ? markdownToRichHtml(contentMarkdown) : contentHtml;
    const existing = (section.content ?? "").trim();
    const separator = existing ? `<hr class="creed-hr" />` : "";
    draft = { kind: "rich-text", contentHtml: `${existing}${separator}${appendedHtml}` };
    reason = "Captured new context that adds to the existing section.";
  } else {
    const contentMarkdown = stringArg(sectionPayload, "contentMarkdown") || stringArg(args, "contentMarkdown");
    const contentHtml = stringArg(sectionPayload, "contentHtml") || stringArg(args, "contentHtml");
    draft = {
      kind: "rich-text",
      ...(contentMarkdown ? { contentMarkdown } : {}),
      ...(contentHtml ? { contentHtml } : {}),
    };
  }

  return {
    id: proposalId,
    sectionId: section.id,
    sectionName: section.name,
    agentName,
    reason,
    draft,
    integration: "mcp",
  };
}

// Pull section body out of a draft/section object, converting markdown if that's
// what the caller sent (the flat tools convert at the call site; the legacy
// tools accept either form).
function draftContentHtml(source: Record<string, unknown>): string {
  if (typeof source.contentHtml === "string") return source.contentHtml;
  if (typeof source.contentMarkdown === "string") return markdownToRichHtml(source.contentMarkdown);
  return "";
}

// Map the legacy propose_creed_update draft onto a company op. The company path
// then enforces the section's effective permission and picks direct vs proposal.
export function companyOpFromDraft(state: StrapState, args: Record<string, unknown>): CompanyMcpOp {
  const draft = (args.draft ?? {}) as Record<string, unknown>;
  const kind = typeof draft.kind === "string" ? draft.kind : "rich-text";
  if (kind === "new-section") {
    return {
      kind: "create",
      name: (typeof draft.name === "string" ? draft.name : stringArg(args, "sectionName")).trim(),
      contentHtml: draftContentHtml(draft),
      accent: isAccentKey(draft.accent) ? draft.accent : undefined,
      insertAfterSectionId:
        typeof draft.insertAfterSectionId === "string" ? draft.insertAfterSectionId : undefined,
    };
  }
  const section = resolveSectionOrThrow(state, stringArg(args, "sectionId"));
  if (kind === "delete-section") return { kind: "delete", sectionId: section.id };
  if (kind === "rename-section")
    return { kind: "rename", sectionId: section.id, name: typeof draft.name === "string" ? draft.name.trim() : "" };
  if (kind === "recolor-section")
    return { kind: "recolor", sectionId: section.id, accent: isAccentKey(draft.accent) ? draft.accent : "custom" };
  if (kind === "reorder-section")
    return {
      kind: "reorder",
      sectionId: section.id,
      afterSectionId: typeof draft.afterSectionId === "string" ? draft.afterSectionId : undefined,
      position: draft.position === "first" || draft.position === "last" ? draft.position : undefined,
    };
  return { kind: "update", sectionId: section.id, contentHtml: draftContentHtml(draft) };
}

// Map the legacy direct_edit_creed operation onto a company op.
export function companyOpFromOperation(state: StrapState, args: Record<string, unknown>): CompanyMcpOp {
  const operation = typeof args.operation === "string" ? args.operation : "update_section";
  const section = (args.section ?? {}) as Record<string, unknown>;
  if (operation === "create_section") {
    return {
      kind: "create",
      name: (typeof section.name === "string" ? section.name : "").trim(),
      contentHtml: draftContentHtml(section),
      accent: isAccentKey(section.accent) ? section.accent : undefined,
      insertAfterSectionId:
        typeof section.insertAfterSectionId === "string" ? section.insertAfterSectionId : undefined,
    };
  }
  const target = resolveSectionOrThrow(state, stringArg(args, "sectionId"));
  switch (operation) {
    case "delete_section":
      return { kind: "delete", sectionId: target.id };
    case "rename_section":
      return { kind: "rename", sectionId: target.id, name: stringArg(args, "name") };
    case "recolor_section":
      return { kind: "recolor", sectionId: target.id, accent: isAccentKey(args.accent) ? args.accent : "custom" };
    case "reorder_section":
      return {
        kind: "reorder",
        sectionId: target.id,
        afterSectionId: stringArg(args, "afterSectionId") || undefined,
        position: args.position === "first" || args.position === "last" ? args.position : undefined,
      };
    case "append_to_section":
      return { kind: "append", sectionId: target.id, contentHtml: draftContentHtml(args) };
    default:
      return { kind: "update", sectionId: target.id, contentHtml: draftContentHtml(section) };
  }
}
