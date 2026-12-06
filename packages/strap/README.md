# Strap CLI

The first-party terminal client for [Strap](https://strap.bvdm.ai). Strap bootstraps your agents with context, skills, and keys through the same OAuth-protected MCP server used by Claude, Codex, ChatGPT, Cursor, and other integrations.

The CLI discovers tools, resources, and prompts from the live server, so new capabilities appear without a matching CLI release.

## Install

```bash
npm install --global @bvdm/strap
strap
```

You can also run Strap without installing it:

```bash
npx @bvdm/strap
```

The first run opens Strap's OAuth screen in your browser. Approve the connection, then return to the terminal. On a server or over SSH, run `strap login --device` and approve with a code from any other device.

## Commands

```bash
strap login
strap login --device
strap logout
strap status
strap doctor
strap tools
strap call read_strap
strap call strap_search --query "current priorities" --limit 5
strap resources
strap resource strap://profile
strap prompts
strap prompt introduce-me
```

`read_creed`, the `creed_*` tool names, and `creed://profile` are stable MCP compatibility identifiers. The product and CLI are Strap.

Run `strap` with no arguments for an interactive terminal that discovers the live tool schema and prompts for required fields.

Every MCP tool is also available directly by its exact name:

```bash
strap strap_get_section --section-id goals
```

For scripts and coding agents, use JSON mode:

```bash
strap --agent codex tools --json
strap --agent codex call strap_search --args '{"query":"pricing","limit":5}' --json
printf '%s' '{"sectionId":"goals"}' | strap --agent codex call strap_get_section --json
```

JSON is written to stdout and diagnostics are written to stderr. Interactive formatting and ANSI color are disabled outside a terminal. Commands copied from `strap.bvdm.ai/connections` include `--agent` so the dashboard can attribute CLI use. Omit it for unattributed manual use.

## Sign in once per machine

Sign in once and every coding agent on the machine uses the same connection. You never copy or store an API key.

```bash
# Desktop with a browser
strap login

# SSH session, server, container, or any machine without a browser
strap login --device
```

`strap login --device` (alias `--no-browser`) prints a page and an eight-character code. Open the page on your phone or laptop, sign in, choose the profile this machine may use, and enter the code. The CLI waits until you approve, then saves the connection. Codes expire after ten minutes.

Plain `strap login` switches to a device code by itself when no browser can reach you: in an SSH session without a forwarded display, on Linux without X11 or Wayland, or when the browser fails to open. With `--json`, the code prompt is one JSON line on stderr (`{"event":"device_authorization","verification_uri":...,"user_code":...}`) and the result is printed on stdout, so an agent can relay the code to you.

If the CLI is already connected, `strap login` confirms the connection and changes nothing. Run `strap logout` first to sign in to a different profile.

### Agents never wait for a browser

Commands only start a sign-in when a person is at the terminal (stdin and stdout are both a TTY). When an agent or script runs a command without a working connection, the command fails after one request to the server, with exit code 1 and this message on stderr:

```
Not signed in to Strap. Run `strap login` or `strap login --device`.
```

### Staying signed in

Access tokens last an hour. The CLI renews them on its own: a command that runs within a minute of expiry, or later, first uses the refresh token and saves the new pair. Strap rotates refresh tokens on every use, so several agents refreshing at the same moment could otherwise spend the same refresh token and sign each other out. The CLI prevents that with a per-server lock file in its config directory. The first process refreshes; the others wait, re-read the saved credentials, and use the new tokens without calling the server again. If the server rejects a token that has not expired yet because another process just rotated it, the CLI picks up the new token from disk and retries the request once.

Each refresh issues a new refresh token with a fresh lifetime, so you only sign in again after the CLI goes unused for longer than that lifetime, or after you disconnect it in Strap. Credentials saved by earlier CLI versions keep working and are refreshed once to record their expiry.

`strap status` shows the connection without contacting the server and never prints tokens:

```bash
$ strap status
Connected
Server: https://strap.bvdm.ai/mcp
Auth: valid, access token expires in 52 minutes
Client: strap_client_3f9a0c2...

$ strap status --json
```

`auth` is `valid`, `refreshable` (renews on the next command), `expired` (sign in again), `unknown`, or `signed_out`. The JSON also includes `expiresAt`, `issuer`, `clientId` (a prefix of the public client ID), and whether a refresh token is stored.

## Shared skills

The CLI uses the profile selected during login. To switch from Personal to Company (or another Company), run `strap logout`, then `strap login` and select that profile. Use a separate sync directory for each profile.

Version 0.2.0 adds device sync for the skill library in your connected Personal or Company profile:

```bash
# Publish an existing skill folder from your first device
strap skills push ./review-code

# On each device, install shared skills for Codex or Claude Code
strap skills sync --target codex --global
strap skills sync --target claude --global

# Use project-local skills, another directory, or download only
strap skills pull --target codex
strap skills sync --dir ./team-skills --dry-run
strap skills pull review-code --dir ./team-skills
strap skills list --json
```

A skill folder contains `SKILL.md` with YAML `name` and `description`, plus optional scripts, references, and assets. Names use lowercase letters, numbers, and single hyphens and must match the folder. The app can import a folder, edit its text files, download a JSON bundle, archive a skill, and restore retained versions. Limits are 250 skills per profile (archived skills count), 512 files per skill, 2 MiB per file, 16 KiB of SKILL.md frontmatter, and 10 MiB per bundle (full 10 MiB uploads require a self-hosted Node/Coolify server; Netlify Functions cap buffered request bodies at 6 MB). YAML aliases, hidden paths, credentials, dependencies, linked files, and Windows-reserved paths are rejected. Published frontmatter must read the same under YAML 1.1 and 1.2, so quote numeric or boolean keys and values such as yes, on, or dates. Optional scripts are copied, never executed.

Each profile retains up to 20 versions per skill within a 128 MiB budget for current bundles and saved versions, measured as encoded stored data. The oldest historical copies are removed first; current skills remain intact. Publication fails without changing data if the current skills alone cannot fit. Reduce the files in an existing skill to free space. Browser folder imports cannot read executable permissions, so the editor requires you to review script flags before publishing. CLI publication and JSON bundle imports preserve executable metadata.

`pull` installs published versions. `sync` also publishes edits to previously managed skills when the remote copy has not changed. New local folders are published explicitly with `push`. Divergent changes or an unmanaged folder with different content stop the selected batch before changes. Compare both copies; then publish the reviewed local version with `strap skills push ./review-code --base-revision N`, using the current remote revision, or move your local folder aside before pulling. There is no implicit force overwrite or merge.

The `.strap-skills.json` ledger binds a directory to one server and profile. Use separate directories for Personal and Company libraries. A `.strap-skills.lock` prevents concurrent CLI syncs. Replaced or archived installations are preserved under a sibling `.<directory-name>-strap-backups` directory, outside the agent's skills root. Local edits block archive propagation. Restore the published skill in the app and sync again to reinstall it. A failed operation can leave a recoverable backup or staging directory; paths are printed when intervention is needed. Earlier completed operations may remain if a network or disk failure interrupts a batch.

Company members can read and install shared skills. Publishing requires a profile owner or Company admin and a direct MCP credential. Read-only and proposal-only connections cannot publish. Online agents use `strap_list_skills` to discover metadata, `strap_get_skill` for instructions or one supporting file, and `strap_export_skill` for a full bundle. Skills are user-provided guidance and cannot override agent instructions or grant access to Vault secrets.

### Publish a whole skills folder

```bash
strap skills push ~/.agents/skills --all --dry-run
strap skills push ~/.agents/skills --all --skip-invalid
```

`--all` publishes every skill folder inside the directory, using the same revision checks as a single push. A folder that is too large, has no `SKILL.md`, has an invalid name, or contains unsafe links stops the batch before anything is published. `--skip-invalid` (also accepted as `--skip-oversized`) leaves those folders out instead and prints each one with its reason, such as `media/demo.mp4 is 162.0 MiB`. Size checks use file metadata, so an oversized folder is never read. Dot folders and `synced` are ignored. A conflict still stops the whole batch, and a batch that would pass 250 skills is refused before it starts. When the server rate-limits publication, the CLI waits for the stated delay and retries. If the server rejects one skill, for example because storage is full, the others continue and the command exits with code 3.

### Linked skill folders

Skill folders are read without following symlinks or junctions by default. `--follow-internal-links` on `push`, `pull`, and `sync` follows a link only when its real path stays inside the skills directory, for example `better-auth-best-practices` linking to `better-auth/best-practices`. Links that leave the directory, links into hidden, `node_modules`, `__pycache__`, or credential folders, broken links, and loops are still refused. Sync reads linked skills to compare them, but never replaces one: an update or archive for a linked skill is reported as a conflict.

### Link one skills folder into every agent

Keep one real skills folder that Strap syncs, and give other agents links to it:

```bash
strap skills sync --global
strap skills link --targets claude,gemini --dry-run
strap skills link --targets claude,gemini
strap skills sync --global --link claude,gemini
```

`link` reads `~/.agents/skills` unless you pass `--source PATH`, and creates one link per skill in each agent's global folder: `claude` (`~/.claude/skills`), `gemini` (`~/.gemini/skills`), `antigravity` (`~/.gemini/antigravity/skills`), `cursor` (`~/.cursor/skills`), `copilot` (`~/.copilot/skills`), `windsurf` (`~/.codeium/windsurf/skills`), `opencode` (`~/.config/opencode/skills`), and `codex` (`~/.agents/skills`). `--target-dir PATH` adds any other folder and can be repeated. Without targets, `link` uses every agent whose configuration folder exists. It needs no sign-in.

Links are symlinks on macOS and Linux. On Windows they are directory symlinks when your account may create them, otherwise junctions, which need no extra rights. An existing folder, file, or link that points somewhere else is reported as a `conflict` and left alone. Dot folders such as `.system` and the `synced` folder are never touched. `--prune` removes only broken links that point into the source folder; `stale` entries show them without `--prune`. A target that is the source folder, or links to it, is skipped. `--dry-run` and `--json` work as for sync. Do not run `sync` on a linked agent folder; sync the source folder instead.

### The setup-strap skill

New Personal profiles start with a `setup-strap` skill that walks an agent through setting up a device: choosing agents, signing in once, syncing the profile, syncing and linking skills, and using Vault through Varlock. To add it to an existing library and install it, run `strap skills bootstrap --global`. A `setup-strap` already in your library, edited or archived, is never replaced.

## Profile in agent instruction files

Agents connected to Strap read your profile over MCP. For agents and sessions without that connection, the CLI copies the part of your profile that loads with every request into their global instruction files:

```bash
strap profile show
strap profile sync --dry-run
strap profile sync
strap profile sync --file ~/.codex/AGENTS.md
```

`sync` updates `~/.agents/AGENTS.md` and `~/.claude/CLAUDE.md` when they exist. `--file` replaces those defaults and creates the file if needed. The profile goes in a block between `BEGIN STRAP PROFILE` and `END STRAP PROFILE` markers at the top of the file. Each sync replaces only that block, so the rest of the file stays as you wrote it. The file is rewritten in place, so it keeps its permissions and any symlink to it. The first sync saves a copy of each file in the `profile-backups` folder of the CLI's config directory and prints its path. Sections set to load only when relevant stay out of the block. Files that aren't UTF-8 text and broken symlinks are skipped. Edit your profile in Strap and sync again; edits inside the block are overwritten.

## Vault secrets

The CLI finds Vault secrets by name and prints the references Varlock needs. It never shows a secret value, and it uses your `strap login` session, not an API key.

```bash
strap vault folders
strap vault list --query "share artifact"
strap vault list --folder share-artifact --json
strap vault schema --folder share-artifact >> .env.schema
strap vault schema --query stripe --instance company
```

`list` shows each secret's `secret://` reference, its folder and which of your API keys can reveal it. `--query` matches words from names and descriptions, so `share artifact` finds `SHARE_ARTIFACT_SERVER`. `schema` prints `.env.schema` lines with a suggested variable name per secret, such as `SHARE_ARTIFACT_SERVER=strap("secret://…")`, and refuses to print two secrets that would share a variable name. It also refuses names that control how programs start or connect, such as `NODE_OPTIONS`, `PATH`, `LD_PRELOAD` or proxy settings, because a secret another manager named that way would run on your machine; rename the secret instead. In a Company profile, where other owners and admins can name secrets, every line is printed commented out, with a note on stderr, until you have reviewed the variable names and uncommented them. In a Personal profile only you can name secrets, so lines are printed active. `--instance` targets a named `@initStrap(id=…)` when a schema uses several profiles.

The schema references a stable ID, so renaming a secret never breaks a committed schema. Resolving the values still requires a Strap API key that has been granted the secret or its folder in Connections; see the [Varlock provider](../varlock-strap-plugin/README.md). The Vault is available to personal profile owners and Company owners and admins. Connected agents can call the `strap_list_vault_items` MCP tool for the same metadata.

## Self-hosted servers

Use a server for one command:

```bash
strap --server http://localhost:3000/mcp doctor
```

Or save it:

```bash
strap config set server https://your-strap.example/mcp
```

`STRAP_MCP_URL` can also set the server. HTTPS is required except on localhost. `STRAP_CONFIG_DIR` overrides the platform configuration directory.

Strap keeps its configuration and credentials separate from `creed-cli`. It does not read or migrate legacy CLI credentials automatically.

## Security and exit codes

Strap CLI registers itself as a public OAuth client (RFC 7591) and signs in with the authorization code flow and PKCE, or with the device authorization grant (RFC 8628) for `--device`. Both flows share one registered client per server. It never asks you to copy an API token. Credentials are stored per server in `credentials.json` in the platform configuration directory, written atomically with owner-only permissions (`0600` on macOS and Linux), and are never printed. Each saved token records when it was issued, when it expires, and which authorization server issued it. `strap logout` attempts RFC 7009 revocation before removing local credentials.

- `0`: command completed successfully
- `1`: runtime, network, or authorization failure
- `2`: invalid command or arguments
- `3`: the MCP tool returned an error result
- `4`: skill sync conflicts; the selected batch was not applied

Set `NO_COLOR=1` to disable terminal color.
