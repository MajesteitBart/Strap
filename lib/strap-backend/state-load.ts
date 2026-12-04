// Builds the StrapState the app loads for personal and Company Straps.

import type { User } from "@/lib/auth/user";
import { AccessDeniedError } from "@/lib/authz/viewer";
import type { DatabaseContext } from "@/lib/db/context";
import { isGitHubOAuthAppConfigured } from "@/lib/github";
import {
  initialOnboardingState,
  initialStrapState,
  normalizeLegacySectionId,
  type AgentPermission,
  type CompanyContext,
  type McpClient,
  type StrapMemberSummary,
  type StrapState,
  type StrapSwitcherItem,
} from "@/lib/strap-data";
import type { StrapSummary } from "@/lib/strap-membership";
import { getPersonalStrapId } from "@/lib/strap-membership";
import { resolveSectionPermission, type StrapRole } from "@/lib/strap-permissions";
import { cache } from "react";
import type {
  TokenRow,
  IntegrationRow,
  VersionControlRow,
  PersistResult,
  SectionRow,
} from "./types";
import {
  getUserName,
  getAvatarInitials,
  getAvatarUrl,
  toRelativeTime,
  enrichCreedSwitcherItems,
} from "./helpers";
import { ensureTokenRow } from "./tokens";
import { buildIntegrationSettings, buildVersionControlSettings } from "./github-integration";
import {
  buildConnectionDefinitions,
  buildReadUrl,
  buildMcpUrl,
  deriveMcpStatus,
  hydrateMcpClient,
} from "./connections";
import {
  hydrateSection,
  hydrateProposal,
  hydrateActivityEntries,
  isNoopActivityEntry,
} from "./hydrate";
import { readPersonalStrapRows, readCompanyStrapRows } from "./state-rows";
import "server-only";

export function createBlankCreedState(
  user: User,
  tokenRow?: Pick<
    TokenRow,
    "read_token" | "proposal_token" | "direct_edit_token" | "require_approval"
  >,
  mcpClients: McpClient[] = [],
  githubIntegration?: IntegrationRow | null,
  versionControl?: VersionControlRow | null,
  options?: { ignoreLinkedGitHubIdentity?: boolean },
): StrapState {
  const name = getUserName(user);
  const avatarInitials = getAvatarInitials(name);
  const avatarUrl = getAvatarUrl(user);
  const readToken = tokenRow?.read_token ?? "";
  const proposalToken = tokenRow?.proposal_token ?? "";
  const directEditToken = tokenRow?.direct_edit_token ?? "";
  const { definitions } = buildConnectionDefinitions();

  return {
    ...initialStrapState,
    user: {
      name,
      handle: user.email ? `@${user.email.split("@")[0]}` : "@you",
      avatarInitials,
      avatarUrl,
      email: user.email ?? "",
    },
    readUrl: buildReadUrl(),
    readToken,
    writeToken: proposalToken,
    directEditToken,
    mcpUrl: buildMcpUrl(),
    ...deriveMcpStatus(mcpClients),
    mcpClients,
    sections: [],
    proposals: [],
    activity: [],
    settings: {
      requireApproval: tokenRow?.require_approval ?? true,
      integrations: buildIntegrationSettings(user, githubIntegration, {
        ignoreLinkedIdentity: options?.ignoreLinkedGitHubIdentity ?? false,
      }),
      versionControl: buildVersionControlSettings(versionControl),
    },
    connections: definitions.map((connection) => ({
      ...connection,
      status: "not-connected",
      lastUsed: undefined,
    })),
    onboarding: initialOnboardingState,
    sectionRevisions: {},
  };
}

/**
 * Cheap "has this user been through onboarding?" probe used by
 * `app/page.tsx` and the (strap-app) layout to decide between `/file`
 * (already onboarded) and `/onboarding` (fresh user).
 *
 * The signal is the personal `creeds` row itself: the only thing that
 * creates one is the onboarding claim step (`/api/app/claim` via
 * `ensurePersonalCreedId`). Deliberately NOT a section-count probe - a
 * user who deletes or archives every section still has a Strap and must
 * not be bounced back into first-run onboarding.
 */
export async function hasPersistedCreed(
  client: DatabaseContext,
  userId: string,
): Promise<boolean> {
  const db = client;
  const creedId = await getPersonalStrapId(db, userId);
  return creedId !== null;
}

export const loadCreedState = cache(
  async (
    client: DatabaseContext,
    user: User,
    options?: { proposalLimit?: number; activityLimit?: number },
  ): Promise<PersistResult> => {
    return loadCreedStateImpl(client, user, options);
  },
);

