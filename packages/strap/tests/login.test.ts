import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { isHeadlessEnvironment, isInteractiveTerminal } from "../src/auth/environment.js";
import { browserLogin, login } from "../src/auth/login.js";
import { describeConnection, formatConnection } from "../src/auth/status.js";
import { loadCredential, saveCredential } from "../src/config/store.js";
import { SignInRequiredError } from "../src/errors.js";
import { connectStrap } from "../src/mcp/client.js";
import { startFakeStrap, useTemporaryConfig, virtualClock } from "./helpers/fake-strap.js";

const execFileAsync = promisify(execFile);
const binPath = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const NOT_SIGNED_IN = "Not signed in to Strap. Run `strap login` or `strap login --device`.";

/** Plays the user approving in a browser: follow /authorize to the loopback callback. */
async function approveInBrowser(url: string): Promise<void> {
  const authorize = await fetch(url, { redirect: "manual" });
  const location = authorize.headers.get("location");
  assert.ok(location, "the authorization endpoint should redirect to the CLI callback");
  await fetch(location);
}

test("detects machines where a browser cannot reach the user", () => {
  assert.equal(isHeadlessEnvironment({}, "linux"), true);
  assert.equal(isHeadlessEnvironment({ DISPLAY: ":0" }, "linux"), false);
  assert.equal(isHeadlessEnvironment({ WAYLAND_DISPLAY: "wayland-0" }, "linux"), false);
  assert.equal(isHeadlessEnvironment({ SSH_CONNECTION: "10.0.0.2 51234 10.0.0.1 22" }, "linux"), true);
  assert.equal(isHeadlessEnvironment({ SSH_TTY: "/dev/pts/0", DISPLAY: "localhost:10.0" }, "linux"), false);
  assert.equal(isHeadlessEnvironment({ SSH_CLIENT: "10.0.0.2 51234 22" }, "darwin"), true);
  assert.equal(isHeadlessEnvironment({ SSH_CONNECTION: "10.0.0.2 51234 10.0.0.1 22" }, "win32"), true);
  assert.equal(isHeadlessEnvironment({ WSL_DISTRO_NAME: "Ubuntu" }, "linux"), false);
  assert.equal(isHeadlessEnvironment({}, "darwin"), false);
  assert.equal(isHeadlessEnvironment({}, "win32"), false);
});

test("treats a session as interactive only with a TTY on stdin and stdout", () => {
  assert.equal(isInteractiveTerminal({ isTTY: true }, { isTTY: true }), true);
  assert.equal(isInteractiveTerminal({ isTTY: true }, {}), false);
  assert.equal(isInteractiveTerminal({}, { isTTY: true }), false);
});

test("browser login completes PKCE and stores issuer and expiry", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const opened: string[] = [];

  const outcome = await browserLogin(strap.mcpUrl, {
    quiet: true,
    openBrowser: async (url) => {
      opened.push(url);
      void approveInBrowser(url);
    },
  });

  assert.equal(outcome, "authorized");
  assert.equal(opened.length, 1);
  assert.equal(new URL(opened[0] ?? "").searchParams.get("scope"), "read propose direct_edit");
  assert.equal(strap.counts.authorizationCode, 1);
  const stored = await loadCredential(strap.mcpUrl);
  assert.equal(stored.tokens?.issuer, strap.origin);
  assert.equal(stored.tokens?.expires_at, (stored.tokens?.obtained_at as number) + 3600);
  assert.equal(stored.codeVerifier, undefined);
  assert.equal(stored.oauthState, undefined);
  assert.ok(strap.isAccessTokenLive(stored.tokens?.access_token as string));
});

test("login falls back to a device code when the browser cannot be opened", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const output: string[] = [];
  const method = await login(strap.mcpUrl, {
    quiet: true,
    env: { DISPLAY: ":0" },
    platform: "linux",
    openBrowser: async () => {
      throw new Error("spawn xdg-open ENOENT");
    },
    device: { ...virtualClock(), write: (text) => output.push(text) },
  });
  assert.equal(method, "device");
  assert.match(output.join(""), /WDJB-MJHT/);
  assert.equal(strap.counts.devicePoll, 1);
});

