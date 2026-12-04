import assert from "node:assert/strict";
import test from "node:test";
import { clientIpFromHeaders, clientIpKey, clientIpOptionsFromEnv, normalizeIp } from "../lib/http/client-ip-parse.ts";
import { allowedOrigins, crossSiteRejection, isSameOriginRequest, needsSameOriginCheck } from "../lib/http/csrf.ts";
import { contentSecurityPolicy, netlifyHeadersFile, securityHeaders } from "../lib/http/headers.ts";
import { isRegistrableRedirectUri } from "../lib/oauth-redirect-uris.ts";

const SITE = "https://strap.example.test";
const env = { NEXT_PUBLIC_SITE_URL: SITE, BETTER_AUTH_URL: SITE };

function post(path: string, headers: Record<string, string>, base = SITE) {
  return new Request(`${base}${path}`, { method: "POST", headers });
}

test("cookie-authenticated writes are checked and token-authenticated protocol routes are not", () => {
  for (const path of ["/authorize/decision", "/device/decision", "/device/verify", "/api/app/state", "/API/App/State", "/api/app/vault/abc", "/api/feedback", "/api/welcome/seen"]) {
    assert.equal(needsSameOriginCheck("POST", path), true, path);
  }
  assert.equal(needsSameOriginCheck("DELETE", "/api/app/account"), true);
  assert.equal(needsSameOriginCheck("PATCH", "/api/app/profile"), true);
  for (const path of ["/mcp", "/MCP", "/api/strap", "/api/strap/vault/reveal", "/api/creed/write", "/token", "/register", "/revoke", "/device/authorize", "/api/internal/maintenance", "/api/auth/sign-in/email", "/api/auth/signout"]) {
    assert.equal(needsSameOriginCheck("POST", path), false, path);
  }
  for (const method of ["GET", "HEAD", "OPTIONS", "get"]) assert.equal(needsSameOriginCheck(method, "/api/app/state"), false, method);
  // Lookalike prefixes are not exempt.
  assert.equal(needsSameOriginCheck("POST", "/mcpx"), true);
  assert.equal(needsSameOriginCheck("POST", "/api/strapped"), true);
});

test("a cross-site form post to the consent decision is refused", async () => {
  const forged = post("/authorize/decision", { "sec-fetch-site": "cross-site", origin: "https://evil.example", cookie: "session=1" });
  const rejection = crossSiteRejection(forged, "/authorize/decision", env);
  assert.equal(rejection?.status, 403);
  assert.deepEqual(await rejection?.json(), { error: "cross_site_request", error_description: "This request must come from the Strap app." });
  // A sibling subdomain is same-site but not same-origin.
  assert.equal(crossSiteRejection(post("/authorize/decision", { "sec-fetch-site": "same-site", cookie: "session=1" }), "/authorize/decision", env)?.status, 403);
});

test("same-origin browser writes to /api/app pass", () => {
  const fetchMetadata = post("/api/app/state", { "sec-fetch-site": "same-origin", cookie: "session=1" });
  assert.equal(crossSiteRejection(fetchMetadata, "/api/app/state", env), null);
  const originOnly = post("/api/app/state", { origin: SITE, cookie: "session=1" });
  assert.equal(crossSiteRejection(originOnly, "/api/app/state", env), null);
});

test("Origin decides when a browser sends no Fetch Metadata", () => {
  const origins = allowedOrigins(post("/api/app/state", {}), env);
  assert.equal(isSameOriginRequest(post("/api/app/state", { origin: "https://evil.example", cookie: "s=1" }), origins), false);
  assert.equal(isSameOriginRequest(post("/api/app/state", { origin: "null", cookie: "s=1" }), origins), false);
  // Scheme mismatch is a different origin.
  assert.equal(isSameOriginRequest(post("/api/app/state", { origin: "http://strap.example.test", cookie: "s=1" }), origins), false);
  // The configured public origin is accepted even when a proxy reported http.
  const viaProxy = post("/api/app/state", { origin: SITE, cookie: "s=1" }, "http://strap.example.test");
  assert.equal(isSameOriginRequest(viaProxy, allowedOrigins(viaProxy, env)), true);
});

test("requests without any browser provenance pass only without cookies", () => {
  assert.equal(crossSiteRejection(post("/api/app/state", {}), "/api/app/state", env), null);
  assert.equal(crossSiteRejection(post("/api/app/state", { cookie: "session=1" }), "/api/app/state", env)?.status, 403);
  assert.equal(crossSiteRejection(post("/api/app/state", { "sec-fetch-site": "none", cookie: "session=1" }), "/api/app/state", env)?.status, 403);
  // Agents and CLIs post to protocol routes with bearer tokens and no origin.
  assert.equal(crossSiteRejection(post("/mcp", { authorization: "Bearer x" }), "/mcp", env), null);
  assert.equal(crossSiteRejection(post("/token", { origin: "https://assistant.example" }), "/token", env), null);
});

test("allowed origins ignore non-http configuration", () => {
  const origins = allowedOrigins(post("/x", {}), { NEXT_PUBLIC_SITE_URL: "javascript:alert(1)", BETTER_AUTH_URL: "not a url" });
  assert.deepEqual([...origins], [SITE]);
});