async function loadCreedStateImpl(
  client: DatabaseContext,
  user: User,
  options?: { proposalLimit?: number; activityLimit?: number },
): Promise<PersistResult> {
  const db = client;
  const rows = await readPersonalStrapRows(db, user.id, {
    proposals: options?.proposalLimit ?? 500,
    activity: options?.activityLimit ?? 500,
  });
  const { personalCreedId, githubIntegration, versionControl, mcpClients, gettingStarted } = rows;
  // Creates or upgrades the agent tokens when the row is missing or legacy.
  const tokenRow = await ensureTokenRow(db, user.id, rows.token);

  if (!personalCreedId) {
    return {
      state: {
        ...createBlankCreedState(
          user,
          tokenRow,
          mcpClients,
          githubIntegration,
          versionControl,
          { ignoreLinkedGitHubIdentity: true },
        ),
        gettingStarted,
      },
      hasPersistedCreed: false,
    };
  }

  const sectionRows = rows.sections;

  // No early return when the section list is empty: a creed row with zero
  // sections is a real, onboarded Strap whose sections were all deleted or
  // archived. It must load (and keep persisting) as an empty file, not fall
  // back to the blank pre-onboarding state - that disabled autosave and let
  // the routing gates bounce the user back into first-run onboarding.
  const readToken = tokenRow.read_token ?? "";
  const proposalToken = tokenRow.proposal_token ?? "";
  const directEditToken = tokenRow.direct_edit_token ?? "";
  const { definitions } = buildConnectionDefinitions();

  const connectionMap = new Map(
    rows.connections.map((row) => [
      row.connection_id,
      row,
    ]),
  );

  const baseState = createBlankCreedState(
    user,
    tokenRow,
    mcpClients,
    githubIntegration,
    versionControl,
    { ignoreLinkedGitHubIdentity: true },
  );

  // The relative "Saved Xm ago" label starts from the most recent section
  // edit, so a fresh page load reflects when the file actually last changed
  // rather than always reading "just now".
  const editTimes = sectionRows
    .map((row) => Date.parse(row.last_edited_at ?? row.updated_at))
    .filter((ts) => !Number.isNaN(ts));
  const lastSavedAt = editTimes.length ? Math.max(...editTimes) : null;

  return {
    state: {
      ...baseState,
      lastSavedAt,
      readUrl: buildReadUrl(),
      readToken,
      writeToken: proposalToken,
      directEditToken,
      mcpUrl: buildMcpUrl(),
      ...deriveMcpStatus(mcpClients),
      mcpClients,
      sections: sectionRows.map(hydrateSection),
      proposals: rows.proposals.map(hydrateProposal),
      activity: hydrateActivityEntries(rows.activity, sectionRows).filter((entry) => !isNoopActivityEntry(entry)),
      settings: {
        requireApproval: tokenRow.require_approval,
        integrations: buildIntegrationSettings(
          user,
          githubIntegration,
          {
            ignoreLinkedIdentity: true,
          },
        ),
        versionControl: buildVersionControlSettings(versionControl),
      },
      connections: definitions.map((definition) => {
        const row = connectionMap.get(definition.id);

        return {
          ...definition,
          status: row?.status ?? "not-connected",
          lastUsed: toRelativeTime(row?.last_seen_at) ?? undefined,
        };
      }),
      sectionRevisions: Object.fromEntries(
        sectionRows.map((row) => [
          normalizeLegacySectionId(row.section_id),
          row.revision,
        ]),
      ),
      gettingStarted,
    },
    hasPersistedCreed: true,
  };
}

// ── Company / active-Strap loading ──────────────────────────────────────────

// The entry point the UI uses to load "the Strap the user is currently in".
// Personal Straps go through the untouched loadStrapState (byte-identical
// behaviour); company Creeds go through loadCompanyCreedState (admin client,
// membership + permission filtered). The switcher list is attached to both.
// `active` comes from resolveActiveCreed (cookie + membership validated); pass
// null for a brand-new user with no Strap yet.
export async function loadActiveCreedState(
  client: DatabaseContext,
  user: User,
  active: {
    creedId: string;
    role: StrapRole;
    creeds: StrapSummary[];
  } | null,
): Promise<PersistResult> {
  const creeds = enrichCreedSwitcherItems(active?.creeds ?? [], user);
  const activeEntry = active
    ? (creeds.find((c) => c.id === active.creedId) ?? null)
    : null;

  if (active && activeEntry && activeEntry.type === "company") {
    return loadCompanyCreedState(
      user,
      active.creedId,
      active.role,
      creeds,
    );
  }

  const result = await loadCreedState(client, user);
  const personalId = creeds.find((c) => c.type === "personal")?.id;
  return {
    ...result,
    state: {
      ...result.state,
      creeds,
      creedId: personalId ?? result.state.creedId,
      creedType: "personal",
    },
  };
}

