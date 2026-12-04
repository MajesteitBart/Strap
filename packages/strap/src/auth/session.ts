import { refreshAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { TOKEN_REFRESH_SKEW_SECONDS } from "../constants.js";
import { CliError, errorMessage, SignInRequiredError } from "../errors.js";
import { type FileLockOptions, withFileLock } from "../config/lock.js";
import { loadCredential, refreshLockPath, updateCredential, type StoredCredential } from "../config/store.js";
import {
  type AuthorizationServer,
  discoverAuthorizationServer,
  type FetchLike,
  networkErrorDetail,
  oauthErrorCode,
  withRequestTimeout,
} from "./discovery.js";
import { needsRefresh, readStoredClient, readStoredTokens, type StoredTokens, unixSeconds, withTokenMetadata } from "./tokens.js";

/**
 * Held across one refresh request (bounded by OAUTH_REQUEST_TIMEOUT_MS) plus
 * a credentials write. A holder past staleMs, or one whose process exited, is
 * treated as crashed.
 */
const REFRESH_LOCK: FileLockOptions = {
  timeoutMs: 60_000,
  staleMs: 45_000,
  timeoutMessage: "Timed out waiting for another Strap process to refresh its sign-in. Try again.",
};

/** Runs `task` while holding the refresh lock for `serverUrl`, so no refresh overlaps it. */
export function withRefreshLock<T>(serverUrl: string, task: () => Promise<T>): Promise<T> {
  return withFileLock(refreshLockPath(serverUrl), task, REFRESH_LOCK);
}

export type CredentialSessionOptions = {
  fetchFn?: FetchLike;
  now?: () => number;
  skewSeconds?: number;
  lock?: FileLockOptions;
  /** Delay helper used when retrying HTTP 429 responses; injectable for tests. */
  sleep?: (milliseconds: number, signal?: AbortSignal | null) => Promise<void>;
  /** Maximum HTTP 429 retries per request before surfacing the 429 response. */
  maxRateLimitRetries?: number;
  /**
   * Maximum total milliseconds spent waiting on HTTP 429 inside a single fetch
   * call. Kept below MCP SDK request timeouts so a transport retry never fires
   * after the SDK has already timed out a tool call.
   */
  maxRateLimitWaitMs?: number;
};

const MAX_RATE_LIMIT_RETRIES = 5;
const MAX_RATE_LIMIT_WAIT_MS = 45_000;
const MAX_RETRY_AFTER_SECONDS = 120;
const defaultSleep = (milliseconds: number, signal?: AbortSignal | null) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

function parseRetryAfterSeconds(header: string | null, nowMs: number): number {
  if (!header) return 5;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Math.max(Number(trimmed), 1), MAX_RETRY_AFTER_SECONDS);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const seconds = Math.ceil((dateMs - nowMs) / 1000);
    return Math.min(Math.max(seconds, 1), MAX_RETRY_AFTER_SECONDS);
  }
  return 5;
}

/** Credentials whose refresh token no longer works: drop the tokens, and the client too if the server forgot it. */
function withoutDeadTokens(credential: StoredCredential, forgetClient: boolean): StoredCredential {
  const { tokens: _tokens, codeVerifier: _verifier, oauthState: _state, clientInformation, ...rest } = credential;
  return forgetClient ? rest : { ...rest, ...(clientInformation ? { clientInformation } : {}) };
}

/**
 * Supplies the access token for one Strap server and keeps it fresh.
 *
 * Several agents can run the CLI at once and the server rotates refresh tokens
 * on every use, revoking the previous access token. A refresh therefore runs
 * under a per-server lock file, re-reads credentials.json once it holds the
 * lock, and reuses tokens another process already rotated instead of spending
 * the old refresh token a second time.
 */
export class CredentialSession {
  private readonly fetchFn: FetchLike;
  private readonly oauthFetch: FetchLike;
  private readonly now: () => number;
  private readonly skewSeconds: number;
  private readonly lockOptions: FileLockOptions;
  private readonly sleep: (milliseconds: number, signal?: AbortSignal | null) => Promise<void>;
  private readonly maxRateLimitRetries: number;
  private readonly maxRateLimitWaitMs: number;
  private readonly flights = new Map<string, Promise<StoredTokens | undefined>>();
  private current: StoredTokens | undefined;
  private server: Promise<AuthorizationServer> | undefined;

