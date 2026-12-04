import assert from "node:assert/strict";
import * as nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as orm from "drizzle-orm";
import ts from "typescript";
import * as tables from "../../db/schema/application.ts";
import * as policies from "../../lib/authz/policies.ts";
import type { DatabaseContext } from "../../lib/db/context.ts";
import * as queries from "../../lib/db/query.ts";
import { checkRateLimit } from "../../lib/rate-limit.ts";
import { createTestDatabase, databaseTestsEnabled } from "./harness.ts";

// Runs the real modules with their server-only aliases resolved to test doubles.
function loadModule<T>(path: string, dependencies: Record<string, unknown>): T {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("require", "exports", outputText)((id: string) => {
    if (id === "server-only") return {};
    if (!(id in dependencies)) throw new Error(`Unexpected dependency: ${id}`);
    return dependencies[id];
  }, exports);
  return exports as T;
}

test("refresh tokens rotate only for the client they were issued to", { skip: !databaseTestsEnabled }, async (t) => {
  const { db, connection: sql, close } = await createTestDatabase();
  t.after(close);
  const previousKey = process.env.STRAP_ENCRYPTION_SECRET;
  process.env.STRAP_ENCRYPTION_SECRET = "oauth-refresh-test-key-with-at-least-32-characters";
  t.after(() => {
    if (previousKey === undefined) delete process.env.STRAP_ENCRYPTION_SECRET;
    else process.env.STRAP_ENCRYPTION_SECRET = previousKey;
  });

  const secretCrypto = loadModule<typeof import("../../lib/secret-crypto.ts")>("../../lib/secret-crypto.ts", { "node:crypto": nodeCrypto });
  const oauth = loadModule<typeof import("../../lib/oauth.ts")>("../../lib/oauth.ts", {
    "drizzle-orm": orm,
    "node:crypto": nodeCrypto,
    "@/db/schema/application": tables,
    "@/lib/authz/policies": policies,
    "@/lib/db/query": queries,
    "@/lib/db/service": { serviceContext: (purpose: string): DatabaseContext => ({ database: db, actor: { kind: "service", purpose } }) },
    "@/lib/observability": { log: { info: () => {}, warn: () => {}, error: () => {} } },
    "@/lib/secret-crypto": secretCrypto,
  });
  const tokenRoute = loadModule<typeof import("../../server/token/route.ts")>("../../server/token/route.ts", {
    "@/lib/env": { isDatabaseConfigured: () => true },
    "@/lib/oauth": oauth,
    "@/lib/oauth-device": {},
    "@/lib/rate-limit": { checkRateLimit },
  });

  const user = "63000000-0000-4000-8000-000000000001";
  await sql`insert into users(id,email,name) values (${user},'refresh@example.test','Refresh')`;
  await sql`insert into oauth_clients(client_id,client_name,redirect_uris) values
    ('owner-client','Owner',${["http://127.0.0.1/callback"]}),('other-client','Other',${["http://127.0.0.1/callback"]})`;

  const issued = await oauth.issueTokenPair({ clientId: "owner-client", userId: user, scope: "read propose", creedGrants: [] });
  const refreshRow = async (token: string) => (await sql`select revoked_at, refresh_expires_at from oauth_tokens where refresh_token_hash=${secretCrypto.hashSecret(token)}`)[0];

  await t.test("refresh tokens last 90 days and access tokens one hour", async () => {
    const row = await refreshRow(issued.refreshToken);
    const days = (new Date(row.refresh_expires_at).getTime() - Date.now()) / 86400000;
    assert.ok(days > 89.9 && days <= 90, `refresh window was ${days} days`);
    assert.equal(issued.accessExpiresInSeconds, 3600);
  });

  await t.test("another client cannot redeem or burn the token", async () => {
    assert.deepEqual(await oauth.rotateRefreshToken(issued.refreshToken, "other-client"), { error: "invalid_grant" });
    assert.deepEqual(await oauth.rotateRefreshToken(issued.refreshToken, ""), { error: "invalid_grant" });
    const response = await tokenRoute.POST(new Request("http://localhost/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: issued.refreshToken, client_id: "other-client" }),
    }));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_grant" });
    assert.equal((await refreshRow(issued.refreshToken)).revoked_at, null);
  });

  await t.test("the owning client rotates it once", async () => {
    const response = await tokenRoute.POST(new Request("http://localhost/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: issued.refreshToken, client_id: "owner-client" }),
    }));
    assert.equal(response.status, 200);
    const body = await response.json() as { refresh_token: string; expires_in: number };
    assert.equal(body.expires_in, 3600);
    assert.notEqual(body.refresh_token, issued.refreshToken);
    assert.notEqual((await refreshRow(issued.refreshToken)).revoked_at, null);
    assert.deepEqual(await oauth.rotateRefreshToken(issued.refreshToken, "owner-client"), { error: "invalid_grant" });
    const rotated = await oauth.rotateRefreshToken(body.refresh_token, "owner-client");
    assert.ok("refreshToken" in rotated);
  });
});
