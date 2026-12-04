import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { CliError } from "../errors.js";
import { createCallbackListener } from "./callback-server.js";
import { deviceLogin, type DeviceLoginOptions } from "./device.js";
import { type FetchLike, withRequestTimeout } from "./discovery.js";
import { isHeadlessEnvironment } from "./environment.js";
import { type OpenBrowser, openInBrowser, StrapOAuthProvider } from "./oauth-provider.js";

export type LoginMethod = "browser" | "device";

export type LoginOptions = {
  /** "device" always uses the device code flow. "auto" uses the browser when one is available. */
  method?: "auto" | "device";
  quiet?: boolean;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fetchFn?: FetchLike;
  openBrowser?: OpenBrowser;
  callbackTimeoutMs?: number;
  device?: Pick<DeviceLoginOptions, "sleep" | "now" | "write">;
};

export function assertValidOAuthState(
  receivedState: string | undefined,
  expectedState: string | undefined,
): void {
  if (expectedState && receivedState !== expectedState) {
    throw new CliError("OAuth state validation failed. Login was cancelled for your safety.");
  }
}

/**
 * Authorization code + PKCE through a loopback callback. Returns
 * "browser_unavailable" without waiting when the browser cannot be launched.
 */
export async function browserLogin(
  serverUrl: string,
  options: Pick<LoginOptions, "quiet" | "fetchFn" | "openBrowser" | "callbackTimeoutMs"> = {},
): Promise<"authorized" | "browser_unavailable"> {
  const fetchFn = withRequestTimeout(options.fetchFn ?? fetch);
  const callback = await createCallbackListener(options.callbackTimeoutMs);
  const provider = new StrapOAuthProvider(serverUrl, callback.redirectUrl, Boolean(options.quiet), options.openBrowser ?? openInBrowser);
  try {
    await provider.load();
    const started = await auth(provider, { serverUrl, fetchFn });
    if (started === "AUTHORIZED") return "authorized";
    if (provider.browserLaunchFailed) return "browser_unavailable";
    const callbackPromise = callback.waitForCallback();
    // Avoid unhandled rejection if the launcher exits nonzero before the callback arrives.
    callbackPromise.catch(() => undefined);
    const race = await Promise.race([
      callbackPromise.then((received) => ({ kind: "callback" as const, received })),
      provider.waitForBrowserLaunchFailure().then(() => ({ kind: "launch_failed" as const })),
    ]);
    if (race.kind === "launch_failed") return "browser_unavailable";
    const received = race.received;
    assertValidOAuthState(received.state, provider.expectedState());
    await auth(provider, { serverUrl, authorizationCode: received.code, fetchFn });
    return "authorized";
  } finally {
    provider.disposeLauncher();
    await callback.close();
  }
}

/**
 * Signs in interactively. Uses the browser when this machine can show one and
 * falls back to the device code flow on headless machines, SSH sessions, or
 * when the browser fails to launch.
 */
export async function login(serverUrl: string, options: LoginOptions = {}): Promise<LoginMethod> {
  const notice = (text: string) => {
    if (!options.quiet && !options.json) process.stderr.write(`${text}\n`);
  };
  const device = async (): Promise<LoginMethod> => {
    await deviceLogin(serverUrl, {
      ...options.device,
      ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
      json: Boolean(options.json),
      quiet: Boolean(options.quiet),
    });
    return "device";
  };

  if (options.method === "device") return device();
  if (isHeadlessEnvironment(options.env, options.platform)) {
    notice("No browser is available in this session, so Strap will sign in with a device code.");
    return device();
  }
  const outcome = await browserLogin(serverUrl, options);
  if (outcome === "authorized") return "browser";
  notice("Could not open a browser, so Strap will sign in with a device code instead.");
  return device();
}
