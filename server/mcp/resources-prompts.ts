import type { StrapState } from "@/lib/strap-data";
import { buildVisibleStrapMarkdown, isOnDemand } from "@/lib/strap-data";
import { STRAP_PROMPTS } from "@/lib/strap-prompts";
import {
  STRAP_RESOURCE_URI,
  STRAP_CORE_RESOURCE_URI,
  LEGACY_CREED_RESOURCE_URI,
} from "./constants";
import { type JsonRpcRequest, responseFor, errorFor } from "./protocol";

// ---------------------------------------------------------------------------
// Resources and prompts. The profile resource is the visible Markdown; the
// core URI leaves out sections set to load on demand.
// ---------------------------------------------------------------------------

export function listResources(rpcRequest: JsonRpcRequest) {
  return responseFor(rpcRequest.id, {
    resources: [
      {
        uri: STRAP_RESOURCE_URI,
        name: "Your Strap",
        description: "The user's personal context profile as Markdown.",
        mimeType: "text/markdown",
      },
      {
        uri: STRAP_CORE_RESOURCE_URI,
        name: "Your Strap, always-loaded part",
        description: "The profile without sections set to load only when relevant, as Markdown.",
        mimeType: "text/markdown",
      },
      {
        uri: LEGACY_CREED_RESOURCE_URI,
        name: "Your Strap (compatibility URI)",
        description: "Compatibility alias for strap://profile.",
        mimeType: "text/markdown",
      },
    ],
  });
}

export function readResource(rpcRequest: JsonRpcRequest, state: StrapState) {
  const uri = (rpcRequest.params as { uri?: unknown } | undefined)?.uri;
  if (uri !== STRAP_RESOURCE_URI && uri !== LEGACY_CREED_RESOURCE_URI && uri !== STRAP_CORE_RESOURCE_URI) {
    return errorFor(rpcRequest.id, -32602, `Unknown resource: ${String(uri)}.`);
  }
  const coreOnly = uri === STRAP_CORE_RESOURCE_URI;
  return responseFor(rpcRequest.id, {
    contents: [
      {
        uri,
        mimeType: "text/markdown",
        text: buildVisibleStrapMarkdown(
          state.sections.filter(
            (section) => section.agentPermission !== "hidden" && !(coreOnly && isOnDemand(section)),
          )
        ).trim(),
      },
    ],
  });
}

export function listPrompts(rpcRequest: JsonRpcRequest) {
  return responseFor(rpcRequest.id, { prompts: STRAP_PROMPTS });
}

export function getPrompt(rpcRequest: JsonRpcRequest) {
  const promptName = (rpcRequest.params as { name?: unknown } | undefined)?.name;
  const prompt = STRAP_PROMPTS.find((entry) => entry.name === promptName);
  if (!prompt) {
    return errorFor(rpcRequest.id, -32602, `Unknown prompt: ${String(promptName)}.`);
  }
  return responseFor(rpcRequest.id, {
    description: prompt.description,
    messages: [
      {
        role: "user",
        content: { type: "text", text: prompt.text },
      },
    ],
  });
}
