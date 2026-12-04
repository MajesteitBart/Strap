// Agent connection definitions, client ids and icons, and the endpoint URLs
// handed to agents.

import { getAgentIconKind } from "@/lib/agent-icon";
import { getSiteUrl } from "@/lib/env";
import type { AgentIconKind, ConnectionItem, McpClient, StrapState } from "@/lib/strap-data";
import type { McpClientRow } from "./types";
import { toRelativeTime } from "./helpers";
import "server-only";

const KNOWN_CONNECTIONS = [
  "claude",
  "claudecode",
  "codex",
  "chatgpt",
  "cursor",
  "devin",
  "replit",
  "whirl",
  "grok",
  "v0",
  "opencode",
  "openclaw",
  "hermes",
  "factory",
  "manus",
  "custom",
  "mcp",
] as const;

export function buildMcpUrl() {
  return `${getSiteUrl()}/mcp`;
}

export function normalizeIntegrationId(value?: string | null) {
  if (!value) {
    return "custom";
  }

  const normalized = value.toLowerCase();
  return KNOWN_CONNECTIONS.includes(
    normalized as (typeof KNOWN_CONNECTIONS)[number],
  )
    ? (normalized as (typeof KNOWN_CONNECTIONS)[number])
    : "custom";
}

// A connecting client's id and its brand icon are the same vocabulary, so both
// resolve through the single alias table in lib/agent-icon. Keeping one source
// of truth means a new agent can't get an icon without also being a known
// connection id (which is what drives its connected/not-connected status).
export function inferIntegrationId(agentName?: string | null): AgentIconKind {
  return getAgentIconKind(agentName);
}

export function inferAgentIconKind(agentName?: string | null): AgentIconKind {
  return getAgentIconKind(agentName);
}

