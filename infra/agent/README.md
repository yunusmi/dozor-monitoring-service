# Dozor agent: packaging

The agent runs inside your network, checks services (Postgres, Redis, RabbitMQ, Kafka, hosts) and reports to Dozor over **one
outgoing WSS connection**. It listens on nothing: no published port, no Service, no ingress firewall rule is needed.

Three ways to run it: Docker, Kubernetes (Helm), a Linux file. Settings are the same everywhere (`dozor-agent --help`):

| Variable | |
|---|---|
| `DOZOR_URL` or `DOZOR_REGION` | exactly one: the origin of your Dozor installation, or `ru` / `eu` |
| `DOZOR_TOKEN_FILE` | file with the agent token `dz_agent_...` (recommended) |
| `DOZOR_ALLOW_CIDRS` | **required, no default**: the networks the checks may reach |
| `DOZOR_CA_FILE` | extra CA (PEM) for the Dozor server certificate |
| `DOZOR_DISCOVERY=consent` + `DOZOR_DISCOVERY_CIDRS` | optional discovery, only with both |

## Why the token is a file

The onboarding screen shows `-e DOZOR_TOKEN=dz_agent_...`. That works, but an environment value stays visible in
`docker inspect`, in `/proc/<pid>/environ` and in shell history; the agent removes it from its own `process.env` after reading,
but not from the block the process was started with. A file (Docker or Kubernetes secret) is not in any of those places.
The agent accepts `DOZOR_TOKEN` only for quick trials. The Helm chart never uses it.

## Docker

```sh
# the token goes into a file readable by uid 65532 (the user of the image), not into the command line
umask 077 && printf '%s' 'dz_agent_...' > dozor-agent.token && sudo chown 65532:65532 dozor-agent.token

docker run -d --name dozor-agent --restart=always \
  --read-only --cap-drop=ALL --security-opt no-new-privileges \
  -v "$PWD/dozor-agent.token:/run/secrets/dozor_token:ro" \
  -e DOZOR_URL=https://dozor.dev \
  -e DOZOR_TOKEN_FILE=/run/secrets/dozor_token \
  -e DOZOR_ALLOW_CIDRS=10.0.0.0/8,192.168.1.0/24 \
  -e AGENT_NAME=acme-dc-1 \
  <registry>/agent:<version>
```

`<registry>/agent:<version>` is a placeholder: the registry is not decided yet. Use an exact version (or a digest), not `latest`.
With Docker Swarm or Compose use a `secrets:` entry instead of the bind mount. Add `-v ca.pem:/run/secrets/dozor_ca:ro -e
DOZOR_CA_FILE=/run/secrets/dozor_ca` for a private CA.

The image only packages the signed release file (see "Producing a release"); nothing is built or downloaded inside the build:
`docker build -f infra/agent/Dockerfile --build-arg VERSION=X.Y.Z -t <registry>/agent:X.Y.Z release` (the context is the
`release` directory holding `dozor-agent-X.Y.Z.cjs`). It is one stage on distroless `nodejs22` (no shell) pinned by digest
(refresh it in the release pipeline, `--build-arg RUN_IMAGE=...@sha256:...`), runs as `65532:65532`, writes nothing to disk (works
with `--read-only`), has no `EXPOSE` and no `HEALTHCHECK` (nothing listens; the restart policy is the liveness check).

## Kubernetes (Helm)

```sh
kubectl create secret generic dozor-agent-token --from-file=token=./dozor-agent.token

helm install dozor-agent ./infra/agent/helm \
  --set image.repository=<registry>/agent --set image.tag=<version> \
  --set url=https://dozor.dev \
  --set token.existingSecret=dozor-agent-token \
  --set 'allowCidrs={10.0.0.0/8,192.168.1.0/24}' \
  --set agentName=acme-dc-1
```

The render fails when `allowCidrs` is empty, when neither or both of `region` / `url` are set, or when no token source is given.
The pod runs as non-root (65532), with a read-only root filesystem, all capabilities dropped, no privilege escalation, the
RuntimeDefault seccomp profile and no service-account token. The token is mounted from the Secret as a file and read through
`DOZOR_TOKEN_FILE`. There is no Service (nothing listens) and no probes. Options: `ca.existingConfigMap` or `ca.existingSecret`
(an extra CA), `discovery.consent` with `discovery.cidrs`, `resources`, and `networkPolicy.enabled=true` (egress only: DNS, the
`allowCidrs` and `networkPolicy.egressCidrs`; list the Dozor server there, a policy that allows only `allowCidrs` blocks the
connection to Dozor).

## Linux file and how to verify a download

A release is three files: `dozor-agent-X.Y.Z.cjs` (the bundle; needs Node.js 22.12 or newer), `.sha256` (`sha256sum` format) and
`.sig` (detached Ed25519 signature over the bytes of the file, base64). The public key `dozor-release.pub.pem` is published
separately from the downloads.

```sh
sha256sum -c dozor-agent-X.Y.Z.cjs.sha256                      # integrity only: a file and its hash can be replaced together
openssl pkeyutl -verify -pubin -inkey dozor-release.pub.pem -rawin \
  -in dozor-agent-X.Y.Z.cjs -sigfile <(base64 -d dozor-agent-X.Y.Z.cjs.sig)   # needs OpenSSL 3
# or, from a checkout of this repository, both checks in one:
node --experimental-strip-types apps/agent/build/verify.ts dozor-agent-X.Y.Z.cjs --pubkey dozor-release.pub.pem
```

Run it only after the signature is valid: `DOZOR_URL=... DOZOR_TOKEN_FILE=... DOZOR_ALLOW_CIDRS=... ./dozor-agent-X.Y.Z.cjs`.
Run it under a systemd unit with `User=` a dedicated account, `NoNewPrivileges=yes`, `ProtectSystem=strict`.

### Producing a release (maintainers)

```sh
pnpm --filter @dozor/agent build
openssl genpkey -algorithm ed25519 -out release.key     # once; keep it outside the repository, never commit it
openssl pkey -in release.key -pubout -out dozor-release.pub.pem
DOZOR_SIGNING_KEY_FILE=/secure/path/release.key \
  node --experimental-strip-types apps/agent/build/package.ts --version X.Y.Z [--out release]
node --experimental-strip-types apps/agent/build/verify.ts release/dozor-agent-X.Y.Z.cjs --pubkey dozor-release.pub.pem
docker build -f infra/agent/Dockerfile --build-arg VERSION=X.Y.Z -t <registry>/agent:X.Y.Z release   # same signed bits
```

## Not done here (follow-ups)

- **Self-update inside the agent.** The API contract has `update.available {version, url, sha256}` and the agent only logs it. A
  safe update must download the file, check the sha256 and the Ed25519 signature against a public key built into the agent, and
  replace itself atomically; with a read-only image the update is a new image instead. Needs its own task in `apps/agent`.
- The version reported in `hello` is a constant (`apps/agent/src/version.ts`); the release should inject it.
- Registry name, image publishing, SBOM and image signing (cosign) belong to the delivery pipeline.
