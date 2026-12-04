// The user's GitHub integration and version control settings.

import * as tables from "@/db/schema/application";
import type { User } from "@/lib/auth/user";
import { authorizeValues } from "@/lib/authz/policies";
import type { DatabaseContext } from "@/lib/db/context";
import { conflictSet, maybeOne, query } from "@/lib/db/query";
import { STRAP_FILE_NAME } from "@/lib/profile-file";
import { encryptSecret } from "@/lib/secret-crypto";
import type { StrapState } from "@/lib/strap-data";
import { and, eq } from "drizzle-orm";
import type { IntegrationRow, VersionControlRow } from "./types";
import { getIdentityData, assertNoError, resolveSecret } from "./helpers";
import "server-only";

export function buildIntegrationSettings(
  user: User,
  githubRow?: IntegrationRow | null,
  options?: { ignoreLinkedIdentity?: boolean },
): StrapState["settings"]["integrations"] {
  // In company mode the GitHub connection is the TEAM's, not the caller's, so we
  // derive status purely from the passed row and never from the user's linked
  // GitHub identity (which would otherwise mark a team "connected" just because
  // the manager linked their own GitHub for sign-in).
  const ignoreLinkedIdentity = options?.ignoreLinkedIdentity ?? false;
  const githubIdentity = ignoreLinkedIdentity
    ? {}
    : getIdentityData(user, "github");
  const identityLogin =
    (typeof githubIdentity.user_name === "string"
      ? githubIdentity.user_name
      : undefined) ??
    (typeof githubIdentity.preferred_username === "string"
      ? githubIdentity.preferred_username
      : undefined);
  const githubLogin = githubRow?.provider_login ?? identityLogin;
  const hasLinkedGitHubIdentity = ignoreLinkedIdentity
    ? false
    : Boolean(
        identityLogin ||
        (typeof githubIdentity.sub === "string" && githubIdentity.sub.trim()) ||
        (typeof githubIdentity.id === "string" && githubIdentity.id.trim()),
      );

  return {
    google: {
      provider: "google",
      label: "Google",
      status: "connected",
      disconnectable: false,
      accountLabel: user.email ?? undefined,
    },
    github: {
      provider: "github",
      label: "GitHub",
      status:
        githubRow?.status === "connected" || hasLinkedGitHubIdentity
          ? "connected"
          : githubRow?.status === "disconnected"
            ? "disconnected"
            : "not-connected",
      disconnectable: true,
      accountLabel: githubLogin,
    },
  };
}

export function buildVersionControlSettings(
  row?: VersionControlRow | null,
): StrapState["settings"]["versionControl"] {
  return {
    provider: "github",
    repoOwner: row?.repo_owner ?? "",
    repoName: row?.repo_name ?? "",
    branch: row?.branch ?? "",
    path: row?.path?.trim() || STRAP_FILE_NAME,
    lastRemoteSha: row?.last_remote_sha ?? undefined,
    lastRemoteMessage: row?.last_remote_message ?? undefined,
    lastRemoteCommittedAt: row?.last_remote_committed_at ?? undefined,
    lastSyncedContentHash: row?.last_synced_content_hash ?? undefined,
    syncStatus: row?.sync_status ?? "not-configured",
  };
}

async function readGithubIntegrationRow(
  client: DatabaseContext,
  userId: string,
) {
  const { data, error } = await query(client, tables.creed_integrations, "select", (database, scope) => database.select().from(tables.creed_integrations).where(and(scope, eq(tables.creed_integrations.user_id, userId), eq(tables.creed_integrations.provider, "github")))).then(maybeOne);

  assertNoError(error, "Could not load GitHub integration.");
  const row = (data as IntegrationRow | null) ?? null;
  return row ? resolveGitHubIntegrationRow(row) : null;
}

async function readVersionControlRow(
  client: DatabaseContext,
  userId: string,
) {
  const { data, error } = await query(client, tables.creed_version_control, "select", (database, scope) => database.select().from(tables.creed_version_control).where(and(scope, eq(tables.creed_version_control.user_id, userId)))).then(maybeOne);

  assertNoError(error, "Could not load version control settings.");
  return (data as VersionControlRow | null) ?? null;
}