  constructor(
    readonly serverUrl: string,
    options: CredentialSessionOptions = {},
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.oauthFetch = withRequestTimeout(this.fetchFn);
    this.now = options.now ?? Date.now;
    this.skewSeconds = options.skewSeconds ?? TOKEN_REFRESH_SKEW_SECONDS;
    this.lockOptions = { ...REFRESH_LOCK, ...options.lock };
    this.sleep = options.sleep ?? defaultSleep;
    this.maxRateLimitRetries = options.maxRateLimitRetries ?? MAX_RATE_LIMIT_RETRIES;
    this.maxRateLimitWaitMs = options.maxRateLimitWaitMs ?? MAX_RATE_LIMIT_WAIT_MS;
  }

  /** The access token to send, renewed first when it expires within the skew window. Undefined when signed out. */
  async accessToken(): Promise<string | undefined> {
    if (this.current && !needsRefresh(this.current, this.now(), this.skewSeconds)) return this.current.access_token;
    return (await this.flight("current", () => this.resolve(undefined)))?.access_token;
  }

  /**
   * Called after the server answered 401 to `rejected` (undefined when no token
   * was sent). Returns a different token worth one retry, or undefined.
   */
  async recover(rejected: string | undefined): Promise<string | undefined> {
    const tokens = await this.flight(`rejected:${rejected ?? ""}`, () => this.resolve(rejected));
    return tokens && tokens.access_token !== rejected ? tokens.access_token : undefined;
  }

  /** fetch for the MCP transport: adds the bearer token, retries once on 401 with renewed credentials, and waits out short HTTP 429 rate limits within the SDK timeout budget. */
  readonly fetch: FetchLike = async (url, init) => {
    let waitedMs = 0;
    for (let rateAttempt = 0; ; rateAttempt += 1) {
      const response = await this.fetchWithAuth(url, init);
      if (response.status !== 429 || rateAttempt >= this.maxRateLimitRetries) {
        return response;
      }
      const retrySeconds = parseRetryAfterSeconds(response.headers.get("retry-after"), this.now());
      const waitMs = retrySeconds * 1000;
      if (waitedMs + waitMs > this.maxRateLimitWaitMs) {
        // Surface a clear Retry-After message rather than sleeping past the SDK
        // request timeout and firing a late ghost request after timeout.
        await response.body?.cancel().catch(() => undefined);
        return new Response(
          JSON.stringify({
            error: `Too many requests. Try again in ${retrySeconds} seconds.`,
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": String(retrySeconds),
            },
          },
        );
      }
      waitedMs += waitMs;
      await response.body?.cancel().catch(() => undefined);
      await this.sleep(waitMs, init?.signal);
    }
  };

  private async fetchWithAuth(url: string | URL, init: RequestInit | undefined): Promise<Response> {
    const token = await this.accessToken();
    const response = await this.send(url, withBearer(init, token));
    if (response.status !== 401) return response;
    await response.body?.cancel().catch(() => undefined);
    const retryToken = await this.recover(token);
    if (!retryToken) throw new SignInRequiredError();
    const retried = await this.send(url, withBearer(init, retryToken));
    if (retried.status === 401) {
      await retried.body?.cancel().catch(() => undefined);
      throw new SignInRequiredError();
    }
    return retried;
  }

