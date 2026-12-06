import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import {
  createHeadlessKey,
  digestCredential,
  isHeadlessKey,
  parseOptionalExpiry,
} from "../lib/headless-access-shared.ts";
import {
  capDeviceGrantMode,
  createDeviceUserCode,
  DEVICE_USER_CODE_ALPHABET,
  deviceGrantModesForScope,
  normalizeDeviceUserCode,
  normalizeOAuthScope,
} from "../lib/oauth-device-shared.ts";
import { isNoStorePath, netlifyHeadersFile, NO_STORE_CACHE_CONTROL } from "../lib/http/headers.ts";

// The MCP endpoint is split across server/mcp/*.ts; read the whole module set.
const mcpRoute = readdirSync(new URL("../server/mcp/", import.meta.url))
  .filter((name) => name.endsWith(".ts"))
  .sort()
  .map((name) => readFileSync(new URL(`../server/mcp/${name}`, import.meta.url), "utf8"))
  .join("\n");
const companySections = readFileSync(
  new URL("../lib/company-sections.ts", import.meta.url),
  "utf8",
);
const tokenRoute = readFileSync(new URL("../server/token/route.ts", import.meta.url), "utf8");
const oauthMetadata = readFileSync(
  new URL("../server/.well-known/oauth-authorization-server/route.ts", import.meta.url),
  "utf8",
);
const docsPage = readFileSync(
  new URL("../components/marketing/docs-page-view.tsx", import.meta.url),
  "utf8",
);

test("headless keys are prefixed, high entropy, and represented by a digest", () => {
  const first = createHeadlessKey();
  const second = createHeadlessKey();
  assert.equal(isHeadlessKey(first.key), true);
  assert.notEqual(first.key, second.key);
  assert.equal(first.hash, digestCredential(first.key));
  assert.equal(first.hash.length, 64);
  assert.equal(first.prefix.includes(first.key), false);
});

test("headless expiry accepts only bounded future timestamps", () => {
  assert.equal(parseOptionalExpiry(null), null);
  assert.equal(parseOptionalExpiry(new Date(Date.now() - 1_000).toISOString()), undefined);
  assert.equal(parseOptionalExpiry(new Date(Date.now() + 367 * 86_400_000).toISOString()), undefined);
  assert.match(parseOptionalExpiry(new Date(Date.now() + 86_400_000).toISOString()) ?? "", /^\d{4}-/);
});

