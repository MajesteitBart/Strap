import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { TOKEN_REFRESH_SKEW_SECONDS } from "../constants.js";

/**
 * Tokens as stored in credentials.json: the OAuth token response plus when it
 * was obtained, when the access token expires (both Unix seconds), and the
 * authorization server's issuer.
 */
export type StoredTokens = OAuthTokens & {
  obtained_at?: number;
  expires_at?: number;
  issuer?: string;
};

/**
 * - valid: the access token works for at least the refresh skew window.
 * - refreshable: the access token expired (or its expiry is unknown) and a refresh token can renew it.
 * - expired: the access token expired and there is no way to renew it.
 * - unknown: an access token without a known expiry or refresh token.
 * - signed_out: no stored tokens.
 */
export type AuthStatus = "valid" | "refreshable" | "expired" | "unknown" | "signed_out";

export function unixSeconds(milliseconds = Date.now()): number {
  return Math.floor(milliseconds / 1000);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Adds timing and issuer metadata to a token response before it is saved. */
export function withTokenMetadata(
  tokens: OAuthTokens,
  options: { issuer?: string; now?: number } = {},
): StoredTokens {
  const obtainedAt = unixSeconds(options.now);
  const stored: StoredTokens = {
    access_token: tokens.access_token,
    token_type: tokens.token_type,
    ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
    ...(tokens.scope ? { scope: tokens.scope } : {}),
    ...(tokens.id_token ? { id_token: tokens.id_token } : {}),
    obtained_at: obtainedAt,
  };
  const expiresIn = optionalNumber(tokens.expires_in);
  if (expiresIn !== undefined && expiresIn > 0) {
    stored.expires_in = expiresIn;
    stored.expires_at = obtainedAt + Math.floor(expiresIn);
  }
  if (options.issuer) stored.issuer = options.issuer;
  return stored;
}

/** Reads tokens from an untyped credentials.json entry, dropping malformed fields. */
export function readStoredTokens(value: Record<string, unknown> | undefined): StoredTokens | undefined {
  const accessToken = optionalString(value?.access_token);
  if (!value || !accessToken) return undefined;
  const tokens: StoredTokens = {
    access_token: accessToken,
    token_type: optionalString(value.token_type) ?? "Bearer",
  };
  for (const key of ["refresh_token", "scope", "id_token", "issuer"] as const) {
    const field = optionalString(value[key]);
    if (field) tokens[key] = field;
  }
  for (const key of ["expires_in", "obtained_at", "expires_at"] as const) {
    const field = optionalNumber(value[key]);
    if (field !== undefined) tokens[key] = field;
  }
  return tokens;
}

/** Reads the registered OAuth client from an untyped credentials.json entry. */
export function readStoredClient(value: Record<string, unknown> | undefined): OAuthClientInformationMixed | undefined {
  if (!value || !optionalString(value.client_id)) return undefined;
  return value as unknown as OAuthClientInformationMixed;
}

/**
 * True when the access token should be renewed before use. Tokens saved by
 * CLI versions before 0.4.0 have no expiry, so they are refreshed once to learn it.
 */
export function needsRefresh(
  tokens: StoredTokens,
  now = Date.now(),
  skewSeconds = TOKEN_REFRESH_SKEW_SECONDS,
): boolean {
  if (!tokens.refresh_token) return false;
  if (tokens.expires_at === undefined) return true;
  return tokens.expires_at - skewSeconds <= unixSeconds(now);
}

export function authStatus(
  tokens: StoredTokens | undefined,
  options: { canRefresh: boolean; now?: number; skewSeconds?: number },
): AuthStatus {
  if (!tokens) return "signed_out";
  const refreshable = Boolean(tokens.refresh_token) && options.canRefresh;
  if (tokens.expires_at === undefined) return refreshable ? "refreshable" : "unknown";
  const skew = options.skewSeconds ?? TOKEN_REFRESH_SKEW_SECONDS;
  if (tokens.expires_at - skew > unixSeconds(options.now)) return "valid";
  return refreshable ? "refreshable" : "expired";
}

/** A recognisable, non-secret prefix of a public OAuth client ID. */
export function clientIdPrefix(clientId: string): string {
  const visible = Math.min(20, Math.max(6, Math.floor(clientId.length / 2)));
  return clientId.length > visible ? `${clientId.slice(0, visible)}...` : clientId;
}