test("login uses a device code straight away on a headless machine", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  let browserOpened = false;
  const method = await login(strap.mcpUrl, {
    quiet: true,
    env: { SSH_CONNECTION: "10.0.0.2 51234 10.0.0.1 22" },
    platform: "linux",
    openBrowser: async () => {
      browserOpened = true;
    },
    device: { ...virtualClock(), write: () => undefined },
  });
  assert.equal(method, "device");
  assert.equal(browserOpened, false);
});

test("non-interactive connections fail fast without registering a client or starting a login", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  let loginStarted = false;
  const started = Date.now();
  await assert.rejects(
    connectStrap(strap.mcpUrl, { interactive: false, login: async () => { loginStarted = true; } }),
    (error: unknown) => error instanceof SignInRequiredError && error.message === NOT_SIGNED_IN && error.exitCode === 1,
  );
  assert.ok(Date.now() - started < 5_000);
  assert.equal(loginStarted, false);
  assert.equal(strap.counts.register, 0);
});

test("interactive connections sign in once and then connect", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const connection = await connectStrap(strap.mcpUrl, {
    interactive: true,
    login: (serverUrl) => login(serverUrl, { method: "device", quiet: true, device: { ...virtualClock(), write: () => undefined } }),
  });
  context.after(() => connection.close());
  assert.equal((await connection.client.listTools()).tools[0]?.name, "read_strap");
});

test("the CLI tells agents to sign in instead of waiting for a browser", async (context) => {
  const directory = await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const started = Date.now();
  await assert.rejects(
    execFileAsync(process.execPath, [binPath, "--server", strap.mcpUrl, "--agent", "codex", "tools", "--json"], {
      env: { ...process.env, STRAP_CONFIG_DIR: directory },
      timeout: 20_000,
    }),
    (error: { code?: number; stderr?: string; stdout?: string }) =>
      error.code === 1 && error.stderr?.trim() === NOT_SIGNED_IN && error.stdout === "",
  );
  assert.ok(Date.now() - started < 15_000);
  assert.equal(strap.counts.register, 0);
});

test("the CLI names the server and the network error when Strap cannot be reached", async (context) => {
  const directory = await useTemporaryConfig(context);
  // A port that was just freed refuses connections.
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  assert(address && typeof address !== "string");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const origin = `http://127.0.0.1:${address.port}`;
  await assert.rejects(
    execFileAsync(process.execPath, [binPath, "--server", `${origin}/mcp`, "tools", "--json"], {
      env: { ...process.env, STRAP_CONFIG_DIR: directory },
      timeout: 20_000,
    }),
    (error: { code?: number; stderr?: string }) =>
      error.code === 1 && error.stderr?.trim() === `Could not reach Strap at ${origin}: fetch failed (ECONNREFUSED)`,
  );
});

test("strap login --device --json prints the code on stderr and the result on stdout", async (context) => {
  const directory = await useTemporaryConfig(context);
  const strap = await startFakeStrap(context, { deviceInterval: 1, deviceOutcomes: ["approved"] });
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [binPath, "--server", strap.mcpUrl, "login", "--no-browser", "--json"],
    { env: { ...process.env, STRAP_CONFIG_DIR: directory }, timeout: 20_000 },
  );
  assert.deepEqual(JSON.parse(stdout), { ok: true, server: strap.mcpUrl, method: "device" });
  const prompt = JSON.parse(stderr.trim().split("\n")[0] ?? "") as Record<string, unknown>;
  assert.equal(prompt.event, "device_authorization");
  assert.equal(prompt.user_code, "WDJB-MJHT");

  const again = await execFileAsync(process.execPath, [binPath, "--server", strap.mcpUrl, "login", "--device", "--json"], {
    env: { ...process.env, STRAP_CONFIG_DIR: directory },
    timeout: 20_000,
  });
  assert.equal(JSON.parse(again.stdout).method, "existing");
  assert.equal(strap.counts.deviceAuthorize, 1);
});

test("strap login rejects unknown flags", async (context) => {
  const directory = await useTemporaryConfig(context);
  await assert.rejects(
    execFileAsync(process.execPath, [binPath, "--server", "http://127.0.0.1:9/mcp", "login", "--browserless"], {
      env: { ...process.env, STRAP_CONFIG_DIR: directory },
    }),
    (error: { code?: number; stderr?: string }) => error.code === 2 && /Usage: strap login \[--device\]/.test(error.stderr ?? ""),
  );
});

