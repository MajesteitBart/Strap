// Routes one JSON-RPC request to the matching MCP method handler.

import type { User } from "@/lib/auth/user";
import type { StrapGrantMode } from "@/lib/oauth";
import { isSkillUri } from "@/lib/skill-extension";
import { skillToolsFor } from "@/lib/skill-tools";
import { vaultToolsFor, type VaultCallerGrant } from "@/lib/vault-tools";
import type { StrapState } from "@/lib/strap-data";
import { MCP_INSTRUCTIONS } from "./constants";
import { type JsonRpcRequest, errorFor, responseFor } from "./protocol";
import { listToolsFor } from "./tools-schema";
import { handleToolCall } from "./tool-call";
import { listResources, readResource, listPrompts, getPrompt } from "./resources-prompts";
import {
  getSkillRpc,
  listSkillsRpc,
  readSkillDirectoryRpc,
  readSkillResource,
} from "./skills-extension";
import {
  completeModernResponse,
  discoverResult,
  isSupportedProtocolVersion,
  MODERN_PROTOCOL_VERSION,
  negotiateInitializeVersion,
  requestProtocolVersion,
  SERVER_INFO,
  serverCapabilities,
  unsupportedProtocolVersion,
} from "./versioning";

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

  // Modern clients declare their version on every request; legacy clients
  // negotiated it once with initialize and send none.
  const version = requestProtocolVersion(rpcRequest);
  if (version !== undefined && !isSupportedProtocolVersion(version)) {
    return unsupportedProtocolVersion(rpcRequest.id, version);
  }

  const response = await routeRpcRequest(
    request,
    rpcRequest,
    state,
    user,
    fallbackAgentName,
    credentialMode,
    vaultCaller,
  );
  return version === MODERN_PROTOCOL_VERSION
    ? completeModernResponse(rpcRequest.method, response)
    : response;
}

async function routeRpcRequest(
  request: Request,
  rpcRequest: JsonRpcRequest,
  state: StrapState,
  user: User,
  fallbackAgentName: string | null,
  credentialMode: StrapGrantMode,
  vaultCaller: VaultCallerGrant | null,
) {
  if (rpcRequest.method === "initialize") {
    return responseFor(rpcRequest.id, {
      protocolVersion: negotiateInitializeVersion(rpcRequest.params?.protocolVersion),
      capabilities: serverCapabilities(state),
      serverInfo: SERVER_INFO,
      instructions: MCP_INSTRUCTIONS,
    });
  }

  if (rpcRequest.method === "server/discover") {
    return responseFor(rpcRequest.id, discoverResult(state));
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
    if (isSkillUri(rpcRequest.params?.uri)) {
      return readSkillResource(rpcRequest, { state, userId: user.id });
    }
    return readResource(rpcRequest, state);
  }

  if (rpcRequest.method === "resources/directory/read") {
    return readSkillDirectoryRpc(rpcRequest, { state, userId: user.id });
  }

  if (rpcRequest.method === "skills/list") {
    return listSkillsRpc(rpcRequest, { state, userId: user.id });
  }

  if (rpcRequest.method === "skills/get") {
    return getSkillRpc(rpcRequest, { state, userId: user.id });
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
