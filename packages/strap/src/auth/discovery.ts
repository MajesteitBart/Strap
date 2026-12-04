import { discoverOAuthServerInfo, registerClient } from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CALLBACK_PATH,
  CLI_NAME,
  DEVICE_CODE_GRANT_TYPE,
  OAUTH_REQUEST_TIMEOUT_MS,
  OAUTH_SCOPE,
} from "../constants.js";
import { CliError, errorMessage } from "../errors.js";
import { loadCredential, updateCredential } from "../config/store.js";
import { readStoredClient } from "./tokens.js";

export type { FetchLike };

export type AuthorizationServer = {
  url: string;
  metadata: AuthorizationServerMetadata;
  issuer?: string;
};

/**
 * Loopback redirect registered by the device flow. The server matches loopback
 * redirects on host and path for any port, so the same client also works for a
 * later browser login on an ephemeral port.
 */
export const LOOPBACK_REDIRECT_URL = `http://127.0.0.1${CALLBACK_PATH}`;

export function cliClientMetadata(redirectUrl: string): OAuthClientMetadata {
  return {
    client_name: CLI_NAME,
    redirect_uris: [redirectUrl],
    grant_types: ["authorization_code", "refresh_token", DEVICE_CODE_GRANT_TYPE],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: OAUTH_SCOPE,
  };
}

/** Bounds OAuth requests so a hung server cannot hold a refresh lock or a login forever. */
export function withRequestTimeout(fetchFn: FetchLike, timeoutMs = OAUTH_REQUEST_TIMEOUT_MS): FetchLike {
  return (url, init) => fetchFn(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(timeoutMs) });
}

export function oauthErrorCode(error: unknown): string | undefined {
  return error instanceof OAuthError ? error.errorCode : undefined;
}

/** "fetch failed (ENOTFOUND)" rather than a bare "fetch failed". */
export function networkErrorDetail(error: unknown): string {
  const cause: unknown = error instanceof Error ? error.cause : undefined;
  const code = cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
  const detail = code ?? (cause instanceof Error && cause.message ? cause.message : undefined);
  return detail ? `${errorMessage(error)} (${errorMessage(detail)})` : errorMessage(error);
}

/** RFC 9728 protected-resource discovery, then RFC 8414 authorization-server metadata. */
export async function discoverAuthorizationServer(serverUrl: string, fetchFn: FetchLike): Promise<AuthorizationServer> {
  const origin = new URL(serverUrl).origin;
  // The SDK treats network failures as CORS errors and reports "no metadata",
  // so remember the first one to explain an offline machine correctly.
  let networkError: unknown;
  const recordingFetch: FetchLike = async (url, init) => {
    try {
      return await fetchFn(url, init);
    } catch (error) {
      networkError ??= error;
      throw error;
    }
  };
  let info: Awaited<ReturnType<typeof discoverOAuthServerInfo>>;
  try {
    info = await discoverOAuthServerInfo(serverUrl, { fetchFn: recordingFetch });
  } catch (error) {
    throw new CliError(`Could not reach Strap's sign-in server at ${origin}: ${networkErrorDetail(error)}`, 1, error);
  }
  if (!info.authorizationServerMetadata) {
    if (networkError !== undefined) {
      throw new CliError(`Could not reach Strap's sign-in server at ${origin}: ${networkErrorDetail(networkError)}`, 1, networkError);
    }
    throw new CliError(`Strap's sign-in server did not publish OAuth metadata for ${origin}.`);
  }
  const issuer = info.authorizationServerMetadata.issuer;
  return {
    url: info.authorizationServerUrl,
    metadata: info.authorizationServerMetadata,
    ...(typeof issuer === "string" && issuer ? { issuer } : {}),
  };
}

/** RFC 8628 endpoint from the metadata. The SDK keeps unknown metadata fields but does not type this one. */
export function deviceAuthorizationEndpoint(server: AuthorizationServer): string | undefined {
  const metadata: Record<string, unknown> = server.metadata;
  const endpoint = metadata.device_authorization_endpoint;
  return typeof endpoint === "string" && endpoint ? endpoint : undefined;
}

/** Returns the saved public client for this server, registering one (RFC 7591) if none is saved. */
export async function ensureRegisteredClient(
  serverUrl: string,
  server: AuthorizationServer,
  fetchFn: FetchLike,
): Promise<OAuthClientInformationMixed> {
  const saved = readStoredClient((await loadCredential(serverUrl)).clientInformation);
  if (saved) return saved;
  let registered: OAuthClientInformationMixed;
  try {
    registered = await registerClient(server.url, {
      metadata: server.metadata,
      clientMetadata: cliClientMetadata(LOOPBACK_REDIRECT_URL),
      scope: OAUTH_SCOPE,
      fetchFn,
    });
  } catch (error) {
    throw new CliError(`Strap could not register this CLI: ${errorMessage(error)}`, 1, error);
  }
  await updateCredential(serverUrl, (current) => ({
    ...current,
    clientInformation: registered as unknown as Record<string, unknown>,
  }));
  return registered;
}

export async function forgetRegisteredClient(serverUrl: string, clientId: string): Promise<void> {
  await updateCredential(serverUrl, (current) => {
    if (readStoredClient(current.clientInformation)?.client_id !== clientId) return current;
    const { clientInformation: _client, ...rest } = current;
    return rest;
  });
}