export function normalizeMcpClientId(clientName?: string | null) {
  const icon = inferAgentIconKind(clientName);
  if (icon !== "custom") {
    return icon;
  }

  const normalized = (clientName ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    // Drop generic client-wrapper suffixes so the same custom agent resolves to
    // one id whether it identifies as "foo", "foo-mcp", or "foo-mcp-client".
    .replace(
      /-(mcp-client|mcp|client|cli|vscode|extension|desktop|app|bot)$/u,
      "",
    )
    .replace(/-$/u, "")
    .slice(0, 48);

  return normalized || "custom";
}

export function hydrateMcpClient(row: McpClientRow): McpClient {
  return {
    id: row.client_id,
    name: row.client_name,
    icon: inferAgentIconKind(row.client_name),
    lastUsed: toRelativeTime(row.last_seen_at) ?? undefined,
  };
}

export function buildReadUrl() {
  // Credentials belong in the Authorization header. Keeping the endpoint and
  // bearer separate prevents secrets leaking through history, referrers, and
  // request logs. /api/creed remains a compatibility alias.
  return `${getSiteUrl()}/api/strap`;
}

export function buildProposalUrl() {
  return `${getSiteUrl()}/api/strap/proposals`;
}

export function buildDirectEditUrl() {
  return `${getSiteUrl()}/api/strap/write`;
}

export function buildConnectionDefinitions() {
  // Per-agent buttons and command snippets are NOT built here: the client
  // provider snapshots this payload once per page load, so presentation baked
  // into it goes stale in open tabs under HMR. The cards derive their actions
  // from lib/connection-actions.ts instead; these definitions carry identity,
  // status, and fallback copy only.
  const remoteHint =
    "Add a custom MCP server pointing at the URL above, then authorize Strap in the browser window your client opens.";

  return {
    definitions: [
      {
        id: "chatgpt",
        name: "ChatGPT",
        icon: "chatgpt",
        description:
          "Add Strap as a connector so ChatGPT starts from your context.",
        connectHint:
          "In ChatGPT, open Settings > Apps & Connectors, turn on Developer mode, then Create a connector with the URL.",
      },
      {
        id: "claude",
        name: "Claude",
        icon: "claude",
        description: "Connect Strap as a custom connector in Claude.",
        connectHint:
          "In Claude, open Settings > Connectors > Add custom connector, paste the URL above, then Connect to authorize in the browser.",
      },
      {
        id: "codex",
        name: "Codex",
        icon: "codex",
        description:
          "Add Strap as a remote MCP server for agentic coding runs.",
        connectHint:
          "Run the command below, then codex mcp login strap to authorize in the browser. Existing local aliases named creed remain valid.",
      },
      {
        id: "claudecode",
        name: "Claude Code",
        icon: "claudecode",
        description:
          "Connect Strap so every Claude Code session starts with your context.",
        connectHint:
          "Run the command below (user scope, so every project gets it), then /mcp to authorize in the browser.",
      },
      {
        id: "openclaw",
        name: "OpenClaw",
        icon: "openclaw",
        description: "Add Strap to OpenClaw as a remote MCP server.",
        connectHint: remoteHint,
      },
      {
        id: "hermes",
        name: "Hermes",
        icon: "hermes",
        description: "Add Strap to Hermes as a remote MCP server.",
        connectHint: remoteHint,
      },
      {
        id: "manus",
        name: "Manus",
        icon: "manus",
        description: "Add Strap to Manus as a remote MCP server.",
        connectHint:
          "In Manus, open Settings > Connectors > Add custom MCP, enter the URL above with transport HTTP, then authorize.",
      },
      {
        id: "grok",
        name: "Grok",
        icon: "grok",
        description: "Add Strap to Grok as a custom connector.",
        connectHint:
          "In Grok, go to grok.com/connectors, create a New Connector > Custom, paste the URL above, and authorize.",
      },
      {
        id: "opencode",
        name: "OpenCode",
        icon: "opencode",
        description: "Add Strap to OpenCode as a remote MCP server.",
        connectHint:
          "Add the JSON below to opencode.json with the alias strap, then run opencode mcp auth strap to authorize in the browser. Existing local aliases named creed remain valid.",
      },
      {
        id: "cursor",
        name: "Cursor",
        icon: "cursor",
        description: "One-click install Strap into Cursor, then authorize.",
        connectHint:
          "Use the one-click button to add Strap to Cursor as a remote MCP server, then authorize Strap in the browser window Cursor opens.",
      },
      {
        id: "devin",
        name: "Devin",
        icon: "devin",
        description: "Add Strap to Devin from the MCP Marketplace.",
        connectHint:
          "In Devin, open Settings > Connections > MCP servers, add a custom MCP with the URL above then transport HTTP and OAuth.",
      },
      {
        id: "replit",
        name: "Replit",
        icon: "replit",
        description: "Add Strap to Replit as a remote MCP server.",
        connectHint:
          "In Replit, open the Agent's Integrations pane, add a custom MCP server with the URL above, and authorize Strap with OAuth.",
      },
      {
        id: "whirl",
        name: "Whirl",
        icon: "whirl",
        description: "Add Strap to Whirl as a custom MCP connection.",
        connectHint:
          "In Whirl, open Settings and add a custom MCP server with the URL above, then authorize Strap with OAuth.",
      },
      {
        id: "factory",
        name: "Factory",
        icon: "factory",
        description: "Add Strap to Factory's droid as a remote MCP server.",
        connectHint:
          "Run the command below, then /mcp inside droid to authorize in the browser.",
      },
      {
        id: "v0",
        name: "v0",
        icon: "v0",
        description: "Add Strap to v0 as a custom MCP connection.",
        connectHint:
          "In v0, open MCP Connections (or Add MCP in the prompt bar), add a custom server with the URL above, and choose OAuth.",
      },
      {
        id: "custom",
        name: "Custom Agent",
        icon: "custom",
        description:
          "Any client that speaks MCP can connect with the URL above. For non-MCP clients, the HTTP API is documented in the docs.",
        connectHint: remoteHint,
      },
    ] as Array<Omit<ConnectionItem, "status" | "lastUsed">>,
  };
}

// Derives the overall "connected via MCP" status from the per-agent roster.
// With OAuth there is no separate credential row to read; the roster is the
// source of truth, and it is ordered most-recent-first.
export function deriveMcpStatus(mcpClients: McpClient[]): {
  mcpStatus: StrapState["mcpStatus"];
  mcpLastUsed?: string;
  mcpLastClientName?: string;
} {
  if (mcpClients.length === 0) {
    return { mcpStatus: "waiting" };
  }
  return {
    mcpStatus: "connected",
    mcpLastUsed: mcpClients[0]?.lastUsed,
    mcpLastClientName: mcpClients[0]?.name,
  };
}