export async function readGitHubIntegration(client: DatabaseContext, userId: string) {
  return readGithubIntegrationRow(client, userId);
}

export async function readVersionControlConfig(
  client: DatabaseContext,
  userId: string,
) {
  return readVersionControlRow(client, userId);
}

export async function upsertGitHubIntegration(
  client: DatabaseContext,
  userId: string,
  input: {
    status?: "connected" | "not-connected" | "disconnected";
    providerAccountId?: string | null;
    providerLogin?: string | null;
    accessToken?: string | null;
    refreshToken?: string | null;
    tokenExpiresAt?: string | null;
  },
) {
  const db = client;
  const now = new Date().toISOString();

  const accessToken = input.accessToken?.trim() || null;
  const refreshToken = input.refreshToken?.trim() || null;

  const { error } = await query(db, tables.creed_integrations, "insert", async (database, scope) => {
    const values = {
      user_id: userId,
      provider: "github",
      status: input.status ?? "connected",
      provider_account_id: input.providerAccountId ?? null,
      provider_login: input.providerLogin ?? null,
      access_token: null,
      refresh_token: null,
      encrypted_access_token: accessToken ? encryptSecret(accessToken) : null,
      encrypted_refresh_token: refreshToken
        ? encryptSecret(refreshToken)
        : null,
      token_expires_at: input.tokenExpiresAt ?? null,
      created_at: now,
      updated_at: now,
    } as typeof tables.creed_integrations.$inferInsert;
    await authorizeValues(db, tables.creed_integrations, "insert", values);
    return database.insert(tables.creed_integrations).values(values).onConflictDoUpdate({ target: [tables.creed_integrations.user_id, tables.creed_integrations.provider], set: conflictSet(tables.creed_integrations, values), setWhere: scope });
  });

  assertNoError(error, "Could not persist GitHub integration.");
}

export async function clearGitHubIntegration(client: DatabaseContext, userId: string) {
  const db = client;

  // Keep the integration row (status = 'disconnected') so the UI can show
  // "Disconnected" (previously connected) vs "Not connected" (never).
  // Tokens / provider identity are cleared so nothing reusable lingers.
  //
  // Deliberately *don't* delete `creed_version_control`. The repo/branch the
  // user picked is configuration they almost always want again on reconnect,
  // and re-finding their repo by hand is the friction reconnect should
  // avoid. We also flip its sync_status back to a neutral value so the
  // greyed-out UI doesn't claim it's still in sync.
  const [{ error: integrationError }, { error: versionControlError }] =
    await Promise.all([
      query(db, tables.creed_integrations, "update", async (database, scope) => {
    const values = {
          status: "disconnected",
          provider_account_id: null,
          provider_login: null,
          access_token: null,
          refresh_token: null,
          encrypted_access_token: null,
          encrypted_refresh_token: null,
          token_expires_at: null,
        } as Partial<typeof tables.creed_integrations.$inferInsert>;
    await authorizeValues(db, tables.creed_integrations, "update", values);
    return database.update(tables.creed_integrations).set(values).where(and(scope, eq(tables.creed_integrations.user_id, userId), eq(tables.creed_integrations.provider, "github")));
  }),
      query(db, tables.creed_version_control, "update", async (database, scope) => {
    const values = { sync_status: "unknown" } as Partial<typeof tables.creed_version_control.$inferInsert>;
    await authorizeValues(db, tables.creed_version_control, "update", values);
    return database.update(tables.creed_version_control).set(values).where(and(scope, eq(tables.creed_version_control.user_id, userId)));
  }),
    ]);

  assertNoError(integrationError, "Could not clear GitHub integration.");
  assertNoError(
    versionControlError,
    "Could not clear version control settings.",
  );
}

export function resolveGitHubIntegrationRow(row: IntegrationRow) {
  return {
    ...row,
    access_token: resolveSecret(
      row.encrypted_access_token,
      "GitHub access token",
    ),
    refresh_token: resolveSecret(
      row.encrypted_refresh_token,
      "GitHub refresh token",
    ),
  };
}
