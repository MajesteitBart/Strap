import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { FetchLike } from "../auth/discovery.js";
import { login, type LoginOptions } from "../auth/login.js";
import { CredentialSession, type CredentialSessionOptions } from "../auth/session.js";
import { CLI_VERSION } from "../constants.js";
import { CliError, SignInRequiredError } from "../errors.js";

export { assertValidOAuthState } from "../auth/login.js";

export type ConnectedStrapClient = {
  client: Client;
  session: CredentialSession;
  close(): Promise<void>;
};

export type ConnectOptions = {
  quiet?: boolean;
  json?: boolean;
  agent?: string;
  /**
   * Allow an interactive sign-in when no stored credential works. Off for
   * agents and scripts, which get SignInRequiredError right away.
   */
  interactive?: boolean;
  fetchFn?: FetchLike;
  session?: Omit<CredentialSessionOptions, "fetchFn">;
  login?: (serverUrl: string, options: LoginOptions) => Promise<unknown>;
};

async function openConnection(serverUrl: string, options: ConnectOptions): Promise<ConnectedStrapClient> {
  const session = new CredentialSession(serverUrl, {
    ...options.session,
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
  });
  const client = new Client({ name: "strap-cli", version: CLI_VERSION }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(serverUrl), {
    fetch: session.fetch,
    requestInit: options.agent
      ? { headers: { "X-Strap-CLI-Agent": options.agent } }
      : undefined,
  });
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
  return { client, session, close: () => client.close() };
}

/**
 * Connects to the Strap MCP server with the stored credentials, renewing them
 * when needed. Without working credentials it signs in interactively when
 * `interactive` is set, and otherwise throws SignInRequiredError.
 */
export async function connectStrap(serverUrl: string, options: ConnectOptions = {}): Promise<ConnectedStrapClient> {
  try {
    return await openConnection(serverUrl, options);
  } catch (error) {
    if (!(error instanceof SignInRequiredError) || !options.interactive) throw error;
  }
  await (options.login ?? login)(serverUrl, {
    method: "auto",
    quiet: Boolean(options.quiet),
    json: Boolean(options.json),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
  });
  return openConnection(serverUrl, options);
}

export async function listAllTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor && seenCursors.has(cursor)) throw new CliError("The MCP server repeated a tools cursor.");
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  return tools;
}

export async function listAllResources(client: Client) {
  const resources: Awaited<ReturnType<Client["listResources"]>>["resources"] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listResources(cursor ? { cursor } : undefined);
    resources.push(...page.resources);
    cursor = page.nextCursor;
    if (cursor && seenCursors.has(cursor)) throw new CliError("The MCP server repeated a resources cursor.");
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  return resources;
}

export async function listAllPrompts(client: Client) {
  const prompts: Awaited<ReturnType<Client["listPrompts"]>>["prompts"] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listPrompts(cursor ? { cursor } : undefined);
    prompts.push(...page.prompts);
    cursor = page.nextCursor;
    if (cursor && seenCursors.has(cursor)) throw new CliError("The MCP server repeated a prompts cursor.");
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  return prompts;
}
