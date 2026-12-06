// HTTP entry for the MCP endpoint: CORS, bearer authentication, rate limiting
// and JSON-RPC batch handling. Protocol handling lives in the sibling modules.

import { getAgentIconKind, isCliAttributableAgentId } from "@/lib/agent-icon";
import type { User } from "@/lib/auth/user";
import { JsonBodyLimitError, readBoundedJson } from "@/lib/bounded-json";
import type { DatabaseContext } from "@/lib/db/context";
import { findUser } from "@/lib/db/repositories/users";
import { serviceContext } from "@/lib/db/service";
import { getSiteUrl, isDatabaseConfigured } from "@/lib/env";
import { digestCredential } from "@/lib/headless-access-shared";
import { checkRateLimit } from "@/lib/rate-limit";
import { isSkillPayloadBatch } from "@/lib/skill-tools";
import { isVaultListingBatch } from "@/lib/vault-tools";
import { recordCliAgentUsage, recordMcpClientUsage } from "@/lib/strap-backend";
import { isRecord, MAX_SKILL_JSON_BYTES } from "@/packages/strap/src/skills/bundle";
import { MCP_CORS_HEADERS } from "./constants";
import { type JsonRpcRequest, type McpToolCallParams, errorFor, resolveMcpAgentName } from "./protocol";
import { getBearerToken, resolveMcpCredential, resolveMcpState } from "./auth";
import { handleRpcRequest } from "./dispatch";
import { HEADER_MISMATCH, headerMismatch, modernBatchError, modernHttpStatus } from "./versioning";

// 401 that triggers a spec-compliant client's OAuth discovery: the
// WWW-Authenticate header points at our protected-resource metadata.
function unauthorized() {
  const site = getSiteUrl().replace(/\/$/, "");
  return Response.json(
    {
      error: "unauthorized",
      message: "Connect Strap via OAuth. Your client will open a browser to authorize.",
    },
    {
      status: 401,
      headers: {
        ...MCP_CORS_HEADERS,
        // Point at the RFC 9728 path-inserted metadata URL (matches where
        // ChatGPT / Claude.ai probe). The root document is also served. Advertise
        // the scope so clients request exactly what the consent flow grants.
        "WWW-Authenticate": `Bearer resource_metadata="${site}/.well-known/oauth-protected-resource/mcp", scope="read propose direct_edit"`,
      },
    }
  );
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
}

export async function GET() {
  // In streamable HTTP, GET is the client opening a server-to-client SSE
  // stream. Strap pushes no server-initiated messages, so per the MCP spec the
  // server returns 405 here. Browser clients (Claude.ai, ChatGPT) open this
  // stream right after connecting; the old non-SSE 200 left them hanging and
  // they failed after auth even though the POST handshake succeeded. CLI
  // clients (Cursor, Claude Code) never open it, so they were unaffected.
  return new Response(null, {
    status: 405,
    headers: { ...MCP_CORS_HEADERS, Allow: "POST, OPTIONS" },
  });
}

