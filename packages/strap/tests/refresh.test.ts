import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { CredentialSession } from "../src/auth/session.js";
import { needsRefresh, readStoredTokens } from "../src/auth/tokens.js";
import { credentialsPath } from "../src/config/paths.js";
import { loadCredential, saveCredential } from "../src/config/store.js";
import { SignInRequiredError } from "../src/errors.js";
import { type FakeStrap, startFakeStrap, useTemporaryConfig } from "./helpers/fake-strap.js";

const execFileAsync = promisify(execFile);
const workerPath = fileURLToPath(new URL("./fixtures/refresh-worker.js", import.meta.url));

/** Stores a token pair the fake server knows, expiring `expiresInSeconds` from now. */
async function seedSession(strap: FakeStrap, expiresInSeconds: number | undefined) {
  const pair = strap.issue();
  const now = Math.floor(Date.now() / 1000);
  await saveCredential(strap.mcpUrl, {
    clientInformation: { client_id: pair.clientId, redirect_uris: ["http://127.0.0.1/oauth/callback"] },
    tokens: {
      access_token: pair.accessToken,
      token_type: "Bearer",
      refresh_token: pair.refreshToken,
      ...(expiresInSeconds === undefined ? {} : { expires_at: now + expiresInSeconds, obtained_at: now - 3000 }),
    },
  });
  return pair;
}

async function storedTokens(serverUrl: string) {
  return readStoredTokens((await loadCredential(serverUrl)).tokens);
}

async function mcpRequest(session: CredentialSession, strap: FakeStrap): Promise<Response> {
  return session.fetch(strap.mcpUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

test("refreshes a token inside the skew window and stores issuer, obtained_at and expires_at", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const seeded = await seedSession(strap, 30);

  const token = await new CredentialSession(strap.mcpUrl).accessToken();

  assert.notEqual(token, seeded.accessToken);
  assert.equal(strap.counts.refresh, 1);
  const stored = await storedTokens(strap.mcpUrl);
  assert.equal(stored?.access_token, token);
  assert.notEqual(stored?.refresh_token, seeded.refreshToken);
  assert.equal(stored?.issuer, strap.origin);
  assert.equal(typeof stored?.obtained_at, "number");
  assert.equal(stored?.expires_at, (stored?.obtained_at ?? 0) + 3600);
  assert.equal(strap.isAccessTokenLive(seeded.accessToken), false);
});

test("uses a valid token without contacting the token endpoint", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const seeded = await seedSession(strap, 1800);
  assert.equal(await new CredentialSession(strap.mcpUrl).accessToken(), seeded.accessToken);
  assert.equal(strap.counts.refresh, 0);
});

test("refreshes tokens saved without an expiry once, then knows the expiry", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  await seedSession(strap, undefined);
  const session = new CredentialSession(strap.mcpUrl);
  const first = await session.accessToken();
  const second = await session.accessToken();
  assert.equal(first, second);
  assert.equal(strap.counts.refresh, 1);
  const stored = await storedTokens(strap.mcpUrl);
  assert.ok(stored && !needsRefresh(stored));
});

test("a second session waiting on the lock reuses the rotated token instead of spending the old refresh token", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context, { refreshDelayMs: 300 });
  await seedSession(strap, 10);

  // Separate sessions share nothing in memory, like separate agent processes.
  const [first, second] = await Promise.all([
    new CredentialSession(strap.mcpUrl).accessToken(),
    new CredentialSession(strap.mcpUrl).accessToken(),
  ]);

  assert.equal(strap.counts.refresh, 1);
  assert.equal(strap.counts.refreshRejected, 0);
  assert.equal(first, second);
  assert.equal((await storedTokens(strap.mcpUrl))?.access_token, first);
  assert.ok(first && strap.isAccessTokenLive(first));
});

test("concurrent CLI processes refresh exactly once and all end up with the same token", async (context: TestContext) => {
  const directory = await useTemporaryConfig(context);
  const strap = await startFakeStrap(context, { refreshDelayMs: 200 });
  await seedSession(strap, 5);

  const runs = await Promise.all(
    Array.from({ length: 4 }, () =>
      execFileAsync(process.execPath, [workerPath, strap.mcpUrl], {
        env: { ...process.env, STRAP_CONFIG_DIR: directory },
        timeout: 30_000,
      }),
    ),
  );

  const tokens = runs.map((run) => run.stdout.trim());
  assert.equal(strap.counts.refresh, 1, "only one process may spend the refresh token");
  assert.equal(strap.counts.refreshRejected, 0);
  assert.equal(new Set(tokens).size, 1);
  assert.ok(tokens[0] && strap.isAccessTokenLive(tokens[0]));
  assert.equal((await storedTokens(strap.mcpUrl))?.access_token, tokens[0]);
  const file = await readFile(credentialsPath(), "utf8");
  assert.equal(JSON.parse(file).version, 1);
});

