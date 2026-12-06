<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/assets/brand/brandmark-email-dark.png">
    <img alt="Strap" src="public/assets/brand/brandmark-email.png" width="208">
  </picture>
</h1>

**Bootstrap your agents with context, skills, and keys.**

Pack durable context once. Every connected agent reads it before meaningful work and proposes focused improvements as it learns.

[Home](https://strap.bvdm.ai) | [Docs](https://strap.bvdm.ai/docs) | [Pricing](https://strap.bvdm.ai/pricing) | [Stack](https://strap.bvdm.ai/stack) | [Privacy](https://strap.bvdm.ai/privacy)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![TanStack Start on Vite](https://img.shields.io/badge/TanStack%20Start-Vite-black)](https://tanstack.com/start)
[![MCP](https://img.shields.io/badge/protocol-MCP%20%2B%20OAuth%202.1-8A2BE2)](https://strap.bvdm.ai/docs)

</div>

## What is Strap?

Strap maintains one compact, curated personal context profile in plain Markdown. Claude, ChatGPT, Codex, Cursor, Devin, and any compatible MCP client can read it before responding. Agents propose narrow updates as they learn durable facts, and section permissions decide whether a change applies directly or waits for review.

Strap is not a notes app, journal, chat-memory store, or generic AI wrapper. The profile stays small, current, specific, permission-aware, and worth reading.

The resource model extends beyond context:

- Context gives agents durable personal or company knowledge.
- Skills provide reusable workflows and capabilities.
- Secrets remain server-side and are revealed only through explicit, permission-aware flows.
- Environments and agent connections determine where those resources are available.

Personal Strap is the core one-user product. Company Strap applies the same model to a governed workspace with roles, per-section permissions, attribution, and invites.

Strap is built on [Creed](https://creed.md), the foundation for its curated personal context model and collaboration with connected agents.

## Current capabilities

- `/file` keeps Personal and Company profiles compact, reviewable, permission-aware, and exportable as Markdown.
- `/connections` supports browser OAuth and device authorization. Headless workflows can create a scoped `strap_key_` key whose plaintext is shown once; each key is bound to one Personal or Company profile and a maximum access mode. Existing `creed_key_` credentials remain accepted.
- `/vault` stores secret values encrypted in Postgres. Ordinary lists, logs, and agent context expose metadata or `secret://` references only; plaintext is returned solely through an explicit, audited reveal.
- The [Varlock provider](packages/varlock-strap-plugin/README.md) resolves Vault items into an application's environment. API keys opt into grants for Vault folders or individual secrets, and those grants can be edited or the key rotated without starting over. `strap vault` and the `strap_list_vault_items` MCP tool find secrets by name and print their references; neither returns values.
- `@bvdm/strap` is the primary terminal client. It discovers the live MCP contract and uses browser OAuth login. Device authorization and scoped API-key authentication are server capabilities; the CLI does not yet implement those login paths.
- The current product has no paid plans. Self-hosted operation still requires Postgres and Better Auth and any optional provider credentials used by enabled integrations.

Live product and protocol guidance is available in [Docs](https://strap.bvdm.ai/docs).

## Quickstart

Prerequisites: Node.js 22+ and Docker. Full setup and import rehearsal instructions are in [db/README.md](db/README.md).

```bash
git clone https://github.com/MajesteitBart/Strap.git strap
cd strap
npm ci
cp .env.example .env.local
# Configure the secrets below before starting the application.
npm run db:up
npm run db:migrate
npm run dev
```

Minimum .env.local:

```bash
NEXT_PUBLIC_SITE_URL=http://localhost:3000
DATABASE_URL=postgresql://strap:strap-local-only@127.0.0.1:55433/strap
BETTER_AUTH_URL=http://localhost:3000
BETTER_AUTH_SECRET=<independent-random-secret-at-least-32-characters>
STRAP_ENCRYPTION_SECRET=<32-byte-base64-secret>
STRAP_VAULT_SECRET=<independent-32-byte-base64-secret>
STRAP_MAINTENANCE_SECRET=<independent-32-byte-base64-secret>
```

Configure Resend for verification/reset emails. Google and X use their own optional OAuth credentials. Never copy the example placeholders as real secrets.

New configuration uses `STRAP_ENCRYPTION_SECRET`; existing `CREED_ENCRYPTION_SECRET` remains a lower-priority fallback. Canonical direct APIs live under `/api/strap/**`, and MCP discovery uses Strap tools, prompts, and `strap://profile`. `/api/creed/**`, `creed_*`, `creed://profile`, and other lower-level Creed identifiers remain compatibility contracts.

Every optional variable is documented in [`.env.example`](./.env.example). Never commit `.env.local`.

To run Strap as a Docker container behind Coolify or another reverse proxy, follow [docs/coolify.md](docs/coolify.md).

Apply reviewed Drizzle migrations before deploying application changes. Existing installations moving from the previous backend require the scripted import rehearsal and a separate cutover window; this branch has only been exercised locally.

Installations with subscriptions from the retired paid plans can keep `STRIPE_SECRET_KEY` configured for owner-only status and cancellation in Account settings (personal plans) and Company Strap settings (company plans). This schedules cancellation at the end of the billing period and preserves profile data. Without the key, affected users receive a support link. Checkout and billing webhooks remain retired.
Account and Company deletion require live confirmation that any recorded legacy subscription has ended or is scheduled to cancel, so deletion cannot discard a subscription that may still renew.

## Connect an agent

Open `/connections` and add `https://strap.bvdm.ai/mcp` as a custom MCP server. Strap provides OAuth 2.1 authorization and first-class setup for Claude Code, Codex, Cursor, ChatGPT, Devin, OpenClaw, Hermes, OpenCode, Factory, Manus, and custom agents.

Connections never inherit broader access than their user. OAuth tokens and modern API keys resolve one explicit Personal or Company profile, then the selected connection mode can only narrow live membership and per-section permissions. Hidden sections are omitted server-side.

For terminal and coding-agent workflows, use the separate Strap CLI package:

```bash
npx @bvdm/strap
npx @bvdm/strap --agent codex call read_strap --json
```

The CLI discovers tools, resources, and prompts from the live MCP server. Its configuration is isolated from the legacy `creed-cli` package.

## Files and compatibility

- New exports and GitHub integrations default to `strap.md`.
- Existing integrations keep their stored path, including `creed.md`.
- Reads can fall back from `strap.md` to `creed.md` for legacy repositories.
- Pushes never create a competing `strap.md` beside an existing legacy profile without an explicit migration.
- `https://creed.md` remains an MCP/OAuth compatibility origin during the migration window. It must serve protocol endpoints directly, not rely on blanket redirects.

## Stack

| Layer | Choice |
|---|---|
| Framework | TanStack Start on Vite, React 19, strict TypeScript |
| UI | Tailwind CSS v4, shadcn/ui, Tiptap, Motion |
| Backend | Postgres 17, Drizzle, Better Auth, explicit authorization and encrypted Vault |
| Feedback | Connected agents propose updates for user review; no in-app LLM calls |
| Sync | GitHub push/pull with lossless Markdown round trips |
| Agent access | OAuth 2.1, MCP, scoped API keys, and `@bvdm/strap` |

Full tour: [strap.bvdm.ai/stack](https://strap.bvdm.ai/stack).

## Repository map

```text
src/routes/             page and server routes (TanStack Start file routes)
server/                 API, OAuth, and MCP request handlers
components/             product, marketing, auth, and shared UI
lib/                    domain, persistence, authorization and integrations
packages/strap/         @bvdm/strap CLI package
packages/varlock-strap-plugin/  Varlock provider for explicitly granted Vault secrets
packages/creed-cli/     legacy CLI compatibility package
skills/use-strap/        portable agent skill for connecting to and using Strap
db/schema/              Drizzle application and auth schema
db/migrations/          squashed baseline and future forward-only migrations
tests/                  Node contract and logic tests
```

Canonical implementation paths use `components/strap`, `src/routes/_app`, and `lib/strap-*`. Narrow `lib/creed-*` re-export shims and the `/api/creed` alias routes remain where source or protocol compatibility requires them.

## Commands

```bash
npm run dev
npm test
npx tsc --noEmit -p .
npm run lint
npm run build
npm start          # serve the build like production: static files first, then the server

npm --prefix packages/strap run typecheck
npm --prefix packages/strap test
npm pack ./packages/strap --dry-run
```

## Contributing and security

Read [`CONTRIBUTING.md`](./CONTRIBUTING.md) before opening a pull request. Coding agents should follow [`AGENTS.md`](./AGENTS.md).

Report vulnerabilities privately using the process in [`SECURITY.md`](./SECURITY.md).

## Shared skills

Install the portable [`use-strap` skill](skills/use-strap/SKILL.md) to teach an agent how to read Personal and Company context, use shared skills, configure Varlock, and update Strap. See [installation and setup gaps](skills/README.md) for distribution commands and the remaining work toward managed `AGENTS.md` files across devices.

Open `/skills` to create or import a standard SKILL.md folder, edit its files, publish a version, and restore earlier versions. Skills belong to the active Personal or Company profile. Company members can use them; owners and admins publish. Connected agents discover skills through `strap_list_skills` and read relevant instructions with `strap_get_skill`. MCP clients that support the [Skills extension](https://skills.extensions.modelcontextprotocol.io/specification/beta/skills) (`io.modelcontextprotocol/skills`) discover the same active skills natively: `skills/list` and `skills/get` return each skill's frontmatter with a SHA-256 manifest of its files, and `resources/read` serves every file as `skill://<name>/<path>`. SKILL.md frontmatter is limited to 16 KiB and must read the same under YAML 1.1 and 1.2, so quote numeric or boolean keys and values such as yes, on, or dates. A connection serves the skills of the profile it was granted, Personal first. The MCP endpoint accepts protocol versions 2026-07-28, 2025-11-25 and 2025-06-18. Each profile holds up to 250 skills and 128 MiB for current bundles and saved versions; oldest history is removed first, with up to 20 versions per skill. New Personal profiles start with a `setup-strap` skill that walks an agent through setting up a device. Browser folder imports require you to check executable file settings before publishing.

The Strap CLI 0.2.0 syncs bundles across devices:

```bash
strap skills push ./my-skill
strap skills sync --target codex --global
strap skills sync --target claude --global
```

Sync checks for conflicts and preserves replaced files outside agent skill directories. Use separate directories for each profile, and `--dry-run` to preview a sync. Scripts and assets are copied without execution. `strap skills push <dir> --all --skip-invalid` publishes a whole skills folder and reports the skills it leaves out, and `strap skills link --targets claude,gemini` links one canonical skills folder into other agents. See [the CLI guide](packages/strap/README.md#shared-skills) for limits, directory choices, and conflict recovery.

## License

[MIT](./LICENSE)
