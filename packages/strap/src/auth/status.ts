import type { StoredCredential } from "../config/store.js";
import { type AuthStatus, authStatus, clientIdPrefix, readStoredClient, readStoredTokens, unixSeconds } from "./tokens.js";

/** Non-secret connection diagnostics for `strap status`. Never includes tokens. */
export type ConnectionStatus = {
  connected: boolean;
  server: string;
  auth: AuthStatus;
  expiresAt: string | null;
  clientRegistered: boolean;
  clientId: string | null;
  tokensStored: boolean;
  refreshTokenStored: boolean;
  issuer: string | null;
};

export function describeConnection(serverUrl: string, credential: StoredCredential, now = Date.now()): ConnectionStatus {
  const tokens = readStoredTokens(credential.tokens);
  const client = readStoredClient(credential.clientInformation);
  const auth = authStatus(tokens, { canRefresh: Boolean(client), now });
  return {
    connected: Boolean(client) && (auth === "valid" || auth === "refreshable" || auth === "unknown"),
    server: serverUrl,
    auth,
    expiresAt: tokens?.expires_at !== undefined ? new Date(tokens.expires_at * 1000).toISOString() : null,
    clientRegistered: Boolean(client),
    clientId: client ? clientIdPrefix(client.client_id) : null,
    tokensStored: Boolean(tokens),
    refreshTokenStored: Boolean(tokens?.refresh_token),
    issuer: tokens?.issuer ?? null,
  };
}

function remaining(expiresAt: string, now: number): string {
  const seconds = unixSeconds(Date.parse(expiresAt)) - unixSeconds(now);
  if (seconds < 90) return `${Math.max(seconds, 0)} seconds`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return `${minutes} minutes`;
  return `${Math.round(minutes / 60)} hours`;
}

const SIGN_IN_HINT = "Run `strap login` or `strap login --device`.";

export function formatConnection(status: ConnectionStatus, now = Date.now()): string {
  const auth: Record<AuthStatus, string> = {
    valid: status.expiresAt ? `valid, access token expires in ${remaining(status.expiresAt, now)}` : "valid",
    refreshable: "refreshable, renews automatically on the next command",
    expired: `expired. ${SIGN_IN_HINT}`,
    unknown: "unknown expiry, checked on the next command",
    signed_out: `signed out. ${SIGN_IN_HINT}`,
  };
  const lines = [
    status.connected ? "Connected" : "Not connected",
    `Server: ${status.server}`,
    `Auth: ${auth[status.auth]}`,
  ];
  if (status.clientId) lines.push(`Client: ${status.clientId}`);
  return `${lines.join("\n")}\n`;
}
