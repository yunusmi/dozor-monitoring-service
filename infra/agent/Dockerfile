# Dozor agent image: packages the bundle that was built and signed on the host (apps/agent/build/package.ts). Nothing is fetched
# or compiled during this build, so the image carries exactly the signed bits.
#
#   pnpm --filter @dozor/agent build
#   DOZOR_SIGNING_KEY_FILE=... node --experimental-strip-types apps/agent/build/package.ts --version X.Y.Z --out release
#   (verify.ts the result, see README.md)
#   docker build -f infra/agent/Dockerfile --build-arg VERSION=X.Y.Z -t <registry>/agent:X.Y.Z release
#
# The build context is the release directory. Node 26 (owner decision 2026-12-21, T-366): the run image is the one of
# infra/prod/Dockerfile, pinned by the same digest (resolved 2026-12-21 for node:26.15.1-bookworm-slim); refresh both together
# on purpose. The release pipeline may pass another pinned image as --build-arg RUN_IMAGE.
ARG RUN_IMAGE=node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

FROM ${RUN_IMAGE}
ARG VERSION
# The package managers are not needed at run time (nothing is installed, the bundle has no dependencies to fetch).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
  /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
# The entrypoint names node and the file (it replaces docker-entrypoint.sh of the base image), so `docker run <image> --help`
# reaches the agent. Numeric non-root user (65532, the user of the Helm chart; not the `node` user of the base image), nothing
# writes to disk, so the root filesystem can be read-only.
USER 65532:65532
WORKDIR /app
COPY --chown=65532:65532 dozor-agent-${VERSION}.cjs /app/agent.cjs
ENV NODE_ENV=production
# no EXPOSE and no HEALTHCHECK: the agent listens on nothing; the orchestrator's restart policy is the liveness check
ENTRYPOINT ["/usr/local/bin/node", "/app/agent.cjs"]
