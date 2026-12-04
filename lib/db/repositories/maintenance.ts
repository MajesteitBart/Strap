import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

const DAY_MS = 86400000;

// Dynamic client registration is open to anyone, so registrations that never
// completed an authorization would otherwise pile up forever.
export const STALE_OAUTH_CLIENT_DAYS = 30;

export async function pruneActivity(database: PostgresJsDatabase, now = new Date()) {
  const cutoff = new Date(now.getTime() - 90 * DAY_MS).toISOString();
  const [result] = await database.execute<{ deleted: number }>(sql`with removed as (delete from public.creed_activity where created_at < ${cutoff}::timestamptz returning 1) select count(*)::int as deleted from removed`);
  return result.deleted;
}

export async function pruneExpiredAuthorizations(database: PostgresJsDatabase, now = new Date()) {
  const [result] = await database.execute<{ device: number; codes: number; totpClaims: number }>(sql`
    with device as (delete from public.oauth_device_authorizations where expires_at < ${now.toISOString()}::timestamptz returning 1),
    codes as (delete from public.oauth_authorization_codes where expires_at < ${now.toISOString()}::timestamptz returning 1),
    totp_claims as (delete from public.auth_totp_replay_claims where expires_at < ${now.toISOString()}::timestamptz returning 1)
    select (select count(*)::int from device) as device, (select count(*)::int from codes) as codes,
      (select count(*)::int from totp_claims) as "totpClaims"`);
  return result;
}

// Removes registered OAuth clients older than 30 days that nothing refers to:
// no token (live, expired or revoked), no authorization code, no device
// authorization and no connection-roster entry. A client that ever completed
// an authorization keeps its token rows and is never pruned here.
export async function pruneStaleOAuthClients(database: PostgresJsDatabase, now = new Date()) {
  const cutoff = new Date(now.getTime() - STALE_OAUTH_CLIENT_DAYS * DAY_MS).toISOString();
  const [result] = await database.execute<{ deleted: number }>(sql`
    with removed as (
      delete from public.oauth_clients c
      where c.created_at < ${cutoff}::timestamptz
        and not exists (select 1 from public.oauth_tokens t where t.client_id = c.client_id)
        and not exists (select 1 from public.oauth_authorization_codes a where a.client_id = c.client_id)
        and not exists (select 1 from public.oauth_device_authorizations d where d.client_id = c.client_id)
        and not exists (select 1 from public.creed_mcp_clients m where m.client_id = c.client_id)
      returning 1
    )
    select count(*)::int as deleted from removed`);
  return result.deleted;
}
