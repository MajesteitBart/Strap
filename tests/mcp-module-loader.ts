// Loads server modules that use "@/..." aliases and "server-only" by
// transpiling one file and injecting each dependency explicitly, so tests run
// the real handler code without a bundler. Shared by the MCP test suites.
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as skillExtension from "../lib/skill-extension.ts";
import * as skillTools from "../lib/skill-tools.ts";
import * as strapData from "../lib/strap-data.ts";
import * as strapPrompts from "../lib/strap-prompts.ts";
import * as vaultTools from "../lib/vault-tools.ts";
import * as agentIcon from "../lib/agent-icon.ts";
import * as boundedJson from "../lib/bounded-json.ts";
import * as bundle from "../packages/strap/src/skills/bundle.ts";
import * as constants from "../server/mcp/constants.ts";

const root = new URL("../", import.meta.url);

export function loadModule<T>(path: string, dependencies: Record<string, unknown>): T {
  const source = readFileSync(new URL(path, root), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("require", "exports", outputText)((id: string) => {
    if (id === "server-only") return {};
    if (!(id in dependencies)) throw new Error(`Unexpected dependency of ${path}: ${id}`);
    return dependencies[id];
  }, exports);
  return exports as T;
}

export const silentLog = { log: { info() {}, warn() {}, error() {} } };

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
} | null;

export type McpModules = {
  protocol: Record<string, unknown>;
  versioning: {
    headerMismatch(request: Request, rpcRequest: Record<string, unknown>): string | null;
    modernHttpStatus(rpcRequest: Record<string, unknown>, response: unknown): number;
    modernBatchError(request: Request, requests: Array<Record<string, unknown>>): string | null;
    negotiateInitializeVersion(requested: unknown): string;
    SUPPORTED_PROTOCOL_VERSIONS: readonly string[];
  };
  extension: Record<string, unknown>;
  dispatch: {
    handleRpcRequest(
      request: Request,
      rpcRequest: Record<string, unknown>,
      state: Record<string, unknown>,
      user: { id: string },
      fallbackAgentName: string | null,
      credentialMode: string,
      vaultCaller: null,
    ): Promise<JsonRpcResponse>;
  };
};

/** The MCP dispatcher with the real protocol, versioning, resource and Skills extension modules. */
export function loadMcpModules(skills: Record<string, unknown>): McpModules {
  const protocol = loadModule<Record<string, unknown>>("server/mcp/protocol.ts", {
    "@/lib/agent-icon": agentIcon,
  });
  const versioning = loadModule<McpModules["versioning"]>("server/mcp/versioning.ts", {
    "@/lib/skill-extension": skillExtension,
    "./constants": constants,
    "./protocol": protocol,
  });
  const extension = loadModule<Record<string, unknown>>("server/mcp/skills-extension.ts", {
    "@/lib/observability": silentLog,
    "@/lib/skill-extension": skillExtension,
    "@/lib/skills": skills,
    "@/packages/strap/src/skills/bundle": bundle,
    "./protocol": protocol,
  });
  const resourcesPrompts = loadModule<Record<string, unknown>>("server/mcp/resources-prompts.ts", {
    "@/lib/strap-data": strapData,
    "@/lib/strap-prompts": strapPrompts,
    "./constants": constants,
    "./protocol": protocol,
  });
  const dispatch = loadModule<McpModules["dispatch"]>("server/mcp/dispatch.ts", {
    "@/lib/skill-extension": skillExtension,
    "@/lib/skill-tools": skillTools,
    "@/lib/vault-tools": vaultTools,
    "./constants": constants,
    "./protocol": protocol,
    "./tools-schema": { listToolsFor: () => [] },
    "./tool-call": { handleToolCall: async () => ({ content: [] }) },
    "./resources-prompts": resourcesPrompts,
    "./skills-extension": extension,
    "./versioning": versioning,
  });
  return { protocol, versioning, extension, dispatch };
}

/**
 * The real MCP POST handler (batch guards, header checks, HTTP status) over the
 * real dispatcher. Only authentication, account loading, rate limiting and
 * usage recording are stubbed; every bearer token resolves to `context`.
 */
export function loadMcpRoute(
  skills: Record<string, unknown>,
  context: { userId: string; creedId?: string },
): { POST(request: Request): Promise<Response> } {
  const { protocol, versioning, dispatch } = loadMcpModules(skills);
  return loadModule("server/mcp/route.ts", {
    "@/lib/agent-icon": agentIcon,
    "@/lib/bounded-json": boundedJson,
    "@/lib/db/repositories/users": { findUser: async () => ({ data: { user: { id: context.userId } }, error: null }) },
    "@/lib/db/service": { serviceContext: () => ({}) },
    "@/lib/env": { getSiteUrl: () => "https://strap.test", isDatabaseConfigured: () => true },
    "@/lib/headless-access-shared": { digestCredential: (value: string) => value },
    "@/lib/rate-limit": { checkRateLimit: () => ({ ok: true }) },
    "@/lib/skill-tools": skillTools,
    "@/lib/vault-tools": vaultTools,
    "@/lib/strap-backend": { recordCliAgentUsage: async () => {}, recordMcpClientUsage: async () => {} },
    "@/packages/strap/src/skills/bundle": bundle,
    "./constants": constants,
    "./protocol": protocol,
    "./auth": {
      getBearerToken: (request: Request) => request.headers.get("authorization")?.replace(/^Bearer /, "") || null,
      resolveMcpCredential: async () => ({
        userId: context.userId,
        credentialId: "credential",
        credentialType: "api-key",
        clientName: null,
        creedGrants: [],
        allowLegacyPersonalFallback: false,
        vaultGrant: null,
      }),
      resolveMcpState: async () => ({
        state: { creedId: context.creedId, sections: [], creeds: [] },
        creeds: [],
        credentialMode: "read-only",
      }),
    },
    "./dispatch": dispatch,
    "./versioning": versioning,
  });
}
