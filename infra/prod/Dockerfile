# Production images of Dozor for one server (T-406). One file, one target per image; the build context is the repository root:
#
#   docker build -f infra/prod/Dockerfile --target api    -t dozor/api:<version> .
#   (targets: api, worker, status, web, admin, site, migrate; infra/prod/dozor.sh build makes all of them with one tag)
#   CI builds the same targets with the same build arguments for linux/amd64 and pushes them to ghcr.io/<owner>/dozor-<target>
#   (.github/workflows/release-images.yml, T-472); a new target goes into both target lists.
#
# Build stages hold the whole workspace with dev dependencies; the run stages get only what runs:
#   api, worker  the esbuild bundle (dist/*.cjs, DECISIONS 2026-12-01) and the one native module it keeps external (@node-rs/argon2)
#   status       the Astro server build and the production dependencies of @dozor/status (pnpm deploy --prod)
#   web, admin, site  the static build and infra/prod/web/server.mjs (node:http, no dependencies)
#   migrate      packages/database with the tools of its db:* scripts (sequelize-cli is a dev dependency): a one-shot job
# No secret enters any stage: everything is configured at run time from the environment (infra/prod/environment.example).
# The repository's .npmrc reaches the build stages only (pnpm reads it), never a run stage.
# Node 26 (owner decision 2026-12-21, T-366; supersedes the Node 22 >= 22.23 floor of Q-38). The digest pins the exact image
# (resolved 2026-12-21 for node:26.15.1-bookworm-slim, the version of the development laptop); refresh it on purpose.
ARG NODE_IMAGE=node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

# ---- build: the whole workspace, frozen lockfile, every app built ---------------------------------------------------------------
ARG DOZOR_REGIONS=ru
FROM ${NODE_IMAGE} AS build
ENV CI=1
# Node 26 ships without corepack: pnpm of packageManager (package.json) from the npm registry, exact version.
RUN npm install --global --no-fund --no-audit pnpm@9.15.0
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
# Build-time settings of the landing site (public, no secrets): where the product app and the site live.
ARG PUBLIC_APP_URL=
ARG PUBLIC_SITE_URL=
ARG DOZOR_REGIONS
RUN case "$DOZOR_REGIONS" in ru|eu|ru,eu|eu,ru) ;; *) echo "Invalid DOZOR_REGIONS" >&2; exit 1 ;; esac
RUN VITE_DOZOR_REGIONS="$DOZOR_REGIONS" pnpm --filter @dozor/api --filter @dozor/worker --filter @dozor/web --filter @dozor/admin --filter @dozor/status build \
 && PUBLIC_APP_URL="${PUBLIC_APP_URL}" PUBLIC_SITE_URL="${PUBLIC_SITE_URL}" pnpm --filter @dozor/site build \
 && test -f apps/api/dist/main.cjs && test -f apps/worker/dist/main.cjs && test -f apps/worker/dist/check-child.cjs \
 && test -f apps/web/dist/index.html && test -f apps/web/dist/csp.txt \
 && test -f apps/admin/dist/index.html && test -f apps/admin/dist/csp.txt \
 && test -f apps/status/dist/server/entry.mjs && test -f apps/site/dist/index.html
# The native module the bundles keep external, with the platform package pnpm chose for this machine (dereferenced copy).
RUN mkdir -p /out/native/node_modules \
 && cp -rL "$(dirname "$(realpath apps/api/node_modules/@node-rs/argon2)")" /out/native/node_modules/@node-rs \
 && ls /out/native/node_modules/@node-rs | grep -q '^argon2-'
# The status server with its production dependencies only.
RUN pnpm --filter @dozor/status deploy --prod /out/status && rm -rf /out/status/dist && cp -r apps/status/dist /out/status/dist

# ---- run base: non-root, nothing but node ------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS run
ENV NODE_ENV=production
WORKDIR /app
# npm is not needed at run time; the user `node` (1000:1000) of the image runs everything.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
USER node

FROM run AS api
ARG DOZOR_REGIONS
ENV DOZOR_REGIONS=${DOZOR_REGIONS}
COPY --from=build --chown=root:root /out/native/node_modules /app/node_modules
COPY --from=build --chown=root:root /repo/apps/api/dist /app/dist
EXPOSE 3000
CMD ["node", "dist/main.cjs"]

FROM run AS worker
COPY --from=build --chown=root:root /out/native/node_modules /app/node_modules
COPY --from=build --chown=root:root /repo/apps/worker/dist /app/dist
CMD ["node", "dist/main.cjs"]

FROM run AS status
COPY --from=build --chown=root:root /out/status /app
ENV HOST=0.0.0.0 PORT=4321
EXPOSE 4321
CMD ["node", "dist/server/entry.mjs"]

FROM run AS web
COPY --chown=root:root infra/prod/web/server.mjs /app/server.mjs
COPY --from=build --chown=root:root /repo/apps/web/dist /srv/www
ENV STATIC_ROOT=/srv/www CSP_FILE=/srv/www/csp.txt SPA=on PORT=8080
EXPOSE 8080
CMD ["node", "/app/server.mjs"]

FROM run AS admin
COPY --chown=root:root infra/prod/web/server.mjs /app/server.mjs
COPY --from=build --chown=root:root /repo/apps/admin/dist /srv/www
ENV STATIC_ROOT=/srv/www CSP_FILE=/srv/www/csp.txt SPA=on PORT=8080
EXPOSE 8080
CMD ["node", "/app/server.mjs"]

FROM run AS site
COPY --chown=root:root infra/prod/web/server.mjs /app/server.mjs
COPY --from=build --chown=root:root /repo/apps/site/dist /srv/www
ENV STATIC_ROOT=/srv/www SPA=off PORT=8080
EXPOSE 8080
CMD ["node", "/app/server.mjs"]

# ---- migrate: packages/database and the tools of its db:* scripts (one-shot) -------------------------------------------------
# Only the files the scripts need; the install is the frozen lockfile filtered to the root (vitest.workspace.ts runs the CLI) and
# @dozor/database with its workspace dependencies. Runs `vitest.workspace.ts sequelize <command>` exactly like `pnpm db:*`.
FROM ${NODE_IMAGE} AS migrate-build
ENV CI=1
# Node 26 ships without corepack: pnpm of packageManager (package.json) from the npm registry, exact version.
RUN npm install --global --no-fund --no-audit pnpm@9.15.0
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json vitest.workspace.ts ./
COPY packages/core packages/core
COPY packages/contracts packages/contracts
COPY packages/database packages/database
RUN pnpm install --frozen-lockfile --filter dozor --filter "@dozor/database..." && rm -f .npmrc

FROM ${NODE_IMAGE} AS migrate
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
COPY --from=migrate-build --chown=root:root /repo /repo
COPY --chown=root:root infra/prod/migrate/migrate.sh /usr/local/bin/dozor-migrate
WORKDIR /repo/packages/database
USER node
ENTRYPOINT ["sh", "/usr/local/bin/dozor-migrate"]
CMD ["migrate"]