test("the consent page omits form-action so its 303 can reach OAuth callbacks", () => {
  const options = { isDev: false, enforceCsp: true };
  for (const path of ["/authorize", "/authorize/decision", "/AUTHORIZE"]) {
    assert.doesNotMatch(contentSecurityPolicy(options, path), /form-action/, path);
    const headers = Object.fromEntries(securityHeaders(options, path));
    assert.doesNotMatch(headers["Content-Security-Policy"], /form-action/, path);
    assert.match(headers["Content-Security-Policy"], /frame-ancestors 'self'/, path);
  }
  for (const path of ["/", "/device", "/login", "/authorized", "/settings"]) {
    assert.match(contentSecurityPolicy(options, path), /form-action 'self'/, path);
  }
  assert.match(contentSecurityPolicy(options), /form-action 'self'/);
  // Static files on Netlify keep the strict policy.
  assert.match(netlifyHeadersFile(options), /form-action 'self'/);
});

test("client IP comes from the trusted proxy hop, not the client-written prefix", () => {
  const headers = (values: Record<string, string>) => new Headers(values);
  const oneHop = clientIpOptionsFromEnv({});
  assert.deepEqual(oneHop, { trustProxyHops: 1, clientIpHeader: null });
  assert.equal(clientIpFromHeaders(headers({ "x-forwarded-for": "1.1.1.1, 203.0.113.9" }), oneHop), "203.0.113.9");
  assert.equal(clientIpFromHeaders(headers({ "x-forwarded-for": "203.0.113.9" }), oneHop), "203.0.113.9");
  const twoHops = clientIpOptionsFromEnv({ TRUST_PROXY_HOPS: "2" });
  assert.equal(clientIpFromHeaders(headers({ "x-forwarded-for": "6.6.6.6, 198.51.100.7, 10.0.0.2" }), twoHops), "198.51.100.7");
  assert.equal(clientIpFromHeaders(headers({ "x-forwarded-for": "198.51.100.7" }), twoHops), "198.51.100.7");
  // No trusted proxy: the header is ignored.
  const noProxy = clientIpOptionsFromEnv({ TRUST_PROXY_HOPS: "0" });
  assert.equal(clientIpFromHeaders(headers({ "x-forwarded-for": "203.0.113.9" }), noProxy), null);
  // Garbage in the trusted position is not an address.
  assert.equal(clientIpFromHeaders(headers({ "x-forwarded-for": `${"f".repeat(500)}` }), oneHop), null);
  assert.equal(clientIpFromHeaders(headers({}), oneHop), null);
  // Invalid settings fall back to one hop.
  assert.equal(clientIpOptionsFromEnv({ TRUST_PROXY_HOPS: "-1" }).trustProxyHops, 1);
  assert.equal(clientIpOptionsFromEnv({ TRUST_PROXY_HOPS: "99" }).trustProxyHops, 1);
});

test("a configured client IP header wins when the proxy sets it", () => {
  const options = clientIpOptionsFromEnv({ CLIENT_IP_HEADER: "X-Real-IP" });
  assert.equal(options.clientIpHeader, "x-real-ip");
  assert.equal(clientIpFromHeaders(new Headers({ "x-real-ip": "198.51.100.1", "x-forwarded-for": "1.1.1.1, 203.0.113.9" }), options), "198.51.100.1");
  assert.equal(clientIpFromHeaders(new Headers({ "x-real-ip": "nope", "x-forwarded-for": "203.0.113.9" }), options), "203.0.113.9");
  assert.equal(clientIpOptionsFromEnv({ CLIENT_IP_HEADER: "bad header!" }).clientIpHeader, null);
  assert.equal(clientIpKey(new Request("http://localhost/"), options), "unknown");
});

test("IP normalization accepts addresses with ports or brackets only", () => {
  assert.equal(normalizeIp("203.0.113.9:4431"), "203.0.113.9");
  assert.equal(normalizeIp("[2001:DB8::1]:443"), "2001:db8::1");
  assert.equal(normalizeIp("2001:db8::1"), "2001:db8::1");
  assert.equal(normalizeIp("unknown"), null);
  assert.equal(normalizeIp("203.0.113.9, 1.1.1.1"), null);
});

test("dynamic registration refuses plaintext redirects to public hosts", () => {
  for (const uri of [
    "https://assistant.example/api/mcp/auth_callback",
    "https://chatgpt.com/connector_platform_oauth_redirect",
    "http://localhost:6274/oauth/callback",
    "http://127.0.0.1:49152/callback",
    "http://[::1]:8080/callback",
    "cursor://anysphere.cursor-retrieval/oauth/callback",
    "com.example.app:/oauth2redirect",
  ]) {
    assert.equal(isRegistrableRedirectUri(uri), true, uri);
  }
  for (const uri of [
    "http://evil.example/callback",
    "http://localhost.evil.example/callback",
    "http://127.0.0.1.evil.example/callback",
    "https://assistant.example/callback#fragment",
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "vbscript:msgbox",
    "blob:https://strap.example.test/uuid",
    "not a url",
    "",
    `https://example.test/${"a".repeat(2048)}`,
    42,
  ]) {
    assert.equal(isRegistrableRedirectUri(uri), false, String(uri));
  }
});
