import { stdin as input } from "node:process";
import { CLI_VERSION, DEFAULT_SERVER_URL } from "./constants.js";
import { parseToolArguments } from "./commands/arguments.js";
import { parseGlobalOptions, validateServerUrl } from "./commands/options.js";
import { loadCredential, loadSavedServer, removeCredential, saveServer } from "./config/store.js";
import { CliError, SignInRequiredError } from "./errors.js";
import { connectStrap, type ConnectedStrapClient, listAllPrompts, listAllResources, listAllTools } from "./mcp/client.js";
import { printToolResult, writeJson } from "./terminal/output.js";
import { runInteractive } from "./terminal/interactive.js";
import { isInteractiveTerminal } from "./auth/environment.js";
import { login, type LoginMethod } from "./auth/login.js";
import { revokeTokens } from "./auth/revoke.js";
import { withRefreshLock } from "./auth/session.js";
import { describeConnection, formatConnection } from "./auth/status.js";
import { readStoredClient, readStoredTokens } from "./auth/tokens.js";
import { parseProfileCommand, PROFILE_USAGE, runProfileCommand } from "./profile/command.js";
import { isLocalSkillsCommand, parseSkillsCommand, runLocalSkillsCommand, runSkillsCommand, SKILLS_USAGE } from "./skills/command.js";
import { parseVaultCommand, runVaultCommand, VAULT_USAGE } from "./vault/command.js";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function usage(): string {
  return `Usage: strap [--agent ID] [command]\n\nCommands:\n  login                  Connect through Strap OAuth in your browser\n  login --device         Connect with a code from any device (SSH, headless)\n  logout                 Revoke and remove this connection\n  status                  Show local connection status\n  doctor                  Verify OAuth, MCP, tools, resources, and prompts\n  tools [--json]          List live MCP tools\n  call <tool> [options]   Call an exact MCP tool name\n  resources [--json]      List live MCP resources\n  resource <uri>          Read a resource\n  prompts [--json]        List live MCP prompts\n  prompt <name>           Get a prompt\n  config set server URL   Save a hosted or self-hosted MCP URL\n  skills <action>         Pull, push, sync, and link shared skills\n  profile <action>        Show or sync your always-loaded profile into agent files\n  vault <action>          List Vault folders and secret references\n\nPass --agent ID when an agent invokes the CLI so Strap can attribute usage.\nRun strap with no command for the interactive terminal.\n`;
}

function assertArgumentCount(
  args: string[],
  expected: number,
  commandUsage: string,
): void {
  if (args.length !== expected) throw new CliError(commandUsage, 2);
}

function parsePromptArguments(args: string[]): Record<string, string> | undefined {
  if (args.length === 2) return undefined;
  if (args.length !== 4 || args[2] !== "--args" || !args[3]) {
    throw new CliError("Usage: strap prompt <name> [--args JSON]", 2);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(args[3]) as unknown;
  } catch {
    throw new CliError("Prompt --args must contain a JSON object of string values.", 2);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((value) => typeof value !== "string")
  ) {
    throw new CliError("Prompt --args must contain a JSON object of string values.", 2);
  }
  return parsed as Record<string, string>;
}

const LOGIN_USAGE = "Usage: strap login [--device]";

/** `--no-browser` is an alias for `--device`. */
function parseLoginArguments(args: string[]): { device: boolean } {
  const flags = args.slice(1);
  if (flags.some((flag) => flag !== "--device" && flag !== "--no-browser")) throw new CliError(LOGIN_USAGE, 2);
  return { device: flags.length > 0 };
}

