import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export type DeviceOutcome =
  | "authorization_pending"
  | "slow_down"
  | "access_denied"
  | "expired_token"
  | "approved"
  | "server_error";

export type FakeStrapOptions = {
  accessTtlSeconds?: number;
  /** Delay before answering a refresh_token grant, to make concurrent refreshes overlap. */
  refreshDelayMs?: number;
  /** Runs while a refresh_token request is in flight, before the server answers it. */
  onRefresh?: () => Promise<void>;
  deviceOutcomes?: DeviceOutcome[];
  /** Retry-After header sent with authorization_pending and slow_down. */
  deviceRetryAfter?: number;
  deviceInterval?: number;
  deviceExpiresIn?: number;
  deviceEndpoint?: boolean;
};

export type FakeStrap = {
  origin: string;
  mcpUrl: string;
  counts: {
    register: number;
    deviceAuthorize: number;
    devicePoll: number;
    refresh: number;
    refreshRejected: number;
    authorizationCode: number;
    mcp: number;
    mcpUnauthorized: number;
  };
  deviceRequests: URLSearchParams[];
  registeredClients: Set<string>;
  /** Registers a client and mints a token pair, as if a login had happened. */
  issue(clientId?: string): { clientId: string; accessToken: string; refreshToken: string };
  isAccessTokenLive(token: string): boolean;
};

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  response.end(JSON.stringify(body));
}

const delay = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