  /** fetch rejects with a TypeError when the server cannot be reached; name the server and the cause. */
  private async send(url: string | URL, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchFn(url, init);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new CliError(`Could not reach Strap at ${new URL(this.serverUrl).origin}: ${networkErrorDetail(error)}`, 1, error);
    }
  }

  private flight(key: string, task: () => Promise<StoredTokens | undefined>): Promise<StoredTokens | undefined> {
    const existing = this.flights.get(key);
    if (existing) return existing;
    const started = task().finally(() => this.flights.delete(key));
    this.flights.set(key, started);
    return started;
  }

  private remember(tokens: StoredTokens | undefined): StoredTokens | undefined {
    this.current = tokens;
    return tokens;
  }

  private async read(): Promise<{ credential: StoredCredential; tokens?: StoredTokens }> {
    const credential = await loadCredential(this.serverUrl);
    const tokens = readStoredTokens(credential.tokens);
    return tokens ? { credential, tokens } : { credential };
  }

  /** Stored tokens that can be used as they are, or undefined when a refresh is needed. */
  private usable(tokens: StoredTokens | undefined, rejected: string | undefined): StoredTokens | undefined {
    if (!tokens) return undefined;
    if (rejected !== undefined && tokens.access_token === rejected) return undefined;
    return needsRefresh(tokens, this.now(), this.skewSeconds) ? undefined : tokens;
  }

  private authorizationServer(): Promise<AuthorizationServer> {
    this.server ??= discoverAuthorizationServer(this.serverUrl, this.oauthFetch).catch((error: unknown) => {
      this.server = undefined;
      throw error;
    });
    return this.server;
  }

  private async resolve(rejected: string | undefined): Promise<StoredTokens | undefined> {
    const before = await this.read();
    const ready = this.usable(before.tokens, rejected);
    if (ready) return this.remember(ready);
    if (!before.tokens) return this.remember(undefined);
    if (!before.tokens.refresh_token || !readStoredClient(before.credential.clientInformation)) {
      // Nothing can renew these tokens. Send them unless the server just refused them.
      return this.remember(rejected === undefined ? before.tokens : undefined);
    }
    // Discovery is read-only, so it runs before taking the lock to keep the lock short.
    let server: AuthorizationServer;
    try {
      server = await this.authorizationServer();
    } catch (error) {
      const fallback = this.stillUsableWithoutRefresh(before.tokens, rejected);
      if (fallback) return this.remember(fallback);
      throw error;
    }
    return withFileLock(refreshLockPath(this.serverUrl), () => this.refreshHoldingLock(server, rejected), this.lockOptions);
  }

  private async refreshHoldingLock(server: AuthorizationServer, rejected: string | undefined): Promise<StoredTokens | undefined> {
    // Another process may have refreshed while this one waited for the lock.
    const latest = await this.read();
    const ready = this.usable(latest.tokens, rejected);
    if (ready) return this.remember(ready);
    const client = readStoredClient(latest.credential.clientInformation);
    const spent = latest.tokens?.refresh_token;
    if (!latest.tokens || !spent || !client) {
      return this.remember(rejected === undefined ? latest.tokens : undefined);
    }

    let refreshed: StoredTokens;
    try {
      const response = await refreshAuthorization(server.url, {
        metadata: server.metadata,
        clientInformation: client,
        refreshToken: spent,
        fetchFn: this.oauthFetch,
      });
      refreshed = withTokenMetadata(response, { issuer: server.issuer ?? latest.tokens.issuer, now: this.now() });
    } catch (error) {
      const code = oauthErrorCode(error);
      if (code === "invalid_grant" || code === "invalid_client" || code === "unauthorized_client") {
        return this.remember(await this.discardSpentTokens(spent, code !== "invalid_grant"));
      }
      const fallback = this.stillUsableWithoutRefresh(latest.tokens, rejected);
      if (fallback) return this.remember(fallback);
      throw new CliError(`Could not refresh the Strap sign-in: ${errorMessage(error)}`, 1, error);
    }

    // Compare-and-swap: write only over the refresh token this process spent.
    await updateCredential(this.serverUrl, (current) =>
      readStoredTokens(current.tokens)?.refresh_token === spent
        ? { ...current, tokens: refreshed as unknown as Record<string, unknown> }
        : current,
    );
    return this.remember(refreshed);
  }

  /**
   * The server refused the refresh token. A CLI that predates the lock may have
   * rotated it, so prefer whatever is on disk now; otherwise sign out locally.
   */
  private async discardSpentTokens(spent: string, forgetClient: boolean): Promise<StoredTokens | undefined> {
    let replacement: StoredTokens | undefined;
    await updateCredential(this.serverUrl, (current) => {
      const tokens = readStoredTokens(current.tokens);
      if (tokens && tokens.refresh_token !== spent) {
        replacement = tokens;
        return current;
      }
      return withoutDeadTokens(current, forgetClient);
    });
    return replacement;
  }

  /** After a network failure, keep using a token the server has not refused and the clock says is unexpired. */
  private stillUsableWithoutRefresh(tokens: StoredTokens, rejected: string | undefined): StoredTokens | undefined {
    if (rejected !== undefined) return undefined;
    if (tokens.expires_at !== undefined && tokens.expires_at <= unixSeconds(this.now())) return undefined;
    return tokens;
  }
}

function withBearer(init: RequestInit | undefined, token: string | undefined): RequestInit {
  const headers = new Headers(init?.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  else headers.delete("Authorization");
  return { ...init, headers };
}
