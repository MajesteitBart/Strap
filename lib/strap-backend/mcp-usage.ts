// Records which agents and MCP clients read a Strap.

import * as tables from "@/db/schema/application";
import type { CliAttributableAgentId } from "@/lib/agent-icon";
import { authorizeValues } from "@/lib/authz/policies";
import type { DatabaseContext } from "@/lib/db/context";
import { callProcedure } from "@/lib/db/procedures";
import { conflictSet, query } from "@/lib/db/query";
import { log } from "@/lib/observability";
import { getPersonalStrapId } from "@/lib/strap-membership";
import { assertNoError } from "./helpers";
import { normalizeIntegrationId, inferIntegrationId, normalizeMcpClientId } from "./connections";
import "server-only";

export async function recordConnectionUsage(
  client: DatabaseContext,
  userId: string,
  integrationId?: string | null,
  agentName?: string | null,
  observedVia: "read" | "proposal" = "read",
  creedId?: string | null,
) {
  const db = client;
  const targetCreedId = creedId ?? (await getPersonalStrapId(db, userId));
  if (!targetCreedId) {
    throw new Error("Could not resolve Strap for connection usage.");
  }
  const connectionId = normalizeIntegrationId(
    integrationId ?? inferIntegrationId(agentName),
  );
  const now = new Date().toISOString();

  const { error } = await query(db, tables.creed_connections, "insert", async (database, scope) => {
    const values = {
      creed_id: targetCreedId,
      user_id: userId,
      connection_id: connectionId,
      status: "connected",
      last_seen_at: now,
      last_agent_name: agentName ?? null,
      observed_via: observedVia,
      created_at: now,
      updated_at: now,
    } as typeof tables.creed_connections.$inferInsert;
    await authorizeValues(db, tables.creed_connections, "insert", values);
    return database.insert(tables.creed_connections).values(values).onConflictDoUpdate({ target: [tables.creed_connections.creed_id, tables.creed_connections.connection_id], set: conflictSet(tables.creed_connections, values), setWhere: scope });
  });

  assertNoError(error, "Could not record Strap connection usage.");
}

// Records that an MCP client read the user's Strap: bumps the per-agent roster
// (creed_mcp_clients) and the daily read rollup. The overall "connected / last
// seen" status shown in the UI is derived from this roster, so there is no
// separate credential row to touch.
export async function recordMcpClientUsage(
  client: DatabaseContext,
  userId: string,
  clientName?: string | null,
  creedId?: string | null,
) {
  const db = client;
  const targetCreedId = creedId ?? (await getPersonalStrapId(db, userId));
  if (!targetCreedId) {
    throw new Error("Could not resolve Strap for MCP usage.");
  }
  const now = new Date().toISOString();
  const normalizedClientName = clientName?.trim() || null;
  const hasSpecificClientName =
    normalizedClientName !== null &&
    normalizedClientName.toLowerCase() !== "mcp client";

  if (hasSpecificClientName) {
    const clientId = normalizeMcpClientId(normalizedClientName);
    const { error: clientError } = await query(db, tables.creed_mcp_clients, "insert", async (database, scope) => {
    const values = {
        creed_id: targetCreedId,
        user_id: userId,
        client_id: clientId,
        client_name: normalizedClientName,
        last_seen_at: now,
        // Omit created_at so the column default seeds it on first insert and a
        // later read never resets first-seen (onConflict would overwrite it).
        updated_at: now,
      } as typeof tables.creed_mcp_clients.$inferInsert;
    await authorizeValues(db, tables.creed_mcp_clients, "insert", values);
    return database.insert(tables.creed_mcp_clients).values(values).onConflictDoUpdate({ target: [tables.creed_mcp_clients.creed_id, tables.creed_mcp_clients.client_id], set: conflictSet(tables.creed_mcp_clients, values), setWhere: scope });
  });

    assertNoError(clientError, "Could not record MCP client usage.");

    // Bump the per-agent daily read rollup that powers the MCP health
    // dashboard. Best-effort: a failed counter must never break a read.

    const { error: readEventError } = await callProcedure(db,
      "increment_mcp_read_for_creed",
      {
        p_creed_id: targetCreedId,
        p_reader_user_id: userId,
        p_client_id: clientId,
        p_day: now.slice(0, 10),
      },
    );
    if (readEventError) {
      log.warn("Could not record MCP read event", {
        message: readEventError.message,
      });
    }
  }

  await recordConnectionUsage(
    db,
    userId,
    "mcp",
    hasSpecificClientName ? normalizedClientName : null,
    "read",
    targetCreedId,
  );
}

export async function recordCliAgentUsage(
  client: DatabaseContext,
  userId: string,
  tokenId: string,
  agentIcon: CliAttributableAgentId,
  creedId: string,
) {
  const db = client;
  const now = new Date().toISOString();
  const { error } = await query(db, tables.creed_mcp_clients, "insert", async (database, scope) => {
    const values = {
      creed_id: creedId,
      user_id: userId,
      client_id: `cli-${tokenId}-${agentIcon}`,
      client_name: `Strap CLI via ${agentIcon}`,
      last_seen_at: now,
      updated_at: now,
    } as typeof tables.creed_mcp_clients.$inferInsert;
    await authorizeValues(db, tables.creed_mcp_clients, "insert", values);
    return database.insert(tables.creed_mcp_clients).values(values).onConflictDoUpdate({ target: [tables.creed_mcp_clients.creed_id, tables.creed_mcp_clients.client_id], set: conflictSet(tables.creed_mcp_clients, values), setWhere: scope });
  });
  assertNoError(error, "Could not record CLI agent usage.");
}
