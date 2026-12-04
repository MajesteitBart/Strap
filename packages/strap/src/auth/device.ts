import { OAuthTokensSchema, type OAuthClientInformationMixed, type OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { DEVICE_CODE_GRANT_TYPE, OAUTH_SCOPE } from "../constants.js";
import { CliError, errorMessage } from "../errors.js";
import { updateCredential } from "../config/store.js";
import { terminalJson, terminalPlainText } from "../terminal/output.js";
import {
  type AuthorizationServer,
  deviceAuthorizationEndpoint,
  discoverAuthorizationServer,
  ensureRegisteredClient,
  type FetchLike,
  forgetRegisteredClient,
  withRequestTimeout,
} from "./discovery.js";
import { type StoredTokens, withTokenMetadata } from "./tokens.js";

/** RFC 8628 section 3.2 device authorization response. */
export type DeviceAuthorization = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
};

export type DeviceLoginOptions = {
  fetchFn?: FetchLike;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  /** Print the prompt as one JSON line for scripts and agents. */
  json?: boolean;
  quiet?: boolean;
  /** Where the prompt goes. Defaults to stderr so stdout stays clean for command output. */
  write?: (text: string) => void;
};

const DEFAULT_INTERVAL_SECONDS = 5;
const DEFAULT_EXPIRES_IN_SECONDS = 600;
const SLOW_DOWN_INCREMENT_SECONDS = 5;
const MAX_RETRY_AFTER_SECONDS = 60;
const MAX_TRANSIENT_FAILURES = 5;

const defaultSleep = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

class DeviceEndpointError extends Error {
  constructor(
    readonly code: string | undefined,
    readonly description: string | undefined,
    readonly status: number,
  ) {
    super(description ?? code ?? `HTTP ${status}`);
  }
}

/** Delta-seconds form of Retry-After, capped so a bad header cannot stall sign-in. */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value.trim())) return undefined;
  return Math.min(Number(value.trim()), MAX_RETRY_AFTER_SECONDS);
}

async function readJsonObject(response: Response): Promise<Record<string, unknown>> {
  try {
    const value = (await response.json()) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function stringField(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function positiveNumber(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Only https pages, or http on loopback for a local server, are shown as places to approve sign-in. */
function verificationUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return url.protocol === "https:" || (url.protocol === "http:" && loopback) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

export async function requestDeviceAuthorization(
  endpoint: string,
  client: OAuthClientInformationMixed,
  fetchFn: FetchLike,
  scope = OAUTH_SCOPE,
): Promise<DeviceAuthorization> {
  const response = await fetchFn(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ client_id: client.client_id, scope }),
  });
  const body = await readJsonObject(response);
  if (!response.ok) {
    throw new DeviceEndpointError(stringField(body, "error"), stringField(body, "error_description"), response.status);
  }
  const deviceCode = stringField(body, "device_code");
  const userCode = stringField(body, "user_code");
  const verificationUri = verificationUrl(stringField(body, "verification_uri"));
  if (!deviceCode || !userCode || !verificationUri) {
    throw new CliError("Strap returned an incomplete device authorization. Try `strap login --device` again.");
  }
  const complete = verificationUrl(stringField(body, "verification_uri_complete"));
  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: verificationUri,
    ...(complete ? { verification_uri_complete: complete } : {}),
    expires_in: positiveNumber(body, "expires_in") ?? DEFAULT_EXPIRES_IN_SECONDS,
    interval: positiveNumber(body, "interval") ?? DEFAULT_INTERVAL_SECONDS,
  };
}

function minutes(seconds: number): string {
  const value = Math.max(1, Math.round(seconds / 60));
  return `${value} minute${value === 1 ? "" : "s"}`;
}

export function formatDevicePrompt(authorization: DeviceAuthorization, json: boolean): string {
  if (json) {
    return `${terminalJson({
      event: "device_authorization",
      verification_uri: authorization.verification_uri,
      ...(authorization.verification_uri_complete ? { verification_uri_complete: authorization.verification_uri_complete } : {}),
      user_code: authorization.user_code,
      expires_in: authorization.expires_in,
    }, 0)}\n`;
  }
  const page = terminalPlainText(authorization.verification_uri_complete ?? authorization.verification_uri);
  return [
    "",
    "To sign in to Strap, open this page on any device:",
    "",
    `    ${page}`,
    "",
    "and enter this code:",
    "",
    `    ${terminalPlainText(authorization.user_code)}`,
    "",
    `The code expires in ${minutes(authorization.expires_in)}. Waiting for approval...`,
    "",
  ].join("\n");
}

