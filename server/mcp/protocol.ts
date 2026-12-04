// JSON-RPC request types, result and error envelopes, argument readers and
// agent name resolution.

import { getAgentIconKind } from "@/lib/agent-icon";

export type JsonRpcRequest = {
  jsonrpc?: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

export type McpToolCallParams = {
  name?: string;
  arguments?: Record<string, unknown>;
};

export function textToolResult(value: string) {
  return {
    content: [
      {
        type: "text",
        text: value,
      },
    ],
  };
}

export function jsonToolResult(value: unknown) {
  return textToolResult(JSON.stringify(value, null, 2));
}

export function responseFor(id: JsonRpcRequest["id"], result: unknown) {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

export function errorFor(id: JsonRpcRequest["id"], code: number, message: string) {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
    },
  };
}

function getClientName(request: JsonRpcRequest, args?: Record<string, unknown>) {
  const explicitAgentName = args?.agentName;
  if (typeof explicitAgentName === "string" && explicitAgentName.trim()) {
    return explicitAgentName.trim();
  }

  const clientInfo = request.params?.clientInfo;
  if (clientInfo && typeof clientInfo === "object" && "name" in clientInfo) {
    const name = (clientInfo as { name?: unknown }).name;
    if (typeof name === "string" && name.trim()) {
      return name.trim();
    }
  }

  return null;
}

function isGenericAgentName(value?: string | null) {
  const normalized = value?.trim().toLowerCase();
  return (
    !normalized ||
    normalized === "agent" ||
    normalized === "connected agent" ||
    normalized === "custom agent" ||
    normalized === "mcp client"
  );
}

function isKnownSpecificAgentName(value?: string | null) {
  return !isGenericAgentName(value) && getAgentIconKind(value) !== "custom";
}

export function resolveMcpAgentName(
  request: JsonRpcRequest,
  args: Record<string, unknown> | undefined,
  authenticatedClientName: string | null,
) {
  const requestClientName = getClientName(request, args);

  // The OAuth client name is the connected app's identity. Prefer it whenever
  // it resolves to a known agent so a vague tool arg like "Claude" cannot make
  // a Claude Code connection render with the Claude icon, and a ChatGPT session
  // cannot accidentally claim Codex attribution.
  if (isKnownSpecificAgentName(authenticatedClientName)) {
    return authenticatedClientName!.trim();
  }

  if (isKnownSpecificAgentName(requestClientName)) {
    return requestClientName!.trim();
  }

  return requestClientName ?? authenticatedClientName;
}

export function stringArg(args: Record<string, unknown>, key: string) {
  const value = args[key];
  return typeof value === "string" ? value : "";
}

export function objectArg(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
