// Resolves an MCP bearer credential to its user and profile grants, and loads
// the Strap state that credential may reach.

import * as tables from "@/db/schema/application";
import type { DatabaseContext } from "@/lib/db/context";
import { query } from "@/lib/db/query";
import { resolveHeadlessAccessKey } from "@/lib/headless-access";
import { isHeadlessKey } from "@/lib/headless-access-shared";
import { findOAuthAccessToken, type StrapGrant, type StrapGrantMode } from "@/lib/oauth";
import type { VaultCallerGrant } from "@/lib/vault-tools";
import {
  createBlankStrapState,
  getAvatarInitials,
  loadCompanyStrapState,
  loadStrapState,
} from "@/lib/strap-backend";
import type { AgentPermission, StrapState, StrapSwitcherItem } from "@/lib/strap-data";
import { permissionToWritable } from "@/lib/strap-data";
import { getStrapRole, listUserStraps } from "@/lib/strap-membership";
import { minPermission, resolveSectionPermission } from "@/lib/strap-permissions";
import { and, eq } from "drizzle-orm";
import type { JsonRpcRequest, McpToolCallParams } from "./protocol";

type McpCredentialGrant = {
  userId: string;
  credentialId: string;
  credentialType: "oauth" | "api-key";
  clientName: string | null;
  creedGrants: StrapGrant[];
  allowLegacyPersonalFallback: boolean;
  // Headless keys only. OAuth credentials never carry Vault grants.
  vaultGrant: VaultCallerGrant | null;
};

export function getBearerToken(request: Request) {
  const authHeader = request.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return null;
  }

  return authHeader.slice(7).trim();
}

export async function resolveMcpCredential(bearer: string): Promise<McpCredentialGrant | null> {
  if (isHeadlessKey(bearer)) {
    const key = await resolveHeadlessAccessKey(bearer);
    if (!key) return null;
    return {
      userId: key.userId,
      credentialId: key.keyId,
      credentialType: "api-key",
      clientName: key.clientName,
      creedGrants: [{ creedId: key.creedId, mode: key.mode }],
      allowLegacyPersonalFallback: false,
      vaultGrant: { keyId: key.keyId, vaultItemIds: key.vaultItemIds, vaultFolderIds: key.vaultFolderIds },
    };
  }
  const oauth = await findOAuthAccessToken(bearer);
  if (!oauth) return null;
  return {
    userId: oauth.userId,
    credentialId: oauth.tokenId,
    credentialType: "oauth",
    clientName: oauth.clientName,
    creedGrants: oauth.creedGrants,
    allowLegacyPersonalFallback: oauth.allowLegacyPersonalFallback,
    vaultGrant: null,
  };
}

export function credentialModeToPermission(mode: StrapGrantMode): AgentPermission {
  return mode === "proposal-only" ? "propose" : mode;
}

function applyCredentialMode(state: StrapState, mode: StrapGrantMode): StrapState {
  const ceiling = credentialModeToPermission(mode);
  return {
    ...state,
    writeToken: mode === "read-only" ? "" : state.writeToken,
    directEditToken: mode === "direct" ? state.directEditToken : "",
    settings: {
      ...state.settings,
      requireApproval: state.settings.requireApproval || mode !== "direct",
    },
    sections: state.sections.map((section) => {
      const effective = minPermission(section.agentPermission, ceiling);
      return {
        ...section,
        agentPermission: effective,
        agentWritable: permissionToWritable(effective),
      };
    }),
  };
}

