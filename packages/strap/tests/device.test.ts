import assert from "node:assert/strict";
import test from "node:test";
import { deviceLogin, formatDevicePrompt, parseRetryAfter } from "../src/auth/device.js";
import { loadCredential, saveCredential } from "../src/config/store.js";
import { startFakeStrap, useTemporaryConfig, virtualClock } from "./helpers/fake-strap.js";

test("device login registers, waits through pending and slow_down, and saves tokens with issuer and expiry", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context, {
    deviceOutcomes: ["authorization_pending", "slow_down", "authorization_pending", "approved"],
  });
  const clock = virtualClock();
  const output: string[] = [];

  const tokens = await deviceLogin(strap.mcpUrl, { ...clock, write: (text) => output.push(text) });

  // Polls at the 5s interval, then 10s for every poll after slow_down.
  assert.deepEqual(clock.sleeps, [5_000, 5_000, 10_000, 10_000]);
  assert.equal(strap.counts.register, 1);
  assert.equal(strap.counts.deviceAuthorize, 1);
  assert.equal(strap.counts.devicePoll, 4);
  const request = strap.deviceRequests[0];
  assert.equal(request?.get("scope"), "read propose direct_edit");
  assert.match(request?.get("client_id") ?? "", /^strap_client_fake/);

  const prompt = output.join("");
  assert.match(prompt, new RegExp(`${strap.origin}/device`));
  assert.match(prompt, /WDJB-MJHT/);
  assert.match(prompt, /expires in 10 minutes/);
  assert.equal(prompt.includes(String.fromCharCode(0x2014)), false, "no em dashes in product copy");

  const stored = await loadCredential(strap.mcpUrl);
  assert.equal(stored.tokens?.access_token, tokens.access_token);
  assert.equal(stored.tokens?.issuer, strap.origin);
  assert.equal(stored.tokens?.obtained_at, Math.floor(clock.now() / 1000));
  assert.equal(stored.tokens?.expires_at, Math.floor(clock.now() / 1000) + 3600);
  assert.equal(typeof stored.tokens?.refresh_token, "string");
  assert.equal(stored.clientInformation?.client_id, request?.get("client_id"));
  assert.equal(strap.isAccessTokenLive(tokens.access_token), true);
});

test("slow_down honours a longer Retry-After and pending keeps the interval", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context, {
    deviceOutcomes: ["slow_down", "authorization_pending", "approved"],
    deviceRetryAfter: 12,
  });
  const clock = virtualClock();
  await deviceLogin(strap.mcpUrl, { ...clock, write: () => undefined });
  assert.deepEqual(clock.sleeps, [5_000, 12_000, 12_000]);
});

test("device login stops when the user denies access", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context, { deviceOutcomes: ["authorization_pending", "access_denied"] });
  const clock = virtualClock();
  await assert.rejects(
    deviceLogin(strap.mcpUrl, { ...clock, write: () => undefined }),
    /Sign-in was denied/,
  );
  assert.equal((await loadCredential(strap.mcpUrl)).tokens, undefined);
});

test("device login reports an expired code from the server", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context, { deviceOutcomes: ["expired_token"] });
  await assert.rejects(
    deviceLogin(strap.mcpUrl, { ...virtualClock(), write: () => undefined }),
    /device code expired/,
  );
});

test("device login gives up locally once the code's lifetime has passed", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context, { deviceOutcomes: ["authorization_pending"], deviceExpiresIn: 15 });
  const clock = virtualClock();
  await assert.rejects(
    deviceLogin(strap.mcpUrl, { ...clock, write: () => undefined }),
    /device code expired/,
  );
  assert.equal(strap.counts.devicePoll, 2);
});

test("device login retries transient server errors", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context, { deviceOutcomes: ["server_error", "server_error", "approved"] });
  const tokens = await deviceLogin(strap.mcpUrl, { ...virtualClock(), write: () => undefined });
  assert.equal(strap.isAccessTokenLive(tokens.access_token), true);
});

