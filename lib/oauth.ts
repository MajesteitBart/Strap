import * as tables from "@/db/schema/application";
import { authorizeValues } from "@/lib/authz/policies";
import { maybeOne, query } from "@/lib/db/query";
import { and, eq, gt, isNull } from "drizzle-orm";
import "server-only";
// Minimal OAuth 2.1 authorization-server logic for the Strap MCP endpoint.
// Opaque tokens only (no JWT): each token is random, stored as a SHA-256 hash
// for lookup plus an AES-256-GCM ciphertext, mirroring the proven pattern in
// lib/strap-backend.ts. This keeps every token per-client revocable and adds
// no new crypto or dependencies. PKCE S256 is mandatory; codes are single-use
// and short-lived. The admin (service-role) client is used throughout because
// the oauth_* tables are service-role only.
import type { DatabaseContext } from "@/lib/db/context";
import { serviceContext } from "@/lib/db/service";
import { log } from "@/lib/observability";
import { encryptSecret, hashSecret } from "@/lib/secret-crypto";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// The admin client's generated types don't know about the oauth_* tables, so we
// access them through the same loose structural shim creed-backend uses and cast
// row shapes explicitly.
function adminDb(): DatabaseContext {
  return serviceContext("lib/oauth.ts");
}

type ClientRow = { client_id: string; client_name: string; redirect_uris: string[] | null };
type CodeRow = {
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  expires_at: string;
  creed_grants: CreedGrant[] | null;
};

// A per-Strap MCP grant chosen on the consent screen: which Strap the agent may
// touch and its ceiling mode. Persisted to oauth_token_creeds when the token is
// issued; carried on the authorization code in between.
export type CreedGrantMode = "read-only" | "proposal-only" | "direct";
export type CreedGrant = { creedId: string; mode: CreedGrantMode };
export type StrapGrantMode = CreedGrantMode;
export type StrapGrant = CreedGrant;
type TokenRow = {
  id: string;
  client_id: string;
  user_id: string;
  scope: string;
  revoked_at: string | null;
  access_expires_at: string;
  refresh_expires_at: string;
  creed_grants_explicit: boolean;
};

const ACCESS_TTL_MS = 60 * 60 * 1000; // 1 hour
// Refresh tokens are single-use and every rotation issues a fresh pair, so
// this is an inactivity window: a CLI or agent that refreshes at least once
// every 90 days stays signed in, and any token can still be revoked.
export const REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
const CODE_TTL_MS = 60 * 1000; // 60 seconds

export const DEFAULT_SCOPE = "read propose";
export const DIRECT_EDIT_SCOPE = "direct_edit";

export type OAuthClient = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
};

export type IssuedTokens = {
  accessToken: string;
  refreshToken: string;
  accessExpiresInSeconds: number;
  scope: string;
};

export type ResolvedAccessToken = {
  userId: string;
  clientId: string;
  clientName: string | null;
  scope: string;
  // The oauth_tokens row id, used to look up per-Strap grants
  // (oauth_token_creeds) for the Company plan.
  tokenId: string;
  credentialType: "oauth";
  creedGrants: CreedGrant[];
  allowLegacyPersonalFallback: boolean;
};

function generateOpaqueToken(prefix: string) {
  return `${prefix}_${randomBytes(24).toString("hex")}`;
}

function base64UrlSha256(input: string) {
  return createHash("sha256").update(input).digest("base64url");
}

// RFC 7636 S256: BASE64URL(SHA256(verifier)) === challenge, compared in
// constant time.
export function verifyPkceS256(verifier: string, challenge: string) {
  if (!verifier || !challenge) {
    return false;
  }
  const computed = Buffer.from(base64UrlSha256(verifier));
  const expected = Buffer.from(challenge);
  if (computed.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(computed, expected);
}

// A redirect_uri is allowed only if it exactly matches one the client
// registered, with one exception: native apps (RFC 8252) register a loopback
// redirect and use an ephemeral port at runtime, so a loopback URI matches a
// registered loopback URI with the same path regardless of port.
export function isAllowedRedirectUri(uri: string, registered: string[]) {
  if (registered.includes(uri)) {
    return true;
  }

  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }

  const isLoopback =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
  if (!isLoopback) {
    return false;
  }

  return registered.some((candidate) => {
    try {
      const registeredUri = new URL(candidate);
      return (
        registeredUri.protocol === "http:" &&
        (registeredUri.hostname === "127.0.0.1" || registeredUri.hostname === "localhost") &&
        registeredUri.pathname === parsed.pathname
      );
    } catch {
      return false;
    }
  });
}

