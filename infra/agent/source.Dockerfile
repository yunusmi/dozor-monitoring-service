# Dozor agent built from the public source, on the server where it runs. No signature of ours: the trust comes from building the
# code yourself. The version is the release tag with `+source`, so the panel shows that this is not a release build.
#
#   curl -fsSL https://github.com/yunusmi/dozor-monitoring-service/archive/refs/tags/agent-vX.Y.Z.tar.gz | tar -xz
#   cd dozor-monitoring-service-agent-vX.Y.Z
#   docker build --build-arg VERSION=X.Y.Z -t dozor-agent:X.Y.Z-source -f infra/agent/source.Dockerfile .
#
# or straight from git (needs git next to the Docker daemon):
#   docker build --build-arg VERSION=X.Y.Z -t dozor-agent:X.Y.Z-source -f infra/agent/source.Dockerfile \
#     "https://github.com/yunusmi/dozor-monitoring-service.git#agent-vX.Y.Z"
#
# infra/install/agent/agent.sh --build runs the first form. The context is filtered by source.Dockerfile.dockerignore: only the
# workspace files and the packages of the agent go in, never node_modules, dist or local secrets. The bundle is plain JavaScript,
# so the build stage runs on the platform of the build machine and `--platform linux/arm64` needs no emulation. Both base images
# are pinned by index digest (amd64 and arm64; the build image is the one of infra/prod/Dockerfile, the run image the one of
# infra/agent/Dockerfile); refresh them on purpose with `docker buildx imagetools inspect <image>`.
ARG BUILD_IMAGE=node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
ARG RUN_IMAGE=gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661

FROM --platform=$BUILDPLATFORM ${BUILD_IMAGE} AS build
ARG VERSION
ENV CI=1
RUN printf '%s' "$VERSION" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?' \
 || { echo 'Pass --build-arg VERSION=X.Y.Z: the release tag without agent-v' >&2; exit 1; }
RUN npm install --global --no-fund --no-audit pnpm@9.15.0
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json vitest.workspace.ts ./
COPY packages/core packages/core
COPY packages/contracts packages/contracts
COPY packages/crypto packages/crypto
COPY packages/checkers packages/checkers
COPY apps/agent apps/agent
RUN pnpm install --frozen-lockfile --filter "@dozor/agent..."
RUN pnpm --filter @dozor/agent build "--define:DOZOR_AGENT_VERSION=\"${VERSION}+source\"" \
 && test "$(node apps/agent/dist/agent.cjs --version)" = "${VERSION}+source"

FROM ${RUN_IMAGE}
ARG VERSION
LABEL org.opencontainers.image.source=https://github.com/yunusmi/dozor-monitoring-service \
      org.opencontainers.image.version=${VERSION}+source
# distroless: no shell, no package manager. Numeric non-root user, nothing writes to disk (works with --read-only), no EXPOSE and
# no HEALTHCHECK: the agent listens on nothing, the restart policy is the liveness check. Same run stage as infra/agent/Dockerfile.
USER 65532:65532
WORKDIR /app
COPY --from=build --chown=65532:65532 /src/apps/agent/dist/agent.cjs /app/agent.cjs
ENV NODE_ENV=production
ENTRYPOINT ["/nodejs/bin/node", "/app/agent.cjs"]
