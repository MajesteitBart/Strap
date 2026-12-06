// MCP protocol versions and capabilities. Strap is a dual-era server: legacy
// clients negotiate with `initialize`, modern (2026-07-28) clients send the
// version in each request's `_meta` and may call `server/discover`.

import { SKILLS_EXTENSION_ID } from "@/lib/skill-extension";
import type { StrapState } from "@/lib/strap-data";
import { MCP_INSTRUCTIONS } from "./constants";
import { type JsonRpcRequest, errorFor } from "./protocol";

export const MODERN_PROTOCOL_VERSION = "2026-07-28";
/** Newest first. Every version here is served by the same dispatcher. */
export const SUPPORTED_PROTOCOL_VERSIONS = [
  MODERN_PROTOCOL_VERSION,
  "2025-11-25",
  "2025-06-18",
] as const;
// `initialize` with a version Strap does not support keeps the answer Strap
// has always given, so existing OAuth and CLI clients see no change.
const INITIALIZE_FALLBACK_VERSION = "2025-06-18";

const PROTOCOL_VERSION_META = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";

export const SERVER_INFO = { name: "Strap", version: "0.1.0" } as const;

// JSON-RPC codes the 2026-07-28 specification defines.
export const HEADER_MISMATCH = -32020;
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;
export const METHOD_NOT_FOUND = -32601;

/** Freshness hints for modern results. Profile reads change often, so they are never cached. */
const CACHE_TTL_MS: Readonly<Record<string, number>> = {
  "server/discover": 60_000,
  "tools/list": 60_000,
  "resources/list": 60_000,
  "prompts/list": 60_000,
  "resources/read": 0,
};

export function isSupportedProtocolVersion(version: unknown): boolean {
  return (
    typeof version === "string" &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version)
  );
}

/** The version a legacy `initialize` request settles on. */
export function negotiateInitializeVersion(requested: unknown): string {
  return isSupportedProtocolVersion(requested)
    ? (requested as string)
    : INITIALIZE_FALLBACK_VERSION;
}

/**
 * The protocol version a modern request declares in `params._meta`, or
 * undefined for legacy requests, which carry no per-request version.
 */
export function requestProtocolVersion(rpcRequest: JsonRpcRequest): unknown {
  const meta = rpcRequest.params?._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  return (meta as Record<string, unknown>)[PROTOCOL_VERSION_META];
}

export function unsupportedProtocolVersion(id: JsonRpcRequest["id"], requested: unknown) {
  const response = errorFor(id, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version");
  return {
    ...response,
    error: {
      ...response.error,
      data: {
        supported: [...SUPPORTED_PROTOCOL_VERSIONS],
        requested: typeof requested === "string" ? requested : String(requested),
      },
    },
  };
}

/**
 * Server capabilities for both `initialize` and `server/discover`. The Skills
 * extension is declared only while the connection resolves a skill library.
 */
export function serverCapabilities(state: Pick<StrapState, "creedId">) {
  return {
    tools: { listChanged: false },
    resources: { listChanged: false },
    prompts: { listChanged: false },
    ...(state.creedId
      ? { extensions: { [SKILLS_EXTENSION_ID]: { directoryRead: true } } }
      : {}),
  };
}

export function discoverResult(state: Pick<StrapState, "creedId">) {
  return {
    resultType: "complete",
    supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    capabilities: serverCapabilities(state),
    instructions: MCP_INSTRUCTIONS,
    _meta: { [SERVER_INFO_META]: SERVER_INFO },
    ttlMs: CACHE_TTL_MS["server/discover"],
    cacheScope: "private",
  };
}

// Mcp-Name values that are not plain ASCII use the =?base64?...?= sentinel,
// whose markers are case-sensitive. Anything else is compared literally.
function decodeHeaderValue(value: string): string | null {
  const encoded = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(value);
  if (!encoded) return value;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(atob(encoded[1]), (character) => character.charCodeAt(0)),
    );
  } catch {
    return null;
  }
}

// Mirrored header values are printable ASCII (or tab); anything else could be
// read differently by an intermediary than by Strap.
function isPlainHeaderValue(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code !== 9 && (code < 0x20 || code > 0x7e)) return false;
  }
  return true;
}

function quote(value: unknown) {
  const text = typeof value === "string" ? value : String(value);
  return `'${text.length > 120 ? `${text.slice(0, 120)}...` : text}'`;
}

/**
 * Validate the HTTP headers that mirror a single request body, which gateways
 * may route on while Strap executes the body. Returns a HeaderMismatch message,
 * or null when the headers agree.
 *
 * - A version in both the MCP-Protocol-Version header and `_meta` must match.
 *   A 2026-07-28 header declares a modern request, so its body must carry the
 *   version too; only `initialize` and notifications, which predate
 *   per-request metadata, are exempt.
 * - A 2026-07-28 body must carry MCP-Protocol-Version and Mcp-Method, plus
 *   Mcp-Name for tools/call, resources/read and prompts/get.
 * - Mcp-Method and Mcp-Name must match the body whenever they are present, in
 *   either era. Legacy clients never send them.
 */