test("device user codes meet the entropy and normalization contract", () => {
  assert.ok(DEVICE_USER_CODE_ALPHABET.length >= 20);
  const codes = new Set(Array.from({ length: 100 }, () => createDeviceUserCode()));
  assert.equal(codes.size, 100);
  for (const code of codes) {
    assert.match(code, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
    assert.equal(normalizeDeviceUserCode(code.toLowerCase()), code.replace("-", ""));
  }
  assert.equal(normalizeDeviceUserCode("IIII-OOOO"), null);
});

test("device scope keeps only supported unique values", () => {
  assert.equal(normalizeOAuthScope("read unknown propose read"), "read propose");
  assert.equal(normalizeOAuthScope(""), "read propose");
  assert.equal(normalizeOAuthScope("direct_edit"), "direct_edit");
});

test("device grants cannot exceed the client-requested OAuth scope", () => {
  assert.deepEqual(deviceGrantModesForScope("read"), ["read-only"]);
  assert.deepEqual(deviceGrantModesForScope("read propose"), ["read-only", "proposal-only"]);
  assert.deepEqual(deviceGrantModesForScope("read propose direct_edit"), [
    "read-only",
    "proposal-only",
    "direct",
  ]);
  assert.equal(capDeviceGrantMode("direct", "read"), "read-only");
  assert.equal(capDeviceGrantMode("direct", "read propose"), "proposal-only");
  assert.equal(capDeviceGrantMode("proposal-only", "read propose direct_edit"), "proposal-only");
});


test("MCP enforcement has no explicit-grant fallback and strips mutation tokens", () => {
  assert.match(mcpRoute, /credential\.allowLegacyPersonalFallback && personal/);
  assert.match(mcpRoute, /writeToken: mode === "read-only" \? "" : state\.writeToken/);
  assert.match(mcpRoute, /directEditToken: mode === "direct" \? state\.directEditToken : ""/);
  assert.match(mcpRoute, /identifier: digestCredential\(bearer\)/);
  assert.match(
    mcpRoute,
    // The request uses the credential re-resolved after the body was read.
    /credential\.credentialType === "oauth" && state\.creedId/,
  );
  assert.match(
    mcpRoute,
    /buildAgentReadPayload\(\{\s+\.\.\.state,[\s\S]*?writeToken: "",\s+directEditToken: "",/,
  );
});

test("credential ceilings govern advertised and executed writes", () => {
  assert.match(mcpRoute, /agentWritable: permissionToWritable\(effective\)/);
  assert.match(
    mcpRoute,
    /requireApproval: state\.settings\.requireApproval \|\| mode !== "direct"/,
  );
  assert.match(
    mcpRoute,
    /permissionCeiling: credentialModeToPermission\(credentialMode\)/,
  );
  assert.match(companySections, /permissionCeiling\?: AgentPermission/);
  assert.match(mcpRoute, /credentialMode === "read-only"/);
  assert.match(mcpRoute, /!MUTATION_TOOL_NAMES\.has\(tool\.name\)/);
  assert.match(companySections, /const createPermission = minPermission\(/);
  assert.match(
    companySections,
    /await effectivePermission\(creedId, user\.id, sectionId, role, true\),\s+permissionCeiling/,
  );
});

test("Vault and device approval pages receive private no-store caching headers", () => {
  for (const path of ["/device", "/device/verify", "/vault", "/vault/anything"]) {
    assert.equal(isNoStorePath(path), true, path);
  }
  // Prerendered shells come from the CDN, so the static header rules carry the same policy.
  const headersFile = netlifyHeadersFile({ isDev: false, enforceCsp: false });
  for (const pattern of ["/device", "/device/*", "/vault", "/vault/*"]) {
    assert.ok(headersFile.includes(`${pattern}\n  Cache-Control: ${NO_STORE_CACHE_CONTROL}`), pattern);
  }
});

test("OAuth discovery and token exchange advertise the RFC device grant", () => {
  assert.match(oauthMetadata, /device_authorization_endpoint: `\$\{site\}\/device\/authorize`/);
  assert.match(oauthMetadata, /urn:ietf:params:oauth:grant-type:device_code/);
  assert.match(tokenRoute, /pollDeviceAuthorization\(\{ deviceCode, clientId \}\)/);
  assert.match(tokenRoute, /creedGrants: \[\{ creedId: polled\.creedId, mode: polled\.mode \}\]/);
});

test("public docs distinguish agent access keys from Vault credentials", () => {
  assert.match(docsPage, /id: "keys-overview"/);
  assert.match(docsPage, /id: "agent-access-keys"/);
  assert.match(docsPage, /full token starts with strap_key_ and is shown only once/);
  assert.match(docsPage, /"read-only"/);
  assert.match(docsPage, /"proposal-only"/);
  assert.match(docsPage, /id: "vault-keys"/);
  assert.match(docsPage, /does not return the plaintext/);
  assert.match(docsPage, /hides a revealed value again after 30 seconds/);
  assert.match(docsPage, /only owners and admins can list, create, reveal, rotate, or delete secrets/);
  assert.match(docsPage, /not included in ordinary Strap reads, MCP responses, list responses, logs, or audit metadata/);
});

test("MCP discovery presents Strap while accepting both CLI attribution headers", () => {
  assert.match(mcpRoute, /SERVER_INFO = \{ name: "Strap"/);
  assert.match(mcpRoute, /serverInfo: SERVER_INFO/);
  assert.match(mcpRoute, /X-Strap-CLI-Agent, X-Creed-CLI-Agent/);
  assert.match(mcpRoute, /request\.headers\.get\("x-strap-cli-agent"\)/);
  assert.match(mcpRoute, /request\.headers\.get\("x-creed-cli-agent"\)/);
  assert.match(
    mcpRoute,
    /const LEGACY_CREED_RESOURCE_URI = "creed:\/\/profile"/,
  );
});
