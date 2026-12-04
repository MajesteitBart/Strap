// MCP tool definitions, legacy tool name aliases and the tool list each
// credential mode may see.

import type { StrapGrantMode } from "@/lib/oauth";
import type { StrapState } from "@/lib/strap-data";
import { MCP_ACCENT_KEYS } from "./constants";

const tools = [
  {
    name: "list_creeds",
    description:
      "List the Strap this connection can access. A connection is scoped to a single Strap (the user's personal Strap, or one company Strap) chosen when the agent was connected; every other tool acts on that Strap.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "read_creed",
    description: "Read the connected Strap, including the private operating contract for connected agents.",
    inputSchema: {
      type: "object",
      properties: {
        agentName: { type: "string" },
        creed: { type: "string", description: "Optional Strap id or name (see list_creeds). A connection is scoped to one Strap, so this is rarely needed." },
      },
    },
  },
  {
    name: "get_write_policy",
    description: "Return the current Strap write mode and allowed write behavior.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "list_sections",
    description: "List the current Strap sections with ids, names, kinds, and accents.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "propose_creed_update",
    // Top-level description stays short to fit MCP clients that truncate
    // around 1024 chars. Per-kind shapes live in the draft schema below
    // where there's more headroom, and the full prose lives in read_creed.
    description:
      "Submit a Strap proposal. Works in every approval mode and is the path for ALL mutations (update / create / delete / rename / recolor) when approval is on. See draft.kind in the schema for the supported draft shapes; call get_write_policy for the live capability list.",
    inputSchema: {
      type: "object",
      properties: {
        sectionId: { type: "string", description: "Section id, or 'new-section' for new-section drafts." },
        sectionName: { type: "string" },
        agentName: { type: "string" },
        changeType: {
          type: "string",
          enum: ["new-memory", "refines-existing", "conflicts-existing"],
          description: "Optional for delete-section / rename-section / recolor-section (server defaults to 'refines-existing').",
        },
        reason: {
          type: "string",
          description: "Optional for meta proposals; server fills in a sensible default.",
        },
        impact: {
          type: "string",
          enum: ["future-responses", "code-generation", "project-context"],
          description: "Optional for meta proposals.",
        },
        confidence: {
          type: "string",
          enum: ["tentative", "repeated", "durable"],
          description: "Optional for meta proposals.",
        },
        draft: {
          type: "object",
          description: [
            "One of the following shapes (set draft.kind accordingly):",
            "- rich-text: { kind: 'rich-text', contentMarkdown: '...' }  → update body of an existing section.",
            "- new-section: { kind: 'new-section', name, accent?, insertAfterSectionId?, contentMarkdown }  → create a section; set proposal sectionId='new-section'.",
            "- delete-section: { kind: 'delete-section' }  → remove an existing section; proposal sectionId selects which.",
            "- rename-section: { kind: 'rename-section', name: 'New name' }",
            "- recolor-section: { kind: 'recolor-section', accent: '<one of accent keys>' }. Valid accents: identity, stack, operating-principles, decisions, preferences, workflows, tools, boundaries, questions, skills, mini-skills, projects, output, rose, custom.",
          ].join("\n"),
        },
      },
      required: ["sectionId", "sectionName", "agentName", "draft"],
    },
  },
  {
    name: "direct_edit_creed",
    description:
      "Apply a Strap change immediately. Only works when the user has approval turned off; otherwise the server rejects with 403 and you should use propose_creed_update. See `operation` in the schema for supported operations.",
    inputSchema: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          enum: [
            "update_section",
            "create_section",
            "delete_section",
            "rename_section",
            "recolor_section",
            "append_to_section",
            "reorder_section",
          ],
          description: [
            "Payload shape per operation:",
            "- update_section: { sectionId, section: { kind: 'rich-text', contentMarkdown? } }.",
            "- create_section: { section: { name, kind: 'rich-text', accent?, insertAfterSectionId?, contentMarkdown? } }.",
            "- delete_section: { sectionId }.",
            "- rename_section: { sectionId, name: 'New name' }.",
            "- recolor_section: { sectionId, accent: '<accent key>' }. Valid accents: identity, stack, operating-principles, decisions, preferences, workflows, tools, boundaries, questions, skills, mini-skills, projects, output, rose, custom.",
            "- append_to_section: { sectionId, contentMarkdown? | contentHtml? }.",
            "- reorder_section: { sectionId, afterSectionId? | position: 'first' | 'last' }.",
          ].join("\n"),
        },
        sectionId: { type: "string" },
        agentName: { type: "string" },
        name: { type: "string", description: "New name (rename_section only)." },
        accent: { type: "string", description: "Accent key (recolor_section only)." },
        afterSectionId: { type: "string", description: "Anchor section id (reorder_section only)." },
        position: {
          type: "string",
          enum: ["first", "last"],
          description: "Move target to top or bottom (reorder_section only).",
        },
        contentMarkdown: { type: "string", description: "Markdown to append (append_to_section only)." },
        contentHtml: { type: "string", description: "HTML to append (append_to_section only)." },
        section: {
          type: "object",
          description: "Section payload for update_section / create_section.",
        },
      },
      required: ["agentName", "operation"],
    },
  },
  // ---------------------------------------------------------------------------
  // Bulletproof single-purpose tools (preferred). One tool per operation, flat
  // parameters, no nested discriminated unions, no "pick a mode" decision. The
  // server figures out whether to apply directly or submit a proposal based on
  // the user's approval setting. Every tool returns a clear `{ ok, mode, ... }`
  // payload so the agent knows exactly what happened. Errors include the list
  // of valid section IDs / accent keys so agents can self-correct without
  // re-reading docs.
  // ---------------------------------------------------------------------------
  {
    name: "creed_update_section",
    description:
      "Update a section's body. Flat params, applies directly when approval is off, otherwise submits a proposal. Example: { sectionId: 'beliefs', contentMarkdown: '## Beliefs\\n- ...' }.",
    inputSchema: {
      type: "object",
      properties: {
        sectionId: {
          type: "string",
          description: "ID of the section to update. Get IDs via creed_list_sections or list_sections.",
        },
        contentMarkdown: {
          type: "string",
          description: "Full new body for the section, in Strap markdown.",
        },
        reason: {
          type: "string",
          description: "Optional. One short sentence explaining why this update is worth storing.",
        },
      },
      required: ["sectionId", "contentMarkdown"],
    },
  },
  {
    name: "creed_create_section",
    description:
      "Create a new section. Applies directly when approval is off, otherwise submits a proposal. Example: { name: 'Working Style', contentMarkdown: '...', accent: 'preferences' }.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Display name of the new section." },
        contentMarkdown: {
          type: "string",
          description: "Initial body in Strap markdown.",
        },
        accent: {
          type: "string",
          enum: [...MCP_ACCENT_KEYS],
          description: "Optional accent colour. If omitted, the server picks one based on the section name and content.",
        },
        insertAfterSectionId: {
          type: "string",
          description: "Optional. If set, the new section is placed immediately after this existing section.",
        },
        reason: { type: "string", description: "Optional rationale." },
      },
      required: ["name", "contentMarkdown"],
    },
  },
  {
    name: "creed_delete_section",
    description:
      "Delete a section. Applies directly when approval is off, otherwise submits a delete-section proposal. Example: { sectionId: 'old-rituals' }.",
    inputSchema: {
      type: "object",
      properties: {
        sectionId: { type: "string", description: "ID of the section to delete." },
        reason: { type: "string", description: "Optional rationale for the delete." },
      },
      required: ["sectionId"],
    },
  },
  {
    name: "creed_rename_section",
    description:
      "Rename a section. Applies directly when approval is off, otherwise submits a rename-section proposal. Example: { sectionId: 'beliefs', name: 'Values' }.",
    inputSchema: {
      type: "object",
      properties: {
        sectionId: { type: "string" },
        name: { type: "string", description: "The new display name." },
        reason: { type: "string", description: "Optional rationale." },
      },
      required: ["sectionId", "name"],
    },
  },
  {
    name: "creed_recolor_section",
    description:
      "Change a section's accent colour. Applies directly when approval is off, otherwise submits a recolor-section proposal. Example: { sectionId: 'beliefs', accent: 'identity' }.",
    inputSchema: {
      type: "object",
      properties: {
        sectionId: { type: "string" },
        accent: {
          type: "string",
          enum: [...MCP_ACCENT_KEYS],
          description: "One of the canonical accent keys.",
        },
        reason: { type: "string", description: "Optional rationale." },
      },
      required: ["sectionId", "accent"],
    },
  },
  // -------------------------------------------------------------------------
  // Read + targeted helpers. Cheap, side-effect-free tools that let agents
  // operate with surgical precision instead of re-reading the whole profile.
  // -------------------------------------------------------------------------
  {
    name: "creed_get_section",
    description:
      "Fetch a single section by id (or by name, case-insensitive). Returns name, accent, agent-writable flag, contentMarkdown, contentHtml, and last-edited metadata. Use this before update / append instead of re-reading the full Strap.",
    inputSchema: {
      type: "object",
      properties: {
        sectionId: {
          type: "string",
          description: "Section id or display name. Case-insensitive fuzzy match.",
        },
      },
      required: ["sectionId"],
    },
  },
  {
    name: "creed_search",
    description:
      "Search section names and bodies for a query string. Returns the top matches with a short snippet around each hit. Cheaper than reading the full Strap when you need to find where a fact lives.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Substring to search for (case-insensitive). One or more whitespace-separated terms.",
        },
        limit: {
          type: "integer",
          description: "Maximum number of matches to return. Defaults to 5; max 25.",
          minimum: 1,
          maximum: 25,
        },
      },
      required: ["query"],
    },
  },
  {
    name: "creed_get_recent_activity",
    description:
      "Return the most recent activity entries (accepted, rejected, stale, direct) so you can see what other agents have been doing and avoid duplicate proposals.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "How many entries to return, newest first. Defaults to 20; max 100.",
          minimum: 1,
          maximum: 100,
        },
        sinceISO: {
          type: "string",
          description: "Optional ISO-8601 timestamp. Only entries newer than this are returned.",
        },
      },
    },
  },
  {
    name: "creed_get_quality_report",
    description:
      "Read a historical quality report, if one exists. In-app analysis is retired. Review the current profile directly and propose focused improvements.",
    inputSchema: {
      type: "object",
      properties: {
        sectionId: {
          type: "string",
          description: "Optional: filter to a single section's slice of the report.",
        },
      },
    },
  },
  // -------------------------------------------------------------------------
  // Two more single-purpose mutation tools. Same theme as creed_update_section
  // - flat params, server picks the mode, errors enumerate valid options.
  // -------------------------------------------------------------------------
  {
    name: "creed_append_to_section",
    description:
      "Append a new chunk to a section's body without rewriting it. The server preserves existing content and inserts a horizontal rule before the new chunk. Prefer this over creed_update_section when adding new context to an existing section, since it eliminates the read-then-rewrite pattern that can lose content. Applies directly when approval is off, otherwise submits a rich-text proposal containing the merged body.",
    inputSchema: {
      type: "object",
      properties: {
        sectionId: { type: "string" },
        contentMarkdown: {
          type: "string",
          description: "Markdown to append. Use rich components (callouts, lists, section references) for non-trivial additions.",
        },
        reason: { type: "string", description: "Optional rationale." },
      },
      required: ["sectionId", "contentMarkdown"],
    },
  },
  {
    name: "creed_reorder_section",
    description:
      "Move a section to a new position in the file. Provide EITHER afterSectionId (puts the section right after that one) OR position ('first' | 'last'). Applies directly when approval is off, otherwise submits a reorder-section proposal.",
    inputSchema: {
      type: "object",
      properties: {
        sectionId: { type: "string", description: "Section to move." },
        afterSectionId: {
          type: "string",
          description: "If set, the section is placed immediately after this existing section.",
        },
        position: {
          type: "string",
          enum: ["first", "last"],
          description: "Move to the top or bottom of the file. Mutually exclusive with afterSectionId.",
        },
        reason: { type: "string", description: "Optional rationale." },
      },
      required: ["sectionId"],
    },
  },
];

