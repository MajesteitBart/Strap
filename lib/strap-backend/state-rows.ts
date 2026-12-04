import * as tables from "@/db/schema/application";
import { users } from "@/db/schema/auth";
import type { User } from "@/lib/auth/user";
import { rowScope } from "@/lib/authz/policies";
import { getDatabase } from "@/lib/db/client";
import type { DatabaseContext } from "@/lib/db/context";
import { viewerContext } from "@/lib/db/context";
import { decodeRow, decodeRows, jsonRow, jsonRows, rowJson } from "@/lib/db/json-rows";
import { scopedStatement } from "@/lib/db/query";
import { userScope } from "@/lib/db/repositories/users";
import type { AgentPermission, McpClient, StrapState } from "@/lib/strap-data";
import type { StrapRole } from "@/lib/strap-permissions";
import { asc, desc, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type {
  TokenRow,
  IntegrationRow,
  VersionControlRow,
  SectionRow,
  ProposalRow,
  ActivityRow,
  ConnectionRow,
  McpClientRow,
} from "./types";
import { resolveTokenRow } from "./tokens";
import { resolveGitHubIntegrationRow } from "./github-integration";
import { hydrateMcpClient } from "./connections";
import "server-only";

// Every Strap load used to issue one query per table, and each query costs two
// network round trips (see lib/db/json-rows.ts). The readers below fetch the
// same rows in one statement. Every table keeps its rowScope filter.

type PersonalStrapRows = {
  personalCreedId: string | null;
  token: TokenRow | null;
  githubIntegration: IntegrationRow | null;
  versionControl: VersionControlRow | null;
  mcpClients: McpClient[];
  sections: SectionRow[];
  proposals: ProposalRow[];
  activity: ActivityRow[];
  connections: ConnectionRow[];
  gettingStarted: StrapState["gettingStarted"];
};

type CompanyStrapRows = {
  role: StrapRole | null;
  creed: { name: string; company_email: string | null; avatar_url: string | null } | null;
  sections: SectionRow[];
  proposals: ProposalRow[];
  activity: ActivityRow[];
  members: Array<{ user_id: string; role: StrapRole; user: User | null }>;
  overrides: Array<{ section_id: string; permission: AgentPermission }>;
  invites: Array<{ id: string; email: string; role: "admin" | "member" }>;
  connections: ConnectionRow[];
  mcpClients: McpClientRow[];
  agentPermissions: Array<{ section_id: string; permission: AgentPermission }>;
  githubIntegration: Pick<IntegrationRow, "status" | "provider_account_id" | "provider_login"> | null;
  versionControl: VersionControlRow | null;
  gettingStarted: StrapState["gettingStarted"];
};

const MEMBER_USER_KEYS = ["id", "name", "email", "emailVerified", "displayName", "avatarUrl", "image"] as const;

async function readStrapStatement(client: DatabaseContext, statement: SQL) {
  const { data, error } = await scopedStatement(client, (database) => database.execute<Record<string, unknown>>(statement));
  const row = data?.[0];
  if (error || !row) throw new Error(error?.message ?? "Could not load the Strap.");
  return row;
}

function gettingStartedJson(client: DatabaseContext, userId: string) {
  const table = tables.creed_getting_started;
  return jsonRow(table, sql`${rowScope(client, table, "select")} and ${table.user_id} = ${userId}`, ["steps", "completed_at"]);
}

function toGettingStarted(value: unknown): StrapState["gettingStarted"] {
  const row = decodeRow(tables.creed_getting_started, value) as { steps: Record<string, boolean> | null; completed_at: string | null } | null;
  return row ? { steps: row.steps ?? {}, completedAt: row.completed_at } : null;
}

export async function readPersonalStrapRows(
  client: DatabaseContext,
  userId: string,
  limits: { proposals: number; activity: number },
): Promise<PersonalStrapRows> {
  const t = tables;
  const scope = (table: PgTable) => rowScope(client, table, "select");
  const personalId = sql`(select personal_strap.id from personal_strap)`;
  const row = await readStrapStatement(client, sql`
    with personal_strap as (
      select ${t.creeds.id} as id from ${t.creeds}
      where ${scope(t.creeds)} and ${t.creeds.owner_user_id} = ${userId} and ${t.creeds.type} = 'personal'
    )
    select
      ${personalId} as personal_creed_id,
      ${jsonRow(t.creed_tokens, sql`${scope(t.creed_tokens)} and ${t.creed_tokens.user_id} = ${userId}`)} as token,
      ${jsonRow(t.creed_integrations, sql`${scope(t.creed_integrations)} and ${t.creed_integrations.user_id} = ${userId} and ${t.creed_integrations.provider} = 'github'`)} as github,
      ${jsonRow(t.creed_version_control, sql`${scope(t.creed_version_control)} and ${t.creed_version_control.user_id} = ${userId}`)} as version_control,
      ${jsonRows(t.creed_mcp_clients, {
        // Without a personal Strap the roster falls back to the user's own rows.
        where: sql`${scope(t.creed_mcp_clients)} and case when ${personalId} is null then ${t.creed_mcp_clients.user_id} = ${userId} else ${t.creed_mcp_clients.creed_id} = ${personalId} end`,
        orderBy: desc(t.creed_mcp_clients.last_seen_at),
      })} as mcp_clients,
      ${jsonRows(t.creed_sections, { where: sql`${scope(t.creed_sections)} and ${t.creed_sections.creed_id} = ${personalId}`, orderBy: asc(t.creed_sections.position) })} as sections,
      ${jsonRows(t.creed_proposals, { where: sql`${scope(t.creed_proposals)} and ${t.creed_proposals.creed_id} = ${personalId}`, orderBy: desc(t.creed_proposals.created_at), limit: limits.proposals })} as proposals,
      ${jsonRows(t.creed_activity, { where: sql`${scope(t.creed_activity)} and ${t.creed_activity.creed_id} = ${personalId}`, orderBy: desc(t.creed_activity.created_at), limit: limits.activity })} as activity,
      ${jsonRows(t.creed_connections, { where: sql`${scope(t.creed_connections)} and ${t.creed_connections.creed_id} = ${personalId}`, orderBy: desc(t.creed_connections.updated_at) })} as connections,
      ${gettingStartedJson(client, userId)} as getting_started
  `);

  const token = decodeRow(t.creed_tokens, row.token) as TokenRow | null;
  const github = decodeRow(t.creed_integrations, row.github) as IntegrationRow | null;
  return {
    personalCreedId: typeof row.personal_creed_id === "string" ? row.personal_creed_id : null,
    token: token ? resolveTokenRow(token) : null,
    githubIntegration: github ? resolveGitHubIntegrationRow(github) : null,
    versionControl: decodeRow(t.creed_version_control, row.version_control) as VersionControlRow | null,
    mcpClients: (decodeRows(t.creed_mcp_clients, row.mcp_clients) as McpClientRow[])
      .filter((entry) => entry.client_name.trim().toLowerCase() !== "mcp client")
      .map(hydrateMcpClient),
    sections: decodeRows(t.creed_sections, row.sections) as SectionRow[],
    proposals: decodeRows(t.creed_proposals, row.proposals) as ProposalRow[],
    activity: decodeRows(t.creed_activity, row.activity) as ActivityRow[],
    connections: decodeRows(t.creed_connections, row.connections) as ConnectionRow[],
    gettingStarted: toGettingStarted(row.getting_started),
  };
}

// Reads run as the viewer, so rowScope applies to every member-readable table.
// The team GitHub connection and version control have no viewer policy; as
// before, only owners and admins get them back.
export async function readCompanyStrapRows(userId: string, creedId: string): Promise<CompanyStrapRows> {
  const client = viewerContext(getDatabase(), { userId });
  const t = tables;
  const scope = (table: PgTable) => rowScope(client, table, "select");
  const members = t.creed_members;
  const manager = sql`exists (select 1 from public.creed_members manager where manager.creed_id = ${creedId} and manager.user_id = ${userId} and manager.role in ('owner', 'admin'))`;
  const row = await readStrapStatement(client, sql`
    select
      (select ${members.role} from ${members} where ${scope(members)} and ${members.creed_id} = ${creedId} and ${members.user_id} = ${userId}) as role,
      ${jsonRow(t.creeds, sql`${scope(t.creeds)} and ${t.creeds.id} = ${creedId}`, ["name", "company_email", "avatar_url"])} as creed,
      ${jsonRows(t.creed_sections, { where: sql`${scope(t.creed_sections)} and ${t.creed_sections.creed_id} = ${creedId} and ${t.creed_sections.deleted_at} is null`, orderBy: asc(t.creed_sections.position) })} as sections,
      ${jsonRows(t.creed_proposals, { where: sql`${scope(t.creed_proposals)} and ${t.creed_proposals.creed_id} = ${creedId}`, orderBy: desc(t.creed_proposals.created_at), limit: 500 })} as proposals,
      ${jsonRows(t.creed_activity, { where: sql`${scope(t.creed_activity)} and ${t.creed_activity.creed_id} = ${creedId}`, orderBy: desc(t.creed_activity.created_at), limit: 500 })} as activity,
      (select coalesce(json_agg(json_build_object(
          'user_id', ${members.user_id},
          'role', ${members.role},
          'user', (select ${rowJson(users, MEMBER_USER_KEYS)} from ${users} where ${users.id} = ${members.user_id} and ${userScope(client)})
        ) order by ${members.created_at}, ${members.user_id}), '[]'::json)
        from ${members} where ${scope(members)} and ${members.creed_id} = ${creedId}) as members,
      ${jsonRows(t.creed_member_section_permissions, { where: sql`${scope(t.creed_member_section_permissions)} and ${t.creed_member_section_permissions.creed_id} = ${creedId} and ${t.creed_member_section_permissions.user_id} = ${userId}`, orderBy: asc(t.creed_member_section_permissions.section_id), keys: ["section_id", "permission"] })} as overrides,
      ${jsonRows(t.creed_invites, { where: sql`${scope(t.creed_invites)} and ${t.creed_invites.creed_id} = ${creedId} and ${t.creed_invites.status} = 'pending'`, orderBy: asc(t.creed_invites.created_at), keys: ["id", "email", "role"] })} as invites,
      ${jsonRows(t.creed_connections, { where: sql`${scope(t.creed_connections)} and ${t.creed_connections.creed_id} = ${creedId}`, orderBy: desc(t.creed_connections.updated_at) })} as connections,
      ${jsonRows(t.creed_mcp_clients, { where: sql`${scope(t.creed_mcp_clients)} and ${t.creed_mcp_clients.creed_id} = ${creedId}`, orderBy: desc(t.creed_mcp_clients.last_seen_at) })} as mcp_clients,
      ${jsonRows(t.creed_member_agent_permissions, { where: sql`${scope(t.creed_member_agent_permissions)} and ${t.creed_member_agent_permissions.creed_id} = ${creedId} and ${t.creed_member_agent_permissions.user_id} = ${userId}`, orderBy: asc(t.creed_member_agent_permissions.section_id), keys: ["section_id", "permission"] })} as agent_permissions,
      ${jsonRow(t.creed_company_github_integration, sql`${t.creed_company_github_integration.creed_id} = ${creedId} and ${manager}`, ["status", "provider_account_id", "provider_login"])} as github,
      ${jsonRow(t.creed_company_version_control, sql`${t.creed_company_version_control.creed_id} = ${creedId} and ${manager}`)} as version_control,
      ${gettingStartedJson(client, userId)} as getting_started
  `);

  const memberRows = Array.isArray(row.members) ? (row.members as Array<{ user_id: string; role: StrapRole; user: unknown }>) : [];
  return {
    role: typeof row.role === "string" ? (row.role as StrapRole) : null,
    creed: decodeRow(t.creeds, row.creed) as CompanyStrapRows["creed"],
    sections: decodeRows(t.creed_sections, row.sections) as SectionRow[],
    proposals: decodeRows(t.creed_proposals, row.proposals) as ProposalRow[],
    activity: decodeRows(t.creed_activity, row.activity) as ActivityRow[],
    members: memberRows.map((member) => ({ user_id: member.user_id, role: member.role, user: decodeRow(users, member.user) as User | null })),
    overrides: decodeRows(t.creed_member_section_permissions, row.overrides) as CompanyStrapRows["overrides"],
    invites: decodeRows(t.creed_invites, row.invites) as CompanyStrapRows["invites"],
    connections: decodeRows(t.creed_connections, row.connections) as ConnectionRow[],
    mcpClients: decodeRows(t.creed_mcp_clients, row.mcp_clients) as McpClientRow[],
    agentPermissions: decodeRows(t.creed_member_agent_permissions, row.agent_permissions) as CompanyStrapRows["agentPermissions"],
    githubIntegration: decodeRow(t.creed_company_github_integration, row.github) as CompanyStrapRows["githubIntegration"],
    versionControl: decodeRow(t.creed_company_version_control, row.version_control) as VersionControlRow | null,
    gettingStarted: toGettingStarted(row.getting_started),
  };
}