export async function run(argv: string[]): Promise<void> {
  const { args, agent, server, json, quiet } = parseGlobalOptions(argv);
  const command = args[0];

  if (command === "--version" || command === "-v") {
    process.stdout.write(`${CLI_VERSION}\n`);
    return;
  }

  if (command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(usage() + "\n" + SKILLS_USAGE + "\n" + PROFILE_USAGE + "\n" + VAULT_USAGE);
    return;
  }
  if (command === "skills" && [undefined, "help", "--help", "-h"].includes(args[1])) {
    process.stdout.write(SKILLS_USAGE);
    return;
  }
  if (command === "profile" && [undefined, "help", "--help", "-h"].includes(args[1])) {
    process.stdout.write(PROFILE_USAGE);
    return;
  }
  if (command === "profile") parseProfileCommand(args.slice(1));
  if (command === "vault" && [undefined, "help", "--help", "-h"].includes(args[1])) {
    process.stdout.write(VAULT_USAGE);
    return;
  }
  if (command === "skills") parseSkillsCommand(args.slice(1));
  if (command === "skills" && isLocalSkillsCommand(args.slice(1))) {
    await runLocalSkillsCommand(args.slice(1), json);
    return;
  }
  const vaultCommand = command === "vault" ? parseVaultCommand(args.slice(1)) : undefined;
  if (command === "config") {
    if (args.length !== 4 || args[1] !== "set" || args[2] !== "server" || !args[3]) throw new CliError("Usage: strap config set server <URL>", 2);
    const url = validateServerUrl(args[3]);
    await saveServer(url);
    process.stdout.write(`Saved ${url}\n`);
    return;
  }

  if (command === "call" && !args[1]) {
    throw new CliError("Usage: strap call <tool> [options]", 2);
  }
  if (command === "resource") {
    assertArgumentCount(args, 2, "Usage: strap resource <uri>");
  }
  const promptArgs = command === "prompt" ? parsePromptArguments(args) : undefined;
  const loginArgs = command === "login" ? parseLoginArguments(args) : undefined;
  if (["logout", "status", "doctor", "tools", "resources", "prompts"].includes(command ?? "")) {
    assertArgumentCount(args, 1, `Usage: strap ${command}`);
  }

  const configuredServer = server ?? process.env.STRAP_MCP_URL ?? await loadSavedServer() ?? DEFAULT_SERVER_URL;
  const serverUrl = validateServerUrl(configuredServer);
  if (command === "status") {
    const value = describeConnection(serverUrl, await loadCredential(serverUrl));
    if (json) writeJson(value); else process.stdout.write(formatConnection(value));
    return;
  }
  if (command === "logout") {
    // Hold the refresh lock so a concurrent refresh cannot write tokens back after removal.
    const revoked = await withRefreshLock(serverUrl, async () => {
      const credential = await loadCredential(serverUrl);
      let remoteRevoked = false;
      try {
        remoteRevoked = await revokeTokens(serverUrl, readStoredTokens(credential.tokens), readStoredClient(credential.clientInformation));
      } catch { remoteRevoked = false; }
      await removeCredential(serverUrl);
      return remoteRevoked;
    });
    if (json) writeJson({ ok: true, revoked, localCredentialsRemoved: true });
    else process.stdout.write(revoked ? "Disconnected Strap CLI.\n" : "Removed local credentials. Remote revocation could not be confirmed.\n");
    return;
  }
  if (loginArgs) {
    // Keep a working connection; sign in only when no stored credential is accepted.
    let connection: ConnectedStrapClient | undefined;
    let method: LoginMethod | "existing" = "existing";
    try {
      connection = await connectStrap(serverUrl, { quiet, json, agent });
    } catch (error) {
      if (!(error instanceof SignInRequiredError)) throw error;
    }
    if (!connection) {
      method = await login(serverUrl, { method: loginArgs.device ? "device" : "auto", quiet, json });
      connection = await connectStrap(serverUrl, { quiet, json, agent });
    }
    await connection.close();
    if (json) writeJson({ ok: true, server: serverUrl, method });
    else {
      process.stdout.write("Strap CLI is connected.\n");
      if (method === "existing" && !quiet) process.stderr.write("Already signed in. Run `strap logout` first to sign in to another profile.\n");
    }
    return;
  }

  const connection = await connectStrap(serverUrl, { quiet, json, agent, interactive: isInteractiveTerminal() });
  try {
    if (command === "skills") {
      await runSkillsCommand(connection.client, serverUrl, args.slice(1), json);
      return;
    }
    if (command === "profile") {
      await runProfileCommand(connection.client, args.slice(1), json);
      return;
    }
    if (vaultCommand) {
      await runVaultCommand(connection.client, vaultCommand, json);
      return;
    }
    if (command === "tools") {
      const tools = await listAllTools(connection.client);
      if (json) writeJson(tools); else for (const tool of tools) process.stdout.write(`${tool.name.padEnd(30)} ${tool.description ?? ""}\n`);
      return;
    }
    if (command === "resources") {
      const resources = await listAllResources(connection.client);
      if (json) writeJson(resources); else for (const resource of resources) process.stdout.write(`${resource.uri}\t${resource.name}\n`);
      return;
    }
    if (command === "resource") {
      const result = await connection.client.readResource({ uri: args[1] as string });
      if (json) writeJson(result); else for (const content of result.contents) process.stdout.write(`${"text" in content ? content.text : JSON.stringify(content)}\n`);
      return;
    }
    if (command === "prompts") {
      const prompts = await listAllPrompts(connection.client);
      if (json) writeJson(prompts); else for (const prompt of prompts) process.stdout.write(`${prompt.name.padEnd(24)} ${prompt.description ?? ""}\n`);
      return;
    }
    if (command === "prompt") {
      const result = await connection.client.getPrompt({ name: args[1] as string, ...(promptArgs ? { arguments: promptArgs } : {}) });
      writeJson(result);
      return;
    }
    if (command === "doctor") {
      const [tools, resources, prompts] = await Promise.all([listAllTools(connection.client), listAllResources(connection.client), listAllPrompts(connection.client)]);
      const value = { ok: true, server: serverUrl, serverInfo: connection.client.getServerVersion(), protocolInstructions: Boolean(connection.client.getInstructions()), tools: tools.length, resources: resources.length, prompts: prompts.length };
      if (json) writeJson(value); else process.stdout.write(`Connected to ${value.serverInfo?.name ?? "Strap"}.\nTools: ${tools.length}\nResources: ${resources.length}\nPrompts: ${prompts.length}\n`);
      return;
    }

    const tools = await listAllTools(connection.client);
    const toolName = command === "call" ? args[1] : command;
    if (toolName) {
      const tool = tools.find((entry) => entry.name === toolName);
      if (!tool) throw new CliError(`Unknown command or MCP tool: ${toolName}. Run \`strap tools\` to list live tools.`, 2);
      const offset = command === "call" ? 2 : 1;
      let toolTokens = args.slice(offset);
      if (!process.stdin.isTTY && !toolTokens.includes("--args") && !toolTokens.includes("--file")) {
        const stdin = (await readStdin()).trim();
        if (stdin) toolTokens = ["--args", stdin, ...toolTokens];
      }
      const toolArgs = await parseToolArguments(toolTokens, tool.inputSchema);
      const result = await connection.client.callTool({ name: tool.name, arguments: toolArgs });
      printToolResult(result, json);
      if (result.isError) throw new CliError("The Strap tool returned an error.", 3);
      return;
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new CliError("Interactive mode requires a terminal. Use `strap --help` for scriptable commands.", 2);
    await runInteractive(connection.client, tools);
  } finally {
    await connection.close();
  }
}
