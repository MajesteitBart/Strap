import open from "open";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthClientProvider, OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import { CliError } from "../errors.js";
import { loadCredential, updateCredential, type StoredCredential } from "../config/store.js";
import { cliClientMetadata } from "./discovery.js";
import { readStoredClient, withTokenMetadata } from "./tokens.js";

export type BrowserLauncherHandle = {
  exitCode: number | null;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
  off(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
};
export type OpenBrowser = (url: string) => Promise<BrowserLauncherHandle | void>;

export const openInBrowser: OpenBrowser = async (url) => {
  return open(url, { wait: false });
};

/**
 * Drives the browser (authorization code + PKCE) login through the MCP SDK.
 *
 * It is used only to sign in. It never hands the SDK a refresh token, because
 * the SDK refreshes without a cross-process lock; CredentialSession owns
 * refresh. Every save updates only its own fields in credentials.json, so a
 * login never overwrites tokens that another process rotated meanwhile.
 */
export class StrapOAuthProvider implements OAuthClientProvider {
  private credential: StoredCredential = {};
  private discovery: OAuthDiscoveryState | undefined;
  private launchFailed = false;
  private launchFailureResolve: (() => void) | undefined;
  private readonly launchFailurePromise: Promise<void>;
  private cleanupLauncher: (() => void) | undefined;

  constructor(
    private readonly serverUrl: string,
    readonly redirectUrl: string,
    private readonly quiet: boolean,
    private readonly openBrowser: OpenBrowser = openInBrowser,
    private readonly now: () => number = Date.now,
  ) {
    this.launchFailurePromise = new Promise<void>((resolve) => {
      this.launchFailureResolve = resolve;
    });
  }

  async load(): Promise<void> {
    this.credential = await loadCredential(this.serverUrl);
  }

  /** True when the browser could not be launched, so the caller should switch to the device flow. */
  get browserLaunchFailed(): boolean {
    return this.launchFailed;
  }

  /** Resolves if the browser launcher exits nonzero or errors asynchronously after spawn. */
  waitForBrowserLaunchFailure(): Promise<void> {
    return this.launchFailurePromise;
  }

  /** Detaches any pending launcher listeners once the login attempt finishes. */
  disposeLauncher(): void {
    this.cleanupLauncher?.();
    this.cleanupLauncher = undefined;
  }

  private markLaunchFailed(): void {
    if (this.launchFailed) return;
    this.launchFailed = true;
    this.disposeLauncher();
    this.launchFailureResolve?.();
  }

  get clientMetadata(): OAuthClientMetadata {
    return cliClientMetadata(this.redirectUrl);
  }

  async state(): Promise<string> {
    const state = crypto.randomUUID();
    await this.update((current) => ({ ...current, oauthState: state }));
    return state;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return readStoredClient(this.credential.clientInformation);
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    await this.update((current) => ({
      ...current,
      clientInformation: clientInformation as unknown as Record<string, unknown>,
    }));
  }

  /** Always undefined: see the class comment. */
  tokens(): OAuthTokens | undefined {
    return undefined;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const stored = withTokenMetadata(tokens, { issuer: this.issuer(), now: this.now() });
    await this.update(({ codeVerifier: _verifier, oauthState: _state, ...current }) => ({
      ...current,
      tokens: stored as unknown as Record<string, unknown>,
    }));
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.discovery = state;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.discovery;
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    try {
      const handle = await this.openBrowser(authorizationUrl.toString());
      if (handle && typeof handle === "object") {
        if (typeof handle.exitCode === "number" && handle.exitCode !== 0) {
          this.markLaunchFailed();
          return;
        }
        const onError = () => this.markLaunchFailed();
        const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
          if (signal !== null || (code !== null && code !== 0)) this.markLaunchFailed();
        };
        handle.once("error", onError);
        handle.once("exit", onExit);
        this.cleanupLauncher = () => {
          handle.off("error", onError);
          handle.off("exit", onExit);
        };
      }
    } catch {
      this.markLaunchFailed();
      return;
    }
    if (!this.quiet) {
      process.stderr.write(
        `Authorize Strap CLI in your browser:\n${authorizationUrl.toString()}\n` +
          "No browser on this machine? Press Ctrl+C and run `strap login --device`.\n",
      );
    }
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.update((current) => ({ ...current, codeVerifier }));
  }

  codeVerifier(): string {
    if (!this.credential.codeVerifier) throw new CliError("The OAuth code verifier is missing. Start login again.");
    return this.credential.codeVerifier;
  }

  expectedState(): string | undefined {
    return this.credential.oauthState;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "discovery") {
      this.discovery = undefined;
      return;
    }
    await this.update((current) => {
      if (scope === "all") return undefined;
      const next = { ...current };
      if (scope === "client") delete next.clientInformation;
      if (scope === "tokens") delete next.tokens;
      if (scope === "verifier") delete next.codeVerifier;
      return next;
    });
  }

  private issuer(): string | undefined {
    const issuer = this.discovery?.authorizationServerMetadata?.issuer;
    return typeof issuer === "string" && issuer ? issuer : undefined;
  }

  private async update(change: (current: StoredCredential) => StoredCredential | undefined): Promise<void> {
    this.credential = await updateCredential(this.serverUrl, change);
  }
}
