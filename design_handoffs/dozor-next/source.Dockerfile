# ЧЕРНОВИК, образ ещё не собирали. Проверена только сама сборка агента теми же командами pnpm
# Агент Dozor из исходников. Собирается на сервере, где будет работать
#   docker build -t dozor-agent:local -f infra/agent/source.Dockerfile "https://github.com/yunusmi/dozor-monitoring-service.git#agent-vX.Y.Z"
ARG BUILD_IMAGE=node:26-bookworm-slim
ARG RUN_IMAGE=gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661
FROM ${BUILD_IMAGE} AS build
WORKDIR /src
COPY . .
RUN npm install --global pnpm@9.15.0 \
 && pnpm install --frozen-lockfile --filter "@dozor/agent..." \
 && pnpm --filter @dozor/agent build
FROM ${RUN_IMAGE}
USER 65532:65532
WORKDIR /app
COPY --from=build --chown=65532:65532 /src/apps/agent/dist/agent.cjs /app/agent.cjs
ENV NODE_ENV=production
ENTRYPOINT ["/nodejs/bin/node", "/app/agent.cjs"]