export async function pollDeviceToken(
  server: AuthorizationServer,
  client: OAuthClientInformationMixed,
  authorization: DeviceAuthorization,
  options: Required<Pick<DeviceLoginOptions, "sleep" | "now">> & { fetchFn: FetchLike },
): Promise<OAuthTokens> {
  const tokenEndpoint = server.metadata.token_endpoint;
  const expired = new CliError("The device code expired before it was approved. Run `strap login --device` to get a new code.");
  const deadline = options.now() + authorization.expires_in * 1000;
  let intervalSeconds = authorization.interval;
  let transientFailures = 0;

  const transient = (detail: string, backOff = false) => {
    transientFailures += 1;
    if (transientFailures > MAX_TRANSIENT_FAILURES) {
      throw new CliError(`Could not reach Strap to finish sign-in: ${detail}`);
    }
    // RFC 8628 section 3.5: reduce polling frequency after a connection timeout
    // without ever shortening a server-specified interval.
    if (backOff) {
      intervalSeconds += SLOW_DOWN_INCREMENT_SECONDS;
    }
  };

  for (;;) {
    await options.sleep(intervalSeconds * 1000);
    if (options.now() >= deadline) throw expired;

    let response: Response;
    try {
      response = await options.fetchFn(tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          grant_type: DEVICE_CODE_GRANT_TYPE,
          device_code: authorization.device_code,
          client_id: client.client_id,
        }),
      });
    } catch (error) {
      transient(errorMessage(error), true);
      continue;
    }

    if (response.ok) {
      try {
        return OAuthTokensSchema.parse(await response.json());
      } catch {
        throw new CliError("Strap returned an invalid token response. Run `strap login --device` again.");
      }
    }

    const body = await readJsonObject(response);
    const error = stringField(body, "error");
    const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
    if (error === "authorization_pending") {
      transientFailures = 0;
      intervalSeconds = Math.max(intervalSeconds, retryAfter ?? 0);
      continue;
    }
    if (error === "slow_down") {
      intervalSeconds = Math.max(intervalSeconds + SLOW_DOWN_INCREMENT_SECONDS, retryAfter ?? 0);
      continue;
    }
    if (error === "access_denied") {
      throw new CliError("Sign-in was denied on the approval page. Run `strap login --device` to try again.");
    }
    if (error === "expired_token") throw expired;
    if (response.status === 429 || error === "too_many_requests") {
      intervalSeconds = Math.max(intervalSeconds, retryAfter ?? intervalSeconds + SLOW_DOWN_INCREMENT_SECONDS);
      continue;
    }
    if (response.status >= 500) {
      transient(error ?? `HTTP ${response.status}`);
      continue;
    }
    const description = stringField(body, "error_description");
    throw new CliError(`Strap sign-in failed: ${description ?? error ?? `HTTP ${response.status}`}`);
  }
}

/**
 * RFC 8628 device authorization grant: show a code, let the user approve it on
 * any device with a browser, and poll the token endpoint until they do.
 */
export async function deviceLogin(serverUrl: string, options: DeviceLoginOptions = {}): Promise<StoredTokens> {
  const fetchFn = withRequestTimeout(options.fetchFn ?? fetch);
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const write = options.write ?? ((text: string) => void process.stderr.write(text));

  const server = await discoverAuthorizationServer(serverUrl, fetchFn);
  const endpoint = deviceAuthorizationEndpoint(server);
  if (!endpoint) {
    throw new CliError("This Strap server does not support device code sign-in. Run `strap login` on a machine with a browser.");
  }

  let client = await ensureRegisteredClient(serverUrl, server, fetchFn);
  let authorization: DeviceAuthorization;
  try {
    authorization = await requestDeviceAuthorization(endpoint, client, fetchFn);
  } catch (error) {
    if (!(error instanceof DeviceEndpointError)) throw error;
    if (error.code !== "invalid_client") {
      throw new CliError(`Strap could not start device sign-in: ${error.message}`);
    }
    // The server no longer knows the saved client. Register again once.
    await forgetRegisteredClient(serverUrl, client.client_id);
    client = await ensureRegisteredClient(serverUrl, server, fetchFn);
    try {
      authorization = await requestDeviceAuthorization(endpoint, client, fetchFn);
    } catch (retryError) {
      throw new CliError(`Strap could not start device sign-in: ${errorMessage(retryError)}`);
    }
  }

  write(formatDevicePrompt(authorization, Boolean(options.json)));
  const tokens = await pollDeviceToken(server, client, authorization, { fetchFn, sleep, now });
  const stored = withTokenMetadata(tokens, { ...(server.issuer ? { issuer: server.issuer } : {}), now: now() });
  await updateCredential(serverUrl, ({ codeVerifier: _verifier, oauthState: _state, ...current }) => ({
    ...current,
    clientInformation: client as unknown as Record<string, unknown>,
    tokens: stored as unknown as Record<string, unknown>,
  }));
  if (!options.json && !options.quiet) write("Strap approved this device.\n");
  return stored;
}
