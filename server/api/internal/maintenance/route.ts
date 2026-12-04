import { authorizeMaintenance } from "@/lib/authz/maintenance";
import { getDatabase } from "@/lib/db/client";
import { pruneActivity, pruneExpiredAuthorizations, pruneStaleOAuthClients } from "@/lib/db/repositories/maintenance";
import { log } from "@/lib/observability";
export async function POST(request: Request) {
  if (!authorizeMaintenance(request.headers.get("authorization"), process.env.STRAP_MAINTENANCE_SECRET)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const deleted = await pruneActivity(getDatabase());
  const expired = await pruneExpiredAuthorizations(getDatabase());
  // Runs after expired codes and device requests are gone, so clients that
  // only ever started an authorization become eligible.
  const staleOAuthClients = await pruneStaleOAuthClients(getDatabase());
  log.info("maintenance_completed", { deleted, ...expired, staleOAuthClients });
  return Response.json({ ok: true, deleted, expired, staleOAuthClients }, { headers: { "Cache-Control": "no-store" } });
}
