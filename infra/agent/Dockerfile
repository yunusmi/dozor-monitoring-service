# syntax=docker/dockerfile:1
# Dozor agent image. Build from the repository root:
#   docker build -f infra/agent/Dockerfile -t dozor-agent:local .
#
# The run image is pinned by digest (resolved 2026-12-02, moving tag :nonroot); the build image by exact tag, because its digest was
# not resolved here. Release pipeline: pin both and refresh (`docker buildx imagetools inspect <image>`), pass them as build args:
ARG BUILD_IMAGE=node:22.12.0-alpine3.21
ARG RUN_IMAGE=gcr.io/distroless/nodejs22-debian12:nonroot@sha256:13593b7570658e8477de39e2f4a1dd25db2f836d68a0ba771251572d23bb4f8e

FROM ${BUILD_IMAGE} AS build
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
# manifests first: the dependency layer is cached until a manifest changes
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json vitest.workspace.ts ./
COPY apps/agent/package.json apps/agent/
COPY packages packages
RUN pnpm install --frozen-lockfile --filter "@dozor/agent..." --ignore-scripts
COPY apps/agent apps/agent
RUN pnpm --filter @dozor/agent build

FROM ${RUN_IMAGE}
# distroless: no shell, no package manager; the entrypoint is `node`. Numeric non-root user (65532), nothing writes to disk,
# so the root filesystem can be read-only.
USER 65532:65532
WORKDIR /app
COPY --from=build --chown=65532:65532 /repo/apps/agent/dist/agent.cjs /app/agent.cjs
ENV NODE_ENV=production
# no EXPOSE and no HEALTHCHECK: the agent listens on nothing; it exits when its connection cannot be kept, so the
# orchestrator's restart policy is the liveness check
CMD ["/app/agent.cjs"]