test("status reports auth state, expiry, and a client prefix without secrets", async (context) => {
  const directory = await useTemporaryConfig(context);
  const serverUrl = "https://strap.example/mcp";
  const now = Math.floor(Date.now() / 1000);
  await saveCredential(serverUrl, {
    clientInformation: {
      client_id: "strap_client_0123456789abcdef0123456789abcdef0123456789abcdef",
      redirect_uris: ["http://127.0.0.1/oauth/callback"],
    },
    tokens: {
      access_token: "access-secret",
      refresh_token: "refresh-secret",
      token_type: "Bearer",
      obtained_at: now - 600,
      expires_at: now + 3000,
      issuer: "https://strap.example",
    },
  });
  const { stdout } = await execFileAsync(process.execPath, [binPath, "--server", serverUrl, "status", "--json"], {
    env: { ...process.env, STRAP_CONFIG_DIR: directory },
  });
  const status = JSON.parse(stdout) as Record<string, unknown>;
  assert.equal(status.connected, true);
  assert.equal(status.auth, "valid");
  assert.equal(status.clientId, "strap_client_0123456...");
  assert.equal(status.issuer, "https://strap.example");
  assert.equal(status.refreshTokenStored, true);
  assert.equal(status.expiresAt, new Date((now + 3000) * 1000).toISOString());
  assert.equal(stdout.includes("secret"), false);

  const human = await execFileAsync(process.execPath, [binPath, "--server", serverUrl, "status"], {
    env: { ...process.env, STRAP_CONFIG_DIR: directory },
  });
  assert.match(human.stdout, /^Connected\nServer: https:\/\/strap\.example\/mcp\nAuth: valid, access token expires in 50 minutes\nClient: strap_client_0123456\.\.\.\n$/);
});

test("status distinguishes refreshable, expired, and signed-out credentials", () => {
  const client = { client_id: "strap_client_abcdefghijklmnop", redirect_uris: ["http://127.0.0.1/oauth/callback"] };
  const now = Date.UTC(2026, 11, 4, 12);
  const past = Math.floor(now / 1000) - 10;

  const refreshable = describeConnection("https://s.example/mcp", {
    clientInformation: client,
    tokens: { access_token: "a", token_type: "Bearer", refresh_token: "r", expires_at: past },
  }, now);
  assert.equal(refreshable.auth, "refreshable");
  assert.equal(refreshable.connected, true);

  const expired = describeConnection("https://s.example/mcp", {
    clientInformation: client,
    tokens: { access_token: "a", token_type: "Bearer", expires_at: past },
  }, now);
  assert.equal(expired.auth, "expired");
  assert.equal(expired.connected, false);
  assert.match(formatConnection(expired, now), /Auth: expired\. Run `strap login` or `strap login --device`\./);

  const signedOut = describeConnection("https://s.example/mcp", {}, now);
  assert.equal(signedOut.auth, "signed_out");
  assert.equal(signedOut.clientId, null);
  assert.equal(formatConnection(signedOut, now).startsWith("Not connected\n"), true);
});

test("falls back to device login when the browser launcher exits nonzero after spawn", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const method = await login(strap.mcpUrl, {
    method: "auto",
    quiet: true,
    env: { DISPLAY: ":0" },
    platform: "linux",
    callbackTimeoutMs: 5_000,
    device: { ...virtualClock(), write: () => undefined },
    openBrowser: async () => {
      const child = Object.assign(new EventEmitter(), { exitCode: null as number | null });
      setTimeout(() => {
        child.exitCode = 1;
        child.emit("exit", 1, null);
      }, 20);
      return child;
    },
  });
  assert.equal(method, "device");
  assert.equal(strap.counts.deviceAuthorize, 1);
  assert.ok((await loadCredential(strap.mcpUrl)).tokens?.access_token);
});

test("falls back to device login when the browser launcher is terminated by a signal", async (context) => {
  await useTemporaryConfig(context);
  const strap = await startFakeStrap(context);
  const method = await login(strap.mcpUrl, {
    method: "auto",
    quiet: true,
    env: { DISPLAY: ":0" },
    platform: "linux",
    callbackTimeoutMs: 5_000,
    device: { ...virtualClock(), write: () => undefined },
    openBrowser: async () => {
      const child = Object.assign(new EventEmitter(), { exitCode: null as number | null });
      setTimeout(() => {
        child.emit("exit", null, "SIGTERM");
      }, 20);
      return child;
    },
  });
  assert.equal(method, "device");
  assert.equal(strap.counts.deviceAuthorize, 1);
});