export async function registerOAuthClient(input: {
  clientName?: string;
  redirectUris: string[];
}): Promise<OAuthClient> {
  const admin = adminDb();
  const clientId = generateOpaqueToken("strap_client");
  const clientName = (input.clientName?.trim() || "MCP Client").slice(0, 120);
  const redirectUris = input.redirectUris;

  const { error } = await query(admin, tables.oauth_clients, "insert", async (database, _scope) => {
    const values = {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: redirectUris,
  } as typeof tables.oauth_clients.$inferInsert;
    await authorizeValues(admin, tables.oauth_clients, "insert", values);
    return database.insert(tables.oauth_clients).values(values);
  });
  if (error) {
    throw new Error(error.message);
  }

  return { clientId, clientName, redirectUris };
}

export async function getOAuthClient(clientId: string): Promise<OAuthClient | null> {
  const admin = adminDb();
  const { data } = await query(admin, tables.oauth_clients, "select", (database, scope) => database.select({ client_id: tables.oauth_clients.client_id, client_name: tables.oauth_clients.client_name, redirect_uris: tables.oauth_clients.redirect_uris }).from(tables.oauth_clients).where(and(scope, eq(tables.oauth_clients.client_id, clientId)))).then(maybeOne);
  const row = (data as ClientRow | null) ?? null;
  if (!row) {
    return null;
  }
  return {
    clientId: row.client_id,
    clientName: row.client_name,
    redirectUris: row.redirect_uris ?? [],
  };
}

export async function issueAuthorizationCode(input: {
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  creedGrants: CreedGrant[];
}): Promise<string> {
  const admin = adminDb();
  const code = generateOpaqueToken("strap_ac");
  const { error } = await query(admin, tables.oauth_authorization_codes, "insert", async (database, _scope) => {
    const values = {
    code_hash: hashSecret(code),
    client_id: input.clientId,
    user_id: input.userId,
    redirect_uri: input.redirectUri,
    code_challenge: input.codeChallenge,
    scope: input.scope,
    // The Creeds the user granted this connection, carried to token issue.
    creed_grants: input.creedGrants,
    expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
  } as typeof tables.oauth_authorization_codes.$inferInsert;
    await authorizeValues(admin, tables.oauth_authorization_codes, "insert", values);
    return database.insert(tables.oauth_authorization_codes).values(values);
  });
  if (error) {
    throw new Error(error.message);
  }
  return code;
}

// Single-use redemption: claim the row by flipping used_at in the same
// statement that selects it, so a replayed code finds nothing to claim.
export async function redeemAuthorizationCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<{ userId: string; scope: string; creedGrants: CreedGrant[] } | { error: string }> {
  const admin = adminDb();
  const { data, error } = await query(admin, tables.oauth_authorization_codes, "update", async (database, scope) => {
    const values = { used_at: new Date().toISOString() } as Partial<typeof tables.oauth_authorization_codes.$inferInsert>;
    await authorizeValues(admin, tables.oauth_authorization_codes, "update", values);
    return database.update(tables.oauth_authorization_codes).set(values).where(and(scope, eq(tables.oauth_authorization_codes.code_hash, hashSecret(input.code)), isNull(tables.oauth_authorization_codes.used_at))).returning({ client_id: tables.oauth_authorization_codes.client_id, user_id: tables.oauth_authorization_codes.user_id, redirect_uri: tables.oauth_authorization_codes.redirect_uri, code_challenge: tables.oauth_authorization_codes.code_challenge, scope: tables.oauth_authorization_codes.scope, expires_at: tables.oauth_authorization_codes.expires_at, creed_grants: tables.oauth_authorization_codes.creed_grants });
  }).then(maybeOne);

  if (error) {
    return { error: "server_error" };
  }
  const row = (data as CodeRow | null) ?? null;
  if (!row) {
    return { error: "invalid_grant" };
  }
  if (row.client_id !== input.clientId) {
    return { error: "invalid_grant" };
  }
  if (row.redirect_uri !== input.redirectUri) {
    return { error: "invalid_grant" };
  }
  if (new Date(row.expires_at).getTime() < Date.now()) {
    return { error: "invalid_grant" };
  }
  if (!verifyPkceS256(input.codeVerifier, row.code_challenge)) {
    return { error: "invalid_grant" };
  }

  return { userId: row.user_id, scope: row.scope, creedGrants: row.creed_grants ?? [] };
}