test("after a 401 caused by another process's rotation, retries with the token on disk", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const seeded = await seedSession(strap, 1800);
  const agentA = new CredentialSession(strap.mcpUrl);
  assert.equal(await agentA.accessToken(), seeded.accessToken);

  // Agent B is told the token is bad and rotates it; the server revokes agent A's access token.
  const rotated = await new CredentialSession(strap.mcpUrl).recover(seeded.accessToken);
  assert.ok(rotated && rotated !== seeded.accessToken);
  assert.equal(strap.isAccessTokenLive(seeded.accessToken), false);

  const response = await mcpRequest(agentA, strap);
  assert.equal(response.status, 200);
  assert.equal(strap.counts.mcpUnauthorized, 1);
  assert.equal(strap.counts.refresh, 1, "agent A must reuse agent B's tokens, not refresh again");
  assert.equal(await agentA.accessToken(), rotated);
});

test("a rejected refresh token signs out locally and keeps the registered client", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const client = strap.issue().clientId;
  await saveCredential(strap.mcpUrl, {
    clientInformation: { client_id: client, redirect_uris: ["http://127.0.0.1/oauth/callback"] },
    tokens: { access_token: "revoked-access", token_type: "Bearer", refresh_token: "revoked-refresh", expires_at: 1 },
  });
  const session = new CredentialSession(strap.mcpUrl);

  assert.equal(await session.accessToken(), undefined);
  assert.equal(strap.counts.refreshRejected, 1);
  const stored = await loadCredential(strap.mcpUrl);
  assert.equal(stored.tokens, undefined);
  assert.equal(stored.clientInformation?.client_id, client);
  await assert.rejects(mcpRequest(session, strap), SignInRequiredError);
});

test("after invalid_grant, adopts tokens an older CLI wrote without the lock", async (context) => {
  await useTemporaryConfig(context);
  let fresh: { accessToken: string; refreshToken: string } | undefined;
  let client = "";
  const strap = await startFakeStrap(context, {
    // While this CLI's refresh is in flight, a CLI that ignores the lock rotates first.
    onRefresh: async () => {
      if (fresh) return;
      fresh = strap.issue(client);
      await saveCredential(strap.mcpUrl, {
        clientInformation: { client_id: client, redirect_uris: ["http://127.0.0.1/oauth/callback"] },
        tokens: {
          access_token: fresh.accessToken,
          token_type: "Bearer",
          refresh_token: fresh.refreshToken,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        },
      });
    },
  });
  client = strap.issue().clientId;
  await saveCredential(strap.mcpUrl, {
    clientInformation: { client_id: client, redirect_uris: ["http://127.0.0.1/oauth/callback"] },
    tokens: { access_token: "old-access", token_type: "Bearer", refresh_token: "already-rotated", expires_at: 1 },
  });

  const token = await new CredentialSession(strap.mcpUrl).accessToken();

  assert.equal(strap.counts.refreshRejected, 1);
  assert.equal(token, fresh?.accessToken);
  assert.equal((await storedTokens(strap.mcpUrl))?.refresh_token, fresh?.refreshToken);
});

test("keeps an unexpired token when the token endpoint is unreachable, and fails once it has expired", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const offlineTokenEndpoint = (url: string | URL, init?: RequestInit) =>
    String(url).endsWith("/token") ? Promise.reject(new TypeError("fetch failed")) : fetch(url, init);

  const seeded = await seedSession(strap, 30);
  assert.equal(await new CredentialSession(strap.mcpUrl, { fetchFn: offlineTokenEndpoint }).accessToken(), seeded.accessToken);

  await seedSession(strap, -5);
  await assert.rejects(
    new CredentialSession(strap.mcpUrl, { fetchFn: offlineTokenEndpoint }).accessToken(),
    /Could not refresh the Strap sign-in/,
  );
});

test("sends no Authorization header and raises SignInRequiredError when signed out", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const session = new CredentialSession(strap.mcpUrl);
  await assert.rejects(mcpRequest(session, strap), /Not signed in to Strap\. Run `strap login` or `strap login --device`\./);
  assert.equal(strap.counts.register, 0);
  assert.equal(strap.counts.refresh, 0);
});