// Load a Company Strap's state via the service-role admin client, after the
// caller has validated membership (role passed in). Reads are filtered to what
// the member may see: Hidden sections (and their proposals/activity) are removed
// entirely. hasPersistedCreed is returned false so the personal full-state PUT
// autosave never fires in company mode - company writes go through the
// per-section API instead.
export async function loadCompanyCreedState(
  user: User,
  creedId: string,
  role: StrapRole,
  creeds: StrapSwitcherItem[],
): Promise<PersistResult> {
  const rows = await readCompanyStrapRows(user.id, creedId);
  if (!rows.role) throw new AccessDeniedError();
  role = rows.role;

  const creedName = rows.creed?.name ?? "Company";
  const companyEmail = rows.creed?.company_email ?? undefined;
  const companyAvatarUrl = rows.creed?.avatar_url ?? undefined;
  const allSectionRows = rows.sections;
  const overrideRows = rows.overrides;
  const inviteRows = rows.invites;

  const overrides = new Map<string, AgentPermission>(
    overrideRows.map((row) => [
      normalizeLegacySectionId(row.section_id),
      row.permission,
    ]),
  );

  // Filter sections to what this member may see; build the effective-permission
  // map. Owner/admin resolve to "direct" on everything (see all).
  const visibleSectionRows: SectionRow[] = [];
  const myPermissions: Record<string, AgentPermission> = {};
  for (const row of allSectionRows) {
    const id = normalizeLegacySectionId(row.section_id);
    const effective = resolveSectionPermission(role, overrides.get(id));
    if (effective === "hidden") continue;
    visibleSectionRows.push(row);
    myPermissions[id] = effective;
  }
  const visibleIds = new Set(
    visibleSectionRows.map((row) => normalizeLegacySectionId(row.section_id)),
  );

  // Roster with display names + real profile pictures. Built before proposals
  // so a manual (human) proposal can borrow its author's avatar.
  const members: StrapMemberSummary[] = rows.members.map((row) => {
    const memberUser = row.user;
    const name = memberUser ? getUserName(memberUser) : "Member";
    return {
      userId: row.user_id,
      name,
      email: memberUser?.email ?? "",
      avatarInitials: getAvatarInitials(name),
      avatarUrl: memberUser ? getAvatarUrl(memberUser) : undefined,
      role: row.role,
    };
  });
  const memberById = new Map(members.map((m) => [m.userId, m]));

  const proposals = rows.proposals
    .map((row) => {
      const base = hydrateProposal(row);
      // author_user_id is set only for a member's manual edit; agent proposals
      // leave it null. Tag human proposals so the UI shows the person's avatar,
      // and mark the viewer's own so they get edit/delete instead of approve.
      const authorId = row.author_user_id ?? null;
      if (!authorId) return base;
      const member = memberById.get(authorId);
      return {
        ...base,
        authorType: "user" as const,
        authorAvatarUrl: member?.avatarUrl,
        authorInitials:
          member?.avatarInitials ?? getAvatarInitials(base.agentName),
        mine: authorId === user.id,
      };
    })
    .filter(
      (p) => visibleIds.has(p.sectionId) || p.sectionId === "new-section",
    );
  // The sidebar is for content: edits, proposals, section lifecycle. Admin /
  // config events (access changes, role changes, membership, billing/BYOK) are
  // audit-log-only, so drop them here.
  const HIDDEN_ACTIVITY_KINDS = new Set([
    "permission",
    "role",
    "membership",
    "byok",
    "billing",
  ]);
  const activityRows = rows.activity.filter((row) => !HIDDEN_ACTIVITY_KINDS.has(row.event_kind ?? ""));
  const activity = hydrateActivityEntries(activityRows, visibleSectionRows)
    .map((entry, index) => {
      // A person's activity borrows their profile picture from the roster; an
      // agent keeps its glyph (resolved from the name in the UI).
      if (entry.actorType !== "user") return entry;
      const member = memberById.get(activityRows[index]?.actor_user_id ?? "");
      return {
        ...entry,
        avatarUrl: member?.avatarUrl,
        avatarInitials:
          member?.avatarInitials ?? getAvatarInitials(entry.actor),
      };
    })
    .filter((entry) => !entry.sectionId || visibleIds.has(entry.sectionId))
    .filter((entry) => !isNoopActivityEntry(entry));

  const company: CompanyContext = {
    creedId,
    creedName,
    avatarUrl: companyAvatarUrl,
    companyEmail,
    myRole: role,
    members,
    myPermissions,
    // Whether the shared "Creed" GitHub OAuth App is configured on this
    // deployment. Managers only need it to decide whether to offer "Connect".
    githubOAuthConfigured: isGitHubOAuthAppConfigured(),
    // Pending invites are a management view (owner/admin): each can be revoked.
    invites:
      role === "owner" || role === "admin"
        ? inviteRows.map((invite) => ({
            id: invite.id,
            email: invite.email,
            role: invite.role,
          }))
        : undefined,
  };

  const mcpClients = rows.mcpClients.map(hydrateMcpClient);
  const { definitions } = buildConnectionDefinitions();
  const connectionMap = new Map(
    rows.connections.map((row) => [row.connection_id, row]),
  );

  const editTimes = visibleSectionRows
    .map((row) => Date.parse(row.last_edited_at ?? row.updated_at))
    .filter((ts) => !Number.isNaN(ts));

  // The member's own agent ceilings, laid over the hydrated sections so the
  // settings Agent-edit-behaviour UI and MCP read the SAME per-member value.
  // The shared creed_sections.agent_permission column is meaningless for a
  // company file (it cannot vary per member), so it is ignored here.
  const myAgentPermissions = new Map<string, AgentPermission>(
    rows.agentPermissions.map((row) => [
      normalizeLegacySectionId(row.section_id),
      row.permission,
    ]),
  );

  // Version control targets the company file but is a manager tool: only
  // owner/admin see the config (and the file-screen push affordances it
  // enables); members get the blank not-configured shape.
  const companyVersionControlRow =
    role === "owner" || role === "admin"
      ? rows.versionControl
      : null;

  // The team GitHub connection status feeds settings.integrations.github so the
  // file-screen push affordances + the company Settings screen read one source.
  // It is the TEAM's connection, not the manager's personal one, so we ignore
  // the caller's linked GitHub identity when deriving status (createBlankCreedState
  // option below). Only provider_login + status are read downstream.
  const companyGithubIntegration = rows.githubIntegration;
  const githubRowForState: IntegrationRow | null = companyGithubIntegration
    ? ({
        user_id: user.id,
        provider: "github",
        status: companyGithubIntegration.status,
        provider_account_id: companyGithubIntegration.provider_account_id,
        provider_login: companyGithubIntegration.provider_login,
        access_token: null,
        refresh_token: null,
        encrypted_access_token: null,
        encrypted_refresh_token: null,
        token_expires_at: null,
        created_at: "",
        updated_at: "",
      } satisfies IntegrationRow)
    : null;

  const base = createBlankCreedState(
    user,
    undefined,
    [],
    githubRowForState,
    companyVersionControlRow,
    { ignoreLinkedGitHubIdentity: true },
  );
  return {
    state: {
      ...base,
      creedId,
      creedType: "company",
      creeds,
      company,
      lastSavedAt: editTimes.length ? Math.max(...editTimes) : null,
      // Company uses OAuth MCP; the legacy bearer tokens are personal-only.
      readUrl: "",
      readToken: "",
      writeToken: "",
      directEditToken: "",
      mcpUrl: buildMcpUrl(),
      ...deriveMcpStatus(mcpClients),
      mcpClients,
      sections: visibleSectionRows.map(hydrateSection).map((section) => {
        const agentPermission = myAgentPermissions.get(section.id) ?? "propose";
        return {
          ...section,
          agentPermission,
          agentWritable: agentPermission === "direct",
        };
      }),
      proposals,
      activity,
      connections: definitions.map((definition) => {
        const row = connectionMap.get(definition.id);
        return {
          ...definition,
          status: row?.status ?? "not-connected",
          lastUsed: toRelativeTime(row?.last_seen_at) ?? undefined,
        };
      }),
      sectionRevisions: Object.fromEntries(
        visibleSectionRows.map((row) => [
          normalizeLegacySectionId(row.section_id),
          row.revision,
        ]),
      ),
      gettingStarted: rows.gettingStarted,
    },
    hasPersistedCreed: false,
  };
}