export async function issueTokenPair(input: {
  clientId: string;
  userId: string;
  scope: string;
  creedGrants: CreedGrant[];
  creedGrantsExplicit?: boolean;
}): Promise<IssuedTokens> {
  const admin = adminDb();
  const accessToken = generateOpaqueToken("strap_at");
  const refreshToken = generateOpaqueToken("strap_rt");
  const now = Date.now();

  const { data, error } = await query(admin, tables.oauth_tokens, "insert", async (database, _scope) => {
    const values = {
      access_token_hash: hashSecret(accessToken),
      refresh_token_hash: hashSecret(refreshToken),
      encrypted_access_token: encryptSecret(accessToken),
      encrypted_refresh_token: encryptSecret(refreshToken),
      client_id: input.clientId,
      user_id: input.userId,
      scope: input.scope,
      creed_grants_explicit: input.creedGrantsExplicit ?? input.creedGrants.length > 0,
      access_expires_at: new Date(now + ACCESS_TTL_MS).toISOString(),
      refresh_expires_at: new Date(now + REFRESH_TTL_MS).toISOString(),
    } as typeof tables.oauth_tokens.$inferInsert;
    await authorizeValues(admin, tables.oauth_tokens, "insert", values);
    return database.insert(tables.oauth_tokens).values(values).returning({ id: tables.oauth_tokens.id });
  }).then(maybeOne);
  if (error || !data) {
    throw new Error(error?.message ?? "Could not issue token.");
  }

  await writeTokenCreedGrants(admin, (data as { id: string }).id, input.creedGrants);

  return {
    accessToken,
    refreshToken,
    scope: input.scope,
    accessExpiresInSeconds: Math.floor(ACCESS_TTL_MS / 1000),
  };
}

// Persist the per-Strap grants for a freshly-issued token. Deduped by creed_id
// (last mode wins) so a malformed duplicate can't violate the PK. A token with
// no grants writes nothing; MCP enforcement treats a grant-less token as
// personal-only, so access never silently widens.
//
// Best-effort on purpose: the oauth_tokens row is already committed by the time
// this runs, and a grant insert can still fail (e.g. a granted Strap was deleted
// during the ~60s between consent and code exchange, faulting the creed_id FK).
// Because a grant-less token falls back to personal-only, a lost grant only ever
// narrows access, never widens it - so we log and continue rather than throw a
// 500 that would strand a consumed auth code or (on refresh) a revoked token.
async function writeTokenCreedGrants(
  admin: DatabaseContext,
  tokenId: string,
  grants: CreedGrant[]
) {
  const byCreed = new Map<string, CreedGrantMode>();
  for (const grant of grants) {
    if (grant.creedId) byCreed.set(grant.creedId, grant.mode);
  }
  if (byCreed.size === 0) return;
  const rows = [...byCreed].map(([creedId, mode]) => ({
    token_id: tokenId,
    creed_id: creedId,
    mode,
  }));
  const { error } = await query(admin, tables.oauth_token_creeds, "insert", async (database, _scope) => {
    const values = rows as typeof tables.oauth_token_creeds.$inferInsert[];
    await authorizeValues(admin, tables.oauth_token_creeds, "insert", values);
    return database.insert(tables.oauth_token_creeds).values(values);
  });
  if (error) {
    log.warn("Could not persist OAuth Strap grants", { tokenId, message: error.message });
  }
}

