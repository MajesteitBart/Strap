# Deploying Strap on Coolify

The repository's `Dockerfile` builds the app and runs `scripts/serve.mjs` as a long-running Node server on port 3000. Coolify's Traefik proxy terminates TLS and forwards requests to the container. The same image runs on any Docker host behind a reverse proxy.

## Create the application

1. Add the repository as a Coolify application with the **Dockerfile** build pack.
2. Set **Ports Exposes** to `3000` and attach the public domain, for example `https://strap.example.com`.
3. Add the build and runtime variables below, then deploy.

The image runs as the unprivileged `node` user and defines a health check on `/api/health`. That endpoint answers 200 whenever the server responds and reports database and auth health in its JSON body, so a database outage does not restart the container.

`docker stop` sends SIGTERM. The server stops accepting connections, lets open requests finish for up to 8 seconds, then exits before Docker's 10-second kill.

## Build variables

Vite inlines `NEXT_PUBLIC_*` values into browser code and prerendered pages, and `STRAP_CSP_ENFORCE` shapes the static `_headers` file. Mark these as **build variables** in Coolify. The build fails when `NEXT_PUBLIC_SITE_URL` is missing.

| Variable | Notes |
| --- | --- |
| `NEXT_PUBLIC_SITE_URL` | Required. The exact public https origin, without a trailing slash. Also set it at runtime. |
| `NEXT_PUBLIC_CONTACT_EMAIL`, `NEXT_PUBLIC_TWITTER_URL`, `NEXT_PUBLIC_INSTAGRAM_URL`, `NEXT_PUBLIC_GITHUB_URL`, `NEXT_PUBLIC_RELEASE_SHA` | Optional branding and status values. |
| `STRAP_CSP_ENFORCE` | Set to `1` only after a deploy with the report-only policy showed no violations. Also set it at runtime. |

## Runtime variables

Copy the secrets from your secret store; never commit them. `HOST=0.0.0.0` and `PORT=3000` are set by the image.

| Variable | Notes |
| --- | --- |
| `NEXT_PUBLIC_SITE_URL`, `BETTER_AUTH_URL` | Both the public https origin. The server uses them to give requests the right origin and to accept same-origin form posts. |
| `BETTER_AUTH_SECRET`, `STRAP_ENCRYPTION_SECRET`, `STRAP_VAULT_SECRET`, `STRAP_MAINTENANCE_SECRET` | Separate random values per environment. See the key backup warning below. |
| `DATABASE_URL` | Postgres 17 or later. |
| `DATABASE_SSL_MODE` | Leave unset for verified TLS. Set `disable` only when the database is a Coolify Postgres resource on the same Docker network, reached by its internal hostname. A `?sslmode=` parameter in `DATABASE_URL` is ignored. |
| `DATABASE_SSL_CA` | PEM certificate authority for a hosted database with a privately issued certificate. Hostname verification stays on. |
| `DATABASE_POOL_MAX` | Connections per server process, 1 to 100. Defaults to 10 on Docker and 1 on Netlify or Lambda. Keep the total below the database or pooler connection limit. |
| `TRUST_PROXY_HOPS` | Number of trusted proxies that write `X-Forwarded-For`. Defaults to 1, which fits Traefik directly in front of the app. Set 0 when the container is reachable without a proxy. Rate limits and audit rows use the client address this setting selects. |
| `CLIENT_IP_HEADER` | Optional single-value header that the outermost proxy always overwrites, read before `X-Forwarded-For`. Behind Cloudflare, set `cf-connecting-ip` and accept traffic only from Cloudflare, since Traefik replaces the forwarded chain from untrusted peers. |
| `MAX_REQUEST_BODY_BYTES` | Defaults to 32 MiB, leaving room for full-state `/api/app/state` autosaves (up to 500 proposals and 500 activity entries), 3 MiB avatars and 10 MiB skill bundles (up to 24 MiB serialized JSON; Netlify Functions cap buffered request bodies at 6 MB). Larger bodies get 413. |
| `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `GOOGLE_*`, `X_*`, `GITHUB_OAUTH_*`, `MEDIAN_API_KEY` | Optional integrations, as described in `.env.example`. Register `<origin>/api/auth/callback/google`, `<origin>/api/auth/callback/twitter` and `<origin>/auth/github/callback` with the providers. |

## Database and migrations

Create a Coolify Postgres 17 or later resource and use its internal connection string as `DATABASE_URL` with `DATABASE_SSL_MODE=disable`, or point at an external database over verified TLS.

Apply migrations once per release from the new image before it takes traffic, for example as Coolify's pre-deployment command:

```sh
npm run db:migrate
```

Review new migrations before deploying. Migrations are forward-only; a rollback restores the previous image and a database backup.

## Scheduled maintenance

`POST /api/internal/maintenance` removes activity older than 90 days, expired authorization codes, device requests and TOTP replay claims, and OAuth clients registered more than 30 days ago that never received a token or code. Run it daily as a Coolify scheduled task on the application:

```sh
node -e "fetch('http://127.0.0.1:3000/api/internal/maintenance',{method:'POST',headers:{authorization:'Bearer '+process.env.STRAP_MAINTENANCE_SECRET}}).then(async(r)=>{process.stdout.write(r.status+' '+(await r.text())+'\n');process.exit(r.ok?0:1)})"
```

The GitHub Actions workflow in `.github/workflows/maintenance.yml` does the same from outside when the `STRAP_SITE_URL` variable and `STRAP_MAINTENANCE_SECRET` secret are set. Use one of the two.

## Key backup warning

`STRAP_ENCRYPTION_SECRET` encrypts OAuth and provider tokens, `STRAP_VAULT_SECRET` encrypts Vault secrets, and `BETTER_AUTH_SECRET` signs sessions and encrypts MFA secrets, recovery codes and Google or X account tokens. Coolify database backups do not include environment variables. Store these keys in your secret manager next to every database backup. Losing a key makes the matching ciphertext unreadable, and replacing a key does not re-encrypt existing rows.