const CANONICAL_TOOL_NAMES = new Map<string, string>([
  ["list_creeds", "list_straps"],
  ["read_creed", "read_strap"],
  ["propose_creed_update", "propose_strap_update"],
  ["direct_edit_creed", "direct_edit_strap"],
]);

function canonicalToolName(name: string) {
  return CANONICAL_TOOL_NAMES.get(name) ?? name.replace(/^creed_/, "strap_");
}

export const LEGACY_TOOL_NAMES = new Map(
  [...CANONICAL_TOOL_NAMES, ...tools
    .filter((tool) => tool.name.startsWith("creed_"))
    .map((tool) => [tool.name, canonicalToolName(tool.name)] as const)]
    .map(([legacy, canonical]) => [canonical, legacy]),
);

// Discovery is Strap-first and unambiguous. Existing legacy tool names remain
// callable through the same dispatcher for deployed clients.
const canonicalTools = JSON.parse(
  JSON.stringify(tools)
    .replaceAll("creed_", "strap_")
    .replaceAll("Creed", "Strap")
    .replaceAll("creed", "strap"),
) as typeof tools;

const MUTATION_TOOL_NAMES = new Set([
  "propose_strap_update",
  "direct_edit_strap",
  "strap_update_section",
  "strap_append_to_section",
  "strap_create_section",
  "strap_delete_section",
  "strap_rename_section",
  "strap_recolor_section",
  "strap_reorder_section",
]);

// Conditional tool exposure keeps discovery aligned with the credential
// ceiling. Read-only credentials receive only read tools; write-capable
// credentials still hide the legacy direct tool when no section allows it.
export function listToolsFor(state: StrapState, credentialMode: StrapGrantMode) {
  if (credentialMode === "read-only") {
    return canonicalTools.filter((tool) => !MUTATION_TOOL_NAMES.has(tool.name));
  }
  // The legacy direct-edit alias is only useful when at least one section allows direct
  // edits; otherwise hide it so the agent doesn't reach for a tool it'd be
  // 403'd from.
  const anyDirect = state.sections.some((section) => section.agentPermission === "direct");
  const hidden = new Set<string>();
  if (!anyDirect) hidden.add("direct_edit_strap");
  return hidden.size > 0
    ? canonicalTools.filter((tool) => !hidden.has(tool.name))
    : canonicalTools;
}