export function headerMismatch(request: Request, rpcRequest: JsonRpcRequest): string | null {
  const bodyVersion = requestProtocolVersion(rpcRequest);
  const modern = bodyVersion === MODERN_PROTOCOL_VERSION;
  const version = request.headers.get("mcp-protocol-version");
  const method = request.headers.get("mcp-method");
  const name = request.headers.get("mcp-name");
  const nameField =
    rpcRequest.method === "tools/call" || rpcRequest.method === "prompts/get"
      ? "name"
      : rpcRequest.method === "resources/read"
        ? "uri"
        : null;
  if (modern) {
    const missing = [
      version === null && "MCP-Protocol-Version",
      method === null && "Mcp-Method",
      name === null && nameField && "Mcp-Name",
    ].filter(Boolean);
    if (missing.length)
      return `Header mismatch: required ${missing.join(", ")} header missing for a ${MODERN_PROTOCOL_VERSION} request`;
  }
  for (const [header, value] of [["MCP-Protocol-Version", version], ["Mcp-Method", method], ["Mcp-Name", name]] as const)
    if (value !== null && !isPlainHeaderValue(value))
      return `Header mismatch: ${header} header contains characters outside printable ASCII`;
  const handshakeEra =
    rpcRequest.method === "initialize" || rpcRequest.method?.startsWith("notifications/");
  if (version === MODERN_PROTOCOL_VERSION && bodyVersion === undefined && !handshakeEra)
    return `Header mismatch: MCP-Protocol-Version header value ${quote(version)} has no matching protocol version in the request body _meta`;
  // Headers already arrive without surrounding spaces and tabs; compare exactly.
  if (bodyVersion !== undefined && version !== null && version !== String(bodyVersion))
    return `Header mismatch: MCP-Protocol-Version header value ${quote(version)} does not match body value ${quote(bodyVersion)}`;
  if (method !== null && method !== rpcRequest.method)
    return `Header mismatch: Mcp-Method header value ${quote(method)} does not match body value ${quote(rpcRequest.method)}`;
  if (name !== null && nameField) {
    const expected = rpcRequest.params?.[nameField];
    if (decodeHeaderValue(name) !== expected)
      return `Header mismatch: Mcp-Name header value ${quote(name)} does not match body value ${quote(expected)}`;
  }
  return null;
}

/**
 * JSON-RPC batches predate 2026-07-28, and one set of mirrored headers cannot
 * describe several requests. Returns a message when a batch carries modern
 * per-request metadata or modern headers, so header validation cannot be
 * skipped by wrapping a request in an array. Legacy batches are unaffected.
 */
export function modernBatchError(request: Request, requests: JsonRpcRequest[]): string | null {
  const modernHeaders =
    request.headers.has("mcp-method") ||
    request.headers.has("mcp-name") ||
    request.headers.get("mcp-protocol-version")?.trim() === MODERN_PROTOCOL_VERSION;
  return modernHeaders || requests.some((entry) => requestProtocolVersion(entry) !== undefined)
    ? `JSON-RPC batches are not supported for ${MODERN_PROTOCOL_VERSION} requests. Send each request separately.`
    : null;
}

/**
 * Add the fields every 2026-07-28 result carries: `resultType`, server info,
 * and `ttlMs`/`cacheScope` on cacheable results. Fields a handler already set
 * are kept.
 */
export function completeModernResponse<T>(method: string, response: T): T {
  if (!response || typeof response !== "object" || !("result" in response)) return response;
  const result = (response as { result: unknown }).result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return response;
  const fields = result as Record<string, unknown>;
  const meta =
    fields._meta && typeof fields._meta === "object" && !Array.isArray(fields._meta)
      ? (fields._meta as Record<string, unknown>)
      : {};
  const ttlMs = CACHE_TTL_MS[method];
  return {
    ...response,
    result: {
      resultType: "complete",
      ...(ttlMs === undefined ? {} : { ttlMs, cacheScope: "private" }),
      ...fields,
      _meta: { [SERVER_INFO_META]: SERVER_INFO, ...meta },
    },
  };
}

/**
 * HTTP status for a single request that declares a version in `_meta`. Header
 * and version errors are 400, and a 2026-07-28 request for an unknown method
 * is 404, so a dual-era client recognizes a modern server. Everything else,
 * including every legacy request, keeps 200.
 */
export function modernHttpStatus(rpcRequest: JsonRpcRequest, response: unknown): number {
  const version = requestProtocolVersion(rpcRequest);
  if (version === undefined) return 200;
  const code =
    response && typeof response === "object" && "error" in response
      ? (response as { error?: { code?: unknown } }).error?.code
      : undefined;
  if (code === HEADER_MISMATCH || code === UNSUPPORTED_PROTOCOL_VERSION) return 400;
  if (code === METHOD_NOT_FOUND && version === MODERN_PROTOCOL_VERSION) return 404;
  return 200;
}
