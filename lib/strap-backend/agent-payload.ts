// The legacy token-authenticated agent read payload.

import type { DatabaseContext } from "@/lib/db/context";
import { findUser } from "@/lib/db/repositories/users";
import { getSiteUrl } from "@/lib/env";
import { buildAgentReadPayload } from "@/lib/strap-data";
import { findUserIdByReadToken } from "./tokens";
import { buildProposalUrl, buildDirectEditUrl } from "./connections";
import { loadCreedState } from "./state-load";
import { recordConnectionUsage } from "./mcp-usage";
import "server-only";

export async function buildAgentPayloadForToken(
  client: DatabaseContext,
  token: string,
  integrationId?: string | null,
) {
  const db = client;
  const userId = await findUserIdByReadToken(db, token);
  if (!userId) {
    return null;
  }


  const { data: userData, error: userError } =
    await findUser(db, userId);

  if (userError || !userData?.user) {
    throw new Error(userError?.message || "Could not load token owner.");
  }

  const { state } = await loadCreedState(db, userData.user);
  await recordConnectionUsage(
    db,
    userId,
    integrationId,
    integrationId ?? "Custom Agent",
    "read",
  );

  return {
    userId,
    state,
    payload: buildAgentReadPayload(state, {
      proposalUrl: buildProposalUrl(),
      directEditUrl: buildDirectEditUrl(),
      docsUrl: `${getSiteUrl()}/docs`,
    }),
  };
}
