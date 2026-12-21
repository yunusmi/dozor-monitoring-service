# Dozor agent image: packages the bundle that was built and signed on the host (apps/agent/build/package.ts). Nothing is fetched
# or compiled during this build, so the image carries exactly the signed bits.
#
#   pnpm --filter @dozor/agent build
#   DOZOR_SIGNING_KEY_FILE=... node --experimental-strip-types apps/agent/build/package.ts --version X.Y.Z --out release
#   (verify.ts the result, see README.md)
#   docker build -f infra/agent/Dockerfile --build-arg VERSION=X.Y.Z -t <registry>/agent:X.Y.Z release
#
# The build context is the release directory. Node 26 (owner decision 2026-12-21, T-366). The run image is pinned by digest
# (resolved 2026-12-21 for the moving tag :nonroot, Node 26.15.1); the release pipeline refreshes it
# (`docker buildx imagetools inspect <image>`) and may pass it as --build-arg RUN_IMAGE.
ARG RUN_IMAGE=gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661

FROM ${RUN_IMAGE}
ARG VERSION
# distroless: no shell, no package manager. The entrypoint names node and the file, so `docker run <image> --help` reaches the agent. Numeric non-root user (65532), nothing writes to disk,
# so the root filesystem can be read-only.
USER 65532:65532
WORKDIR /app
COPY --chown=65532:65532 dozor-agent-${VERSION}.cjs /app/agent.cjs
ENV NODE_ENV=production
# no EXPOSE and no HEALTHCHECK: the agent listens on nothing; the orchestrator's restart policy is the liveness check
ENTRYPOINT ["/nodejs/bin/node", "/app/agent.cjs"]
