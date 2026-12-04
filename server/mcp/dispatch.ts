// Routes one JSON-RPC request to the matching MCP method handler.

import type { User } from "@/lib/auth/user";
import type { StrapGrantMode } from "@/lib/oauth";
import { skillToolsFor } from "@/lib/skill-tools";
import { vaultToolsFor, type VaultCallerGrant } from "@/lib/vault-tools";
import type { StrapState } from "@/lib/strap-data";
import { MCP_INSTRUCTIONS } from "./constants";
import { type JsonRpcRequest, errorFor, responseFor } from "./protocol";
import { listToolsFor } from "./tools-schema";
import { handleToolCall } from "./tool-call";
import { listResources, readResource, listPrompts, getPrompt } from "./resources-prompts";

export async function handleRpcRequest(
  request: Request,
  rpcRequest: JsonRpcRequest,
  state: StrapState,
  user: User,
  fallbackAgentName: string | null,
  credentialMode: StrapGrantMode,
  vaultCaller: VaultCallerGrant | null,
) {
  if (!rpcRequest.method) {
    return errorFor(rpcRequest.id, -32600, "Missing JSON-RPC method.");
  }

  if (rpcRequest.method === "initialize") {
    return responseFor(rpcRequest.id, {
      protocolVersion: "2025-06-18",
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        prompts: { listChanged: false },
      },
      serverInfo: {
        name: "Strap",
        version: "0.1.0",
      },
      instructions: MCP_INSTRUCTIONS,
    });
  }

  if (rpcRequest.method === "notifications/initialized") {
    return null;
  }

  if (rpcRequest.method === "tools/list") {
    return responseFor(rpcRequest.id, {
      tools: [
        ...listToolsFor(state, credentialMode),
        ...skillToolsFor(state.creedId, credentialMode, state.creeds?.find((entry) => entry.id === state.creedId)?.role),
        ...vaultToolsFor(state.creedId, state.creeds?.find((entry) => entry.id === state.creedId)?.role),
      ],
    });
  }

  if (rpcRequest.method === "resources/list") {
    return listResources(rpcRequest);
  }

  if (rpcRequest.method === "resources/read") {
    return readResource(rpcRequest, state);
  }

  if (rpcRequest.method === "prompts/list") {
    return listPrompts(rpcRequest);
  }

  if (rpcRequest.method === "prompts/get") {
    return getPrompt(rpcRequest);
  }

  if (rpcRequest.method === "tools/call") {
    try {
      const result = await handleToolCall(
        request,
        rpcRequest,
        state,
        user,
        fallbackAgentName,
        credentialMode,
        vaultCaller,
      );
      return responseFor(rpcRequest.id, result);
    } catch (error) {
      return errorFor(
        rpcRequest.id,
        -32000,
        error instanceof Error ? error.message : "Strap MCP tool call failed."
      );
    }
  }

  return errorFor(rpcRequest.id, -32601, `Unsupported MCP method: ${rpcRequest.method}.`);
}