export async function POST(request: Request) {
  if (!isDatabaseConfigured()) {
    return Response.json(
      { error: "Database configuration is missing." },
      { status: 503, headers: MCP_CORS_HEADERS }
    );
  }

  const bearer = getBearerToken(request);
  if (!bearer) {
    return unauthorized();
  }

  const verdict = checkRateLimit({
    scope: "creed-mcp",
    identifier: digestCredential(bearer),
    limit: 120,
    windowMs: 60_000,
  });
  if (!verdict.ok) {
    return Response.json(
      { error: "Too many requests." },
      {
        status: 429,
        headers: { ...MCP_CORS_HEADERS, "Retry-After": String(verdict.retryAfterSeconds) },
      }
    );
  }

  const resolved = await resolveMcpCredential(bearer);
  if (!resolved) {
    return unauthorized();
  }
  const userId = resolved.userId;

  const admin = serviceContext("server/mcp/route.ts");
  const { data: userData, error: userError } = await findUser(admin, userId);
  if (userError || !userData.user) {
    return Response.json(
      { error: userError?.message ?? "Could not load Strap account." },
      { status: 500, headers: MCP_CORS_HEADERS }
    );
  }

  let body: JsonRpcRequest | JsonRpcRequest[];
  try {
    const parsed = await readBoundedJson(request, MAX_SKILL_JSON_BYTES);
    if (Array.isArray(parsed) ? !parsed.length || parsed.length > 64 || !parsed.every(isRecord) : !isRecord(parsed)) {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Expected a JSON-RPC object or a batch of 1 to 64 objects." } },
        { status: 400, headers: MCP_CORS_HEADERS },
      );
    }
    body = parsed as JsonRpcRequest | JsonRpcRequest[];
  } catch (error) {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: error instanceof JsonBodyLimitError ? error.message : "Invalid JSON body." } },
      { status: error instanceof JsonBodyLimitError ? 413 : 400, headers: MCP_CORS_HEADERS },
    );
  }
  const requests = Array.isArray(body) ? body : [body];
  if (isSkillPayloadBatch(requests)) {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Skill reads, exports, and publications require an individual request. Send each skill call separately." } },
      { status: 400, headers: MCP_CORS_HEADERS },
    );
  }
  if (isVaultListingBatch(requests)) {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Vault listings require an individual request. Send strap_list_vault_items on its own." } },
      { status: 400, headers: MCP_CORS_HEADERS },
    );
  }
  const batchError = Array.isArray(body) ? modernBatchError(request, requests) : null;
  if (batchError) {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: batchError } },
      { status: 400, headers: MCP_CORS_HEADERS },
    );
  }
  // A 2026-07-28 request mirrors its version, method and name into headers
  // that gateways route on; they must agree with the body.
  if (!Array.isArray(body)) {
    const mismatch = headerMismatch(request, body);
    if (mismatch) {
      return Response.json(errorFor(body.id ?? null, HEADER_MISMATCH, mismatch), {
        status: 400,
        headers: MCP_CORS_HEADERS,
      });
    }
  }
  // The credential was resolved before the body arrived. A slowly streamed
  // body must not let a key rotated, revoked or expired meanwhile dispatch tools.
  const stillValid = await resolveMcpCredential(bearer);
  if (!stillValid || stillValid.credentialId !== resolved.credentialId) {
    return unauthorized();
  }
  // From here on use the fresh credential, so profile grants, mode and Vault
  // grants changed while the body streamed take effect for this request.
  const credential = stillValid;
  // Resolve which Strap this batch targets (Personal by default, or a Company
  // Strap named via the `creed` arg + granted to this token). Company Straps
  // load read-only. MCP only needs recent activity + a tight proposal cap.
  const { state, credentialMode } = await resolveMcpState(
    admin as unknown as DatabaseContext,
    userData.user as unknown as { id: string } & Record<string, unknown>,
    credential,
    requests
  );
  const firstRequest = requests[0];
  const firstToolArgs =
    firstRequest?.method === "tools/call"
      ? ((firstRequest.params as McpToolCallParams | undefined)?.arguments ?? {})
      : undefined;

  const clientName =
    resolveMcpAgentName(firstRequest ?? {}, firstToolArgs, credential.clientName) ??
    credential.clientName;
  // An explicit grant can become inaccessible after issuance (for example,
  // when company membership is removed). resolveMcpState intentionally returns
  // an empty state in that case. Do not let the usage helper interpret a
  // missing Strap id as permission to fall back to Personal.
  // OAuth connections use the roster that powers the Connections cards and
  // their OAuth Disconnect action. Headless keys have their own lifecycle UI;
  // putting them in this roster would make Disconnect appear to revoke a key
  // when it only removed OAuth state.
  if (credential.credentialType === "oauth" && state.creedId) {
    await recordMcpClientUsage(admin as never, userId, clientName, state.creedId);
  }
  const cliAgentHeader = (request.headers.get("x-strap-cli-agent") ??
    request.headers.get("x-creed-cli-agent"))
    ?.trim()
    .toLowerCase();
  if (
    credential.credentialType === "oauth" &&
    getAgentIconKind(credential.clientName) === "cli" &&
    cliAgentHeader &&
    state.creedId &&
    isCliAttributableAgentId(cliAgentHeader)
  ) {
    await recordCliAgentUsage(
      admin as never,
      userId,
      credential.credentialId,
      cliAgentHeader,
      state.creedId,
    );
  }

  const results = (
    await Promise.all(
      requests.map((rpcRequest) =>
        handleRpcRequest(
          request,
          rpcRequest,
          state,
          userData.user as User,
          clientName,
          credentialMode,
          credential.vaultGrant,
        ),
      ),
    )
  ).filter(Boolean);

  if (results.length === 0) {
    return new Response(null, { status: 202, headers: MCP_CORS_HEADERS });
  }

  return Response.json(Array.isArray(body) ? results : results[0], {
    status: Array.isArray(body) ? 200 : modernHttpStatus(body, results[0]),
    headers: MCP_CORS_HEADERS,
  });
}