// Resolve which Strap a request batch targets and load its state. Personal
// Straps go through the untouched loadStrapState; Company Straps (only ones the
// user is a member of AND the token was granted) load with each section's agent
// permission clamped to the member's effective ceiling. The target is taken from
// the first tool call's `creed` arg (id or name, case-insensitive); absent, it
// defaults to the Personal Strap. Returns the state + the switcher list (for
// list_creeds).
export async function resolveMcpState(
  admin: DatabaseContext,
  user: { id: string } & Record<string, unknown>,
  credential: McpCredentialGrant,
  requests: JsonRpcRequest[]
): Promise<{
  state: StrapState;
  creeds: Awaited<ReturnType<typeof listUserStraps>>;
  credentialMode: StrapGrantMode;
}> {
  const allCreeds = await listUserStraps(admin, user.id);
  const personal = allCreeds.find((c) => c.type === "personal");

  // New credentials carry explicit grants. Only an OAuth token positively
  // identified as pre-grant legacy may use the historical personal fallback.
  // If explicit grants become inaccessible, keep the state empty instead of
  // silently widening to the user's Personal Strap.
  const grantedIds = new Set(credential.creedGrants.map((grant) => grant.creedId));
  let creeds = grantedIds.size > 0 ? allCreeds.filter((c) => grantedIds.has(c.id)) : [];
  if (creeds.length === 0 && credential.allowLegacyPersonalFallback && personal) {
    creeds = [personal];
  }
  const switcherCreeds: StrapSwitcherItem[] = creeds.map((creed) => ({
    ...creed,
    avatarInitials: getAvatarInitials(creed.name),
    avatarUrl: creed.avatarUrl,
  }));

  // The Strap named on the first tool call that carries a `creed` arg.
  let requested: string | null = null;
  for (const req of requests) {
    if (req.method === "tools/call") {
      const a = (req.params as McpToolCallParams | undefined)?.arguments ?? {};
      const c = a.strap ?? a.creed;
      if (typeof c === "string" && c.trim()) {
        requested = c.trim();
        break;
      }
    }
  }

  let target = creeds.find((c) => c.type === "personal") ?? creeds[0];
  if (requested) {
    // Only Straps this token was granted are addressable; a `creed` arg naming a
    // non-granted Strap is ignored and the default (granted) target stands.
    const match = creeds.find(
      (c) => c.id === requested || c.name.toLowerCase() === requested!.toLowerCase()
    );
    if (match) target = match;
  }

  const targetMode = target
    ? credential.creedGrants.find((grant) => grant.creedId === target.id)?.mode ?? "direct"
    : "read-only";

  // An empty, write-less state (no section content, no write/direct tokens) for
  // the cases where the token has no Strap it may currently load. Reads return
  // nothing and every write tool fails auth (empty tokens), so it never exposes
  // a Strap the token was not granted.
  const emptyState = (): {
    state: StrapState;
    creeds: typeof creeds;
    credentialMode: StrapGrantMode;
  } => ({
    state: { ...createBlankStrapState(user as never), creeds: switcherCreeds },
    creeds,
    credentialMode: "read-only",
  });

  if (target && target.type === "company") {
    const role = await getStrapRole(admin, user.id, target.id);
    if (role) {
      const result = await loadCompanyStrapState(
        user as never,
        target.id,
        role,
        switcherCreeds,
      );
      // The agent's reach on each section is the lower of two ceilings: what the
      // owner/admin allow the member (creed_member_section_permissions, resolved
      // to Direct for owner/admin) and what the member allows their own agent
      // (already on section.agentPermission). Clamp here - the agent-permission
      // table is stored unclamped - so tool listing, write policy, and the write
      // path all see the true effective permission. Hidden sections drop out.
      const overrides = new Map<string, AgentPermission>();
      if (role === "member") {
        const { data: overrideRows } = (await query(admin, tables.creed_member_section_permissions, "select", (database, scope) => database.select({ section_id: tables.creed_member_section_permissions.section_id, permission: tables.creed_member_section_permissions.permission }).from(tables.creed_member_section_permissions).where(and(scope, eq(tables.creed_member_section_permissions.creed_id, target.id), eq(tables.creed_member_section_permissions.user_id, user.id))))) as {
          data: Array<{ section_id: string; permission: AgentPermission }> | null;
        };
        for (const row of overrideRows ?? []) overrides.set(row.section_id, row.permission);
      }
      const state: StrapState = {
        ...result.state,
        sections: result.state.sections
          .map((s) => {
            const ceiling = resolveSectionPermission(role, overrides.get(s.id));
            const effective = minPermission(ceiling, s.agentPermission);
            return {
              ...s,
              agentPermission: effective,
              agentWritable: permissionToWritable(effective),
            };
          })
          .filter((s) => s.agentPermission !== "hidden"),
      };
      return { state: applyCredentialMode(state, targetMode), creeds, credentialMode: targetMode };
    }
    // Company target but membership was revoked between listing the Straps and
    // this role check (a remove-member request interleaving with this MCP
    // batch). Do NOT fall through to the personal loader: this token was granted
    // only the Company Strap, so return an empty state rather than expose the
    // owner's Personal Strap.
    return emptyState();
  }

  // Personal (default): only when the token actually holds a personal grant.
  // Otherwise (e.g. a company-only token whose sole granted Strap just resolved
  // away) return the empty state instead of leaking the owner's Personal Strap.
  const personalGranted = personal && creeds.some((c) => c.id === personal.id);
  if (!personalGranted) {
    return emptyState();
  }

  const { state } = await loadStrapState(admin as never, user as never, {
    proposalLimit: 100,
    activityLimit: 100,
  });
  return {
    state: applyCredentialMode({
      ...state,
      creeds: switcherCreeds,
      creedType: "personal",
      creedId: personal?.id,
    }, targetMode),
    creeds,
    credentialMode: targetMode,
  };
}