// Refresh rotation: the presented refresh token is revoked and a fresh pair is
// issued, so a leaked-and-replayed refresh token is single-use. The token is
// bound to the client it was issued to (RFC 6749 section 6): another client
// presenting it gets invalid_grant and the token stays usable by its owner.
export async function rotateRefreshToken(
  refreshToken: string,
  clientId: string,
): Promise<IssuedTokens | { error: string }> {
  if (!clientId) return { error: "invalid_grant" };
  const admin = adminDb();
  const { data, error } = await query(admin, tables.oauth_tokens, "select", (database, scope) => database.select({ id: tables.oauth_tokens.id, client_id: tables.oauth_tokens.client_id, user_id: tables.oauth_tokens.user_id, scope: tables.oauth_tokens.scope, revoked_at: tables.oauth_tokens.revoked_at, refresh_expires_at: tables.oauth_tokens.refresh_expires_at, creed_grants_explicit: tables.oauth_tokens.creed_grants_explicit }).from(tables.oauth_tokens).where(and(scope, eq(tables.oauth_tokens.refresh_token_hash, hashSecret(refreshToken))))).then(maybeOne);

  if (error) {
    return { error: "server_error" };
  }
  const row = (data as TokenRow | null) ?? null;
  if (!row || row.revoked_at || row.client_id !== clientId) {
    return { error: "invalid_grant" };
  }
  if (new Date(row.refresh_expires_at).getTime() < Date.now()) {
    return { error: "invalid_grant" };
  }

  // Carry the old token's per-Strap grants onto the rotated token, otherwise a
  // connection would lose its Strap scoping on the first refresh (and MCP would
  // fall back to personal-only for a token that had been granted a company).
  const { data: grantRows, error: grantError } = await query(admin, tables.oauth_token_creeds, "select", (database, scope) => database.select({ creed_id: tables.oauth_token_creeds.creed_id, mode: tables.oauth_token_creeds.mode }).from(tables.oauth_token_creeds).where(and(scope, eq(tables.oauth_token_creeds.token_id, row.id))));
  if (grantError) return { error: "server_error" };
  const creedGrants: CreedGrant[] = ((grantRows as Array<{ creed_id: string; mode: CreedGrantMode }> | null) ?? []).map(
    (g) => ({ creedId: g.creed_id, mode: g.mode })
  );

  // Claim once in Postgres: concurrent refreshes may both pass the read above.
  // Only the request that revokes a still-live row may issue a replacement.
  const { data: claimed, error: claimError } = await query(admin, tables.oauth_tokens, "update", async (database, scope) => {
    const values = { revoked_at: new Date().toISOString() } as Partial<typeof tables.oauth_tokens.$inferInsert>;
    await authorizeValues(admin, tables.oauth_tokens, "update", values);
    return database.update(tables.oauth_tokens).set(values).where(and(
      scope,
      eq(tables.oauth_tokens.id, row.id),
      isNull(tables.oauth_tokens.revoked_at),
      gt(tables.oauth_tokens.refresh_expires_at, values.revoked_at!),
    )).returning({ id: tables.oauth_tokens.id });
  }).then(maybeOne);
  if (claimError) return { error: "server_error" };
  if (!claimed) return { error: "invalid_grant" };

  return issueTokenPair({
    clientId: row.client_id,
    userId: row.user_id,
    scope: row.scope,
    creedGrants,
    creedGrantsExplicit: row.creed_grants_explicit,
  });
}

