# Production image for a long-running Node deployment such as Coolify.
# docs/coolify.md lists the build variables, runtime variables and the
# scheduled maintenance call.

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM deps AS build
# NEXT_PUBLIC_* values are inlined into browser code and prerendered pages, and
# STRAP_CSP_ENFORCE shapes the static _headers file, so all of them are read
# at build time. In Coolify, mark these variables as build variables.
ARG NEXT_PUBLIC_SITE_URL
ARG NEXT_PUBLIC_CONTACT_EMAIL
ARG NEXT_PUBLIC_TWITTER_URL
ARG NEXT_PUBLIC_INSTAGRAM_URL
ARG NEXT_PUBLIC_GITHUB_URL
ARG NEXT_PUBLIC_RELEASE_SHA
ARG STRAP_CSP_ENFORCE
COPY . .
RUN test -n "$NEXT_PUBLIC_SITE_URL" || { echo "Set NEXT_PUBLIC_SITE_URL as a build variable." >&2; exit 1; }
# Prerendering serves pages on localhost and fetches them. Inside a Docker
# build, localhost resolves to ::1 first, so the preview server and its client
# end up on different address families without this.
RUN NODE_OPTIONS=--dns-result-order=ipv4first npm run build

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node db/migrations ./db/migrations
COPY --chown=node:node lib/db/connection.ts ./lib/db/connection.ts
COPY --chown=node:node scripts/serve.mjs scripts/serve-http.mjs scripts/db-env.mts scripts/db-migrate.mts scripts/db-ping.mts ./scripts/
USER node
EXPOSE 3000
# /api/health answers 200 while the server runs (component status is in the
# JSON body), so a database outage does not restart the container.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Same as `npm start` without the .env.local loader. Node runs as PID 1 so
# SIGTERM from `docker stop` reaches the graceful shutdown handler directly.
CMD ["node", "--max-http-header-size=65536", "scripts/serve.mjs"]