export async function startFakeStrap(context: TestContext, options: FakeStrapOptions = {}): Promise<FakeStrap> {
  const accessTtl = options.accessTtlSeconds ?? 3600;
  const outcomes = [...(options.deviceOutcomes ?? ["approved"])];
  const counts: FakeStrap["counts"] = {
    register: 0,
    deviceAuthorize: 0,
    devicePoll: 0,
    refresh: 0,
    refreshRejected: 0,
    authorizationCode: 0,
    mcp: 0,
    mcpUnauthorized: 0,
  };
  const deviceRequests: URLSearchParams[] = [];
  const clients = new Set<string>();
  const accessTokens = new Set<string>();
  const refreshTokens = new Map<string, { accessToken: string; clientId: string }>();
  const deviceCodes = new Map<string, string>();
  const authorizationCodes = new Map<string, { clientId: string; challenge: string }>();
  let sequence = 0;
  let origin = "";

  const mint = (clientId: string) => {
    sequence += 1;
    const accessToken = `access-${sequence}`;
    const refreshToken = `refresh-${sequence}`;
    accessTokens.add(accessToken);
    refreshTokens.set(refreshToken, { accessToken, clientId });
    return { clientId, accessToken, refreshToken };
  };
  const tokenBody = (pair: { accessToken: string; refreshToken: string }) => ({
    access_token: pair.accessToken,
    token_type: "Bearer",
    expires_in: accessTtl,
    refresh_token: pair.refreshToken,
    scope: "read propose direct_edit",
  });

  const handleMcp = async (request: IncomingMessage, response: ServerResponse) => {
    counts.mcp += 1;
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (!token || !accessTokens.has(token)) {
      counts.mcpUnauthorized += 1;
      await readBody(request);
      response.writeHead(401, {
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      }).end();
      return;
    }
    if (request.method === "GET") {
      response.writeHead(405).end();
      return;
    }
    const message = JSON.parse(await readBody(request)) as { id?: number | string; method: string };
    if (message.method.startsWith("notifications/")) {
      response.writeHead(202).end();
      return;
    }
    const results: Record<string, unknown> = {
      initialize: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "Fake Strap", version: "1" },
      },
      "tools/list": { tools: [{ name: "read_strap", inputSchema: { type: "object" } }] },
    };
    sendJson(response, 200, { jsonrpc: "2.0", id: message.id, result: results[message.method] ?? {} });
  };

  const handleToken = async (params: URLSearchParams, response: ServerResponse) => {
    const clientId = params.get("client_id") ?? "";
    if (!clients.has(clientId)) {
      sendJson(response, 400, { error: "invalid_client" });
      return;
    }
    const grantType = params.get("grant_type");
    if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
      counts.devicePoll += 1;
      if (deviceCodes.get(params.get("device_code") ?? "") !== clientId) {
        sendJson(response, 400, { error: "invalid_grant" });
        return;
      }
      const outcome = outcomes.length > 1 ? outcomes.shift() : outcomes[0];
      if (outcome === "approved") {
        sendJson(response, 200, tokenBody(mint(clientId)));
        return;
      }
      if (outcome === "server_error") {
        sendJson(response, 500, { error: "server_error" });
        return;
      }
      const retryAfter = options.deviceRetryAfter !== undefined && (outcome === "authorization_pending" || outcome === "slow_down")
        ? { "Retry-After": String(options.deviceRetryAfter) }
        : undefined;
      sendJson(response, 400, { error: outcome }, retryAfter);
      return;
    }
    if (grantType === "refresh_token") {
      counts.refresh += 1;
      if (options.refreshDelayMs) await delay(options.refreshDelayMs);
      if (options.onRefresh) await options.onRefresh();
      const refreshToken = params.get("refresh_token") ?? "";
      const live = refreshTokens.get(refreshToken);
      if (!live || live.clientId !== clientId) {
        counts.refreshRejected += 1;
        sendJson(response, 400, { error: "invalid_grant" });
        return;
      }
      // Rotation is single-use and revokes the previous access token, like Strap.
      refreshTokens.delete(refreshToken);
      accessTokens.delete(live.accessToken);
      sendJson(response, 200, tokenBody(mint(clientId)));
      return;
    }
    if (grantType === "authorization_code") {
      counts.authorizationCode += 1;
      const code = authorizationCodes.get(params.get("code") ?? "");
      const verifier = params.get("code_verifier") ?? "";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (!code || code.clientId !== clientId || code.challenge !== challenge) {
        sendJson(response, 400, { error: "invalid_grant" });
        return;
      }
      authorizationCodes.delete(params.get("code") ?? "");
      sendJson(response, 200, tokenBody(mint(clientId)));
      return;
    }
    sendJson(response, 400, { error: "unsupported_grant_type" });
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/mcp") {
      await handleMcp(request, response);
      return;
    }
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      sendJson(response, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
      return;
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      sendJson(response, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        revocation_endpoint: `${origin}/revoke`,
        ...(options.deviceEndpoint === false ? {} : { device_authorization_endpoint: `${origin}/device/authorize` }),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["read", "propose", "direct_edit"],
      });
      return;
    }
    if (url.pathname === "/register" && request.method === "POST") {
      counts.register += 1;
      const body = JSON.parse(await readBody(request)) as { redirect_uris?: string[]; client_name?: string };
      const clientId = `strap_client_fake${counts.register}abcdef`;
      clients.add(clientId);
      sendJson(response, 201, {
        client_id: clientId,
        client_name: body.client_name,
        redirect_uris: body.redirect_uris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
      return;
    }
    if (url.pathname === "/authorize") {
      const clientId = url.searchParams.get("client_id") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      if (!clients.has(clientId)) {
        sendJson(response, 400, { error: "invalid_client" });
        return;
      }
      const code = `code-${clientId}-${authorizationCodes.size + 1}`;
      authorizationCodes.set(code, { clientId, challenge: url.searchParams.get("code_challenge") ?? "" });
      const location = new URL(redirectUri);
      location.searchParams.set("code", code);
      const state = url.searchParams.get("state");
      if (state) location.searchParams.set("state", state);
      response.writeHead(302, { Location: location.toString() }).end();
      return;
    }
    if (url.pathname === "/device/authorize" && request.method === "POST") {
      counts.deviceAuthorize += 1;
      const params = new URLSearchParams(await readBody(request));
      deviceRequests.push(params);
      const clientId = params.get("client_id") ?? "";
      if (!clients.has(clientId)) {
        sendJson(response, 400, { error: "invalid_client" });
        return;
      }
      const deviceCode = `strap_dc_${counts.deviceAuthorize}`;
      deviceCodes.set(deviceCode, clientId);
      sendJson(response, 200, {
        device_code: deviceCode,
        user_code: "WDJB-MJHT",
        verification_uri: `${origin}/device`,
        expires_in: options.deviceExpiresIn ?? 600,
        interval: options.deviceInterval ?? 5,
      });
      return;
    }
    if (url.pathname === "/token" && request.method === "POST") {
      await handleToken(new URLSearchParams(await readBody(request)), response);
      return;
    }
    if (url.pathname === "/revoke" && request.method === "POST") {
      const params = new URLSearchParams(await readBody(request));
      const live = refreshTokens.get(params.get("token") ?? "");
      if (live) {
        refreshTokens.delete(params.get("token") ?? "");
        accessTokens.delete(live.accessToken);
      }
      response.writeHead(200).end();
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;
  context.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));

  return {
    origin,
    mcpUrl: `${origin}/mcp`,
    counts,
    deviceRequests,
    registeredClients: clients,
    issue(clientId = "strap_client_seeded1234567") {
      clients.add(clientId);
      return mint(clientId);
    },
    isAccessTokenLive: (token) => accessTokens.has(token),
  };
}

/** Points STRAP_CONFIG_DIR at a fresh temporary directory for one test. */
export async function useTemporaryConfig(context: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "strap-cli-auth-"));
  const previous = process.env.STRAP_CONFIG_DIR;
  process.env.STRAP_CONFIG_DIR = directory;
  context.after(async () => {
    if (previous === undefined) delete process.env.STRAP_CONFIG_DIR;
    else process.env.STRAP_CONFIG_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

/** A clock that only moves when the code under test sleeps. */
export function virtualClock(start = Date.UTC(2026, 11, 4, 12)): {
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  sleeps: number[];
} {
  let current = start;
  const sleeps: number[] = [];
  return {
    now: () => current,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      current += milliseconds;
    },
    sleeps,
  };
}