export async function findOAuthAccessToken(
  token: string
): Promise<ResolvedAccessToken | null> {
  const admin = adminDb();
  const { data } = await query(admin, tables.oauth_tokens, "select", (database, scope) => database.select({ id: tables.oauth_tokens.id, client_id: tables.oauth_tokens.client_id, user_id: tables.oauth_tokens.user_id, scope: tables.oauth_tokens.scope, revoked_at: tables.oauth_tokens.revoked_at, access_expires_at: tables.oauth_tokens.access_expires_at, creed_grants_explicit: tables.oauth_tokens.creed_grants_explicit }).from(tables.oauth_tokens).where(and(scope, eq(tables.oauth_tokens.access_token_hash, hashSecret(token))))).then(maybeOne);

  const row = (data as TokenRow | null) ?? null;
  if (!row || row.revoked_at) {
    return null;
  }
  if (new Date(row.access_expires_at).getTime() < Date.now()) {
    return null;
  }

  // Best-effort last-used stamp on every OAuth/MCP request. Swallow rejections
  // so a transient DB blip can't become an unhandled promise rejection.
  await query(admin, tables.oauth_tokens, "update", (database, scope) => database.update(tables.oauth_tokens).set({ last_used_at: new Date().toISOString() }).where(and(scope, eq(tables.oauth_tokens.id, row.id))));

  const client = await getOAuthClient(row.client_id);
  const { data: grantRows } = await query(admin, tables.oauth_token_creeds, "select", (database, scope) => database.select({ creed_id: tables.oauth_token_creeds.creed_id, mode: tables.oauth_token_creeds.mode }).from(tables.oauth_token_creeds).where(and(scope, eq(tables.oauth_token_creeds.token_id, row.id))));
  const creedGrants: CreedGrant[] = ((grantRows as Array<{ creed_id: string; mode: CreedGrantMode }> | null) ?? [])
    .map((grant) => ({ creedId: grant.creed_id, mode: grant.mode }));
  return {
    userId: row.user_id,
    clientId: row.client_id,
    clientName: client?.clientName ?? null,
    scope: row.scope,
    tokenId: row.id,
    credentialType: "oauth",
    creedGrants,
    allowLegacyPersonalFallback: !row.creed_grants_explicit && creedGrants.length === 0,
  };
}

export async function revokeOAuthTokensForUser(userId: string, clientId?: string) {
  const admin = adminDb();
  await query(admin, tables.oauth_tokens, "update", (database, scope) => database.update(tables.oauth_tokens).set({ revoked_at: new Date().toISOString() })
    .where(and(scope, eq(tables.oauth_tokens.user_id, userId), isNull(tables.oauth_tokens.revoked_at), clientId ? eq(tables.oauth_tokens.client_id, clientId) : undefined)));
}

// RFC 7009 token revocation for public OAuth clients such as Creed CLI. The
// caller must prove the client id that owns the opaque token, so one client can
// never revoke another client's grant. Both token forms are accepted because
// clients are allowed to revoke either one.
export async function revokeOAuthToken(token: string, clientId: string) {
  const admin = adminDb();
  const tokenHash = hashSecret(token);
  const accessLookup = await query(admin, tables.oauth_tokens, "select", (database, scope) => database.select({ id: tables.oauth_tokens.id, user_id: tables.oauth_tokens.user_id, client_id: tables.oauth_tokens.client_id }).from(tables.oauth_tokens).where(and(scope, eq(tables.oauth_tokens.access_token_hash, tokenHash), eq(tables.oauth_tokens.client_id, clientId)))).then(maybeOne);
  if (accessLookup.error) return { ok: false as const, error: "server_error" };
  const refreshLookup = accessLookup.data
    ? null
    : await query(admin, tables.oauth_tokens, "select", (database, scope) => database.select({ id: tables.oauth_tokens.id, user_id: tables.oauth_tokens.user_id, client_id: tables.oauth_tokens.client_id }).from(tables.oauth_tokens).where(and(scope, eq(tables.oauth_tokens.refresh_token_hash, tokenHash), eq(tables.oauth_tokens.client_id, clientId)))).then(maybeOne);
  if (refreshLookup?.error) return { ok: false as const, error: "server_error" };
  const row = (accessLookup.data ?? refreshLookup?.data) as {
    id: string;
    user_id: string;
    client_id: string;
  } | null;
  // RFC 7009 deliberately returns success for an unknown token so the endpoint
  // cannot be used as a token oracle.
  if (!row) return { ok: true as const, userId: null, clientId: null };

  const revokedAt = new Date().toISOString();
  const { error: revokeError } = await query(admin, tables.oauth_tokens, "update", async (database, scope) => {
    const values = { revoked_at: revokedAt } as Partial<typeof tables.oauth_tokens.$inferInsert>;
    await authorizeValues(admin, tables.oauth_tokens, "update", values);
    return database.update(tables.oauth_tokens).set(values).where(and(scope, eq(tables.oauth_tokens.id, row.id)));
  });
  if (revokeError) return { ok: false as const, error: "server_error" };

  return {
    ok: true as const,
    userId: row.user_id,
    clientId: row.client_id,
    tokenId: row.id,
  };
}