test("device login reuses the saved client and re-registers one the server forgot", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  await deviceLogin(strap.mcpUrl, { ...virtualClock(), write: () => undefined });
  await deviceLogin(strap.mcpUrl, { ...virtualClock(), write: () => undefined });
  assert.equal(strap.counts.register, 1);

  await saveCredential(strap.mcpUrl, {
    clientInformation: { client_id: "strap_client_deleted", redirect_uris: ["http://127.0.0.1/oauth/callback"] },
  });
  await deviceLogin(strap.mcpUrl, { ...virtualClock(), write: () => undefined });
  assert.equal(strap.counts.register, 2);
  assert.notEqual((await loadCredential(strap.mcpUrl)).clientInformation?.client_id, "strap_client_deleted");
});

test("device login explains when the server has no device endpoint", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context, { deviceEndpoint: false });
  await assert.rejects(
    deviceLogin(strap.mcpUrl, { ...virtualClock(), write: () => undefined }),
    /does not support device code sign-in/,
  );
  assert.equal(strap.counts.register, 0);
});

test("device login explains an unreachable server instead of reporting missing metadata", async (context) => {
  await useTemporaryConfig(context);
  const offline = async (): Promise<Response> => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND strap.example"), { code: "ENOTFOUND" }) });
  };
  await assert.rejects(
    deviceLogin("https://strap.example/mcp", { ...virtualClock(), fetchFn: offline, write: () => undefined }),
    /Could not reach Strap's sign-in server at https:\/\/strap\.example: fetch failed \(ENOTFOUND\)/,
  );
});

test("device prompt has a one-line JSON form and strips terminal escapes", () => {
  const authorization = {
    device_code: "secret-device-code",
    user_code: "ABCD-\u001b[31mEFGH",
    verification_uri: "https://strap.bvdm.ai/device",
    expires_in: 600,
    interval: 5,
  };
  const json = formatDevicePrompt(authorization, true);
  assert.equal(json.trim().split("\n").length, 1);
  const parsed = JSON.parse(json) as Record<string, unknown>;
  assert.equal(parsed.event, "device_authorization");
  assert.equal(parsed.verification_uri, "https://strap.bvdm.ai/device");
  assert.equal(parsed.device_code, undefined);
  assert.equal(json.includes("secret-device-code"), false);

  const human = formatDevicePrompt(authorization, false);
  assert.equal(human.includes("\u001b"), false);
  assert.match(human, /ABCD-\?\[31mEFGH/);
});

test("parses only delta-seconds Retry-After values and caps them", () => {
  assert.equal(parseRetryAfter("7"), 7);
  assert.equal(parseRetryAfter("3600"), 60);
  assert.equal(parseRetryAfter("Wed, 21 Oct 2026 07:28:00 GMT"), undefined);
  assert.equal(parseRetryAfter(null), undefined);
});

test("device polling backs off after connection timeouts per RFC 8628 section 3.5", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const clock = virtualClock();
  let tokenAttempts = 0;
  const flakyFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/token")) {
      tokenAttempts += 1;
      if (tokenAttempts <= 2) {
        throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      }
    }
    return fetch(input, init);
  };
  await deviceLogin(strap.mcpUrl, { ...clock, fetchFn: flakyFetch, write: () => undefined });
  assert.equal(tokenAttempts, 3);
  assert.deepEqual(clock.sleeps, [5_000, 10_000, 15_000]);
});

test("device polling never shortens a server interval above 60s after a timeout", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context, { deviceInterval: 70 });
  const clock = virtualClock();
  let tokenAttempts = 0;
  const flakyFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/token")) {
      tokenAttempts += 1;
      if (tokenAttempts === 1) {
        throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      }
    }
    return fetch(input, init);
  };
  await deviceLogin(strap.mcpUrl, { ...clock, fetchFn: flakyFetch, write: () => undefined });
  assert.deepEqual(clock.sleeps, [70_000, 75_000]);
});
