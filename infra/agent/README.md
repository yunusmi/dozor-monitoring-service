# Dozor agent: packaging

The agent runs inside your network, checks services (Postgres, Redis, RabbitMQ, Kafka, hosts) and reports to Dozor over **one
outgoing WSS connection**. It listens on nothing: no published port, no Service, no ingress firewall rule is needed.

The image `ghcr.io/yunusmi/dozor-agent` (linux/amd64 and linux/arm64), the Helm chart and the release files are public: no
registry login, no repository access. Ways to run it: one command (below), Docker by hand, Kubernetes (Helm), a Linux file or
service, an image built from the source on your server. Settings are the same everywhere (`dozor-agent --help`):

| Variable | |
|---|---|
| `DOZOR_URL` | HTTPS origin of your installation. The hosted service uses `https://app.dozor.run`. Older configurations using `DOZOR_REGION` remain valid. Set only one of these variables. |
| `DOZOR_TOKEN_FILE` | file with the agent token `dz_agent_...` (recommended) |
| `DOZOR_ALLOW_CIDRS` | **required, no default**: the networks the checks may reach |
| `DOZOR_CA_FILE` | extra CA (PEM) for the Dozor server certificate |
| `DOZOR_DISCOVERY=consent` + `DOZOR_DISCOVERY_CIDRS` | optional discovery, only with both |

## Why the token is a file

The onboarding screen shows `-e DOZOR_TOKEN=dz_agent_...`. That works, but an environment value stays visible in
`docker inspect`, in `/proc/<pid>/environ` and in shell history; the agent removes it from its own `process.env` after reading,
but not from the block the process was started with. A file (Docker or Kubernetes secret) is not in any of those places.
The agent accepts `DOZOR_TOKEN` only for quick trials. The Helm chart never uses it.

## One command

```bash
curl -fsSL https://get.dozor.run/agent.sh | sh -s -- --url https://app.dozor.run --name office-1 --allow 10.0.0.0/8
```

`infra/install/agent/agent.sh` (published at that address; read it first, it is short). It asks for the token on the terminal
without showing it, or takes `--token-file` when there is no terminal, and keeps it only in `/etc/dozor-agent/token` (0600, owner
65532). Default: the Docker run below with the image pinned by version and digest. `--build`: the image is built on your server
from the public source of that release, pinned by commit (see "Build from source"). `--no-docker`: a systemd service with the bundled Node.js (see
"Linux file"). `--discovery 10.0.4.0/24` turns discovery on; without it there is none. A re-run updates the agent and keeps the
token (`--new-token` asks again); `--uninstall` removes it and asks before deleting the token. At the end it says the agent is
connected, or which of network, token or Docker is the problem.

## Docker

```bash
bash -c 'set -eC; umask 077; read -rsp "Agent token: " token; test -n "$token"; printf "%s" "$token" > dozor-agent.token'
```

Run the line above on its own in Bash or Zsh. Continue only on success with a new token file.

```bash
sudo chown 65532:65532 dozor-agent.token   # readable by uid 65532, the user of the image; last, after the file is complete

# For a self-hosted installation replace https://app.dozor.run with its HTTPS origin.
docker run -d --name dozor-agent --restart=always \
  --read-only --cap-drop=ALL --security-opt no-new-privileges \
  -v "$PWD/dozor-agent.token:/run/secrets/dozor_token:ro" \
  -e DOZOR_URL=https://app.dozor.run \
  -e DOZOR_TOKEN_FILE=/run/secrets/dozor_token \
  -e DOZOR_ALLOW_CIDRS=10.0.0.0/8,192.168.1.0/24 \
  -e AGENT_NAME=acme-dc-1 \
  ghcr.io/yunusmi/dozor-agent:0.1.0-rc7@sha256:35661e21a86d9597c560f2c5f2a3a6a29519430a116700ce0235cca105bb9301
```

The image is public: no `docker login`. Use an exact version and the digest of the release (`image.txt`), never `latest`.
`0.1.0-rc7` is linux/amd64 only; releases from the next one on carry linux/amd64 and linux/arm64 under one digest.
With Docker Swarm or Compose use a `secrets:` entry instead of the bind mount. Add `-v "$PWD/ca.pem":/run/secrets/dozor_ca:ro -e
DOZOR_CA_FILE=/run/secrets/dozor_ca` for a private CA.

The image only packages the signed release file (see "Producing a release"); nothing is built or downloaded inside the build:
`docker build -f infra/agent/Dockerfile --build-arg VERSION=X.Y.Z -t ghcr.io/yunusmi/dozor-agent:X.Y.Z release` (the context is the
`release` directory holding `dozor-agent-X.Y.Z.cjs`). It is one stage on distroless `nodejs26-debian13` (Node 26.15.1, no shell) pinned by digest
(refresh it in the release pipeline, `--build-arg RUN_IMAGE=...@sha256:...`), runs as `65532:65532`, writes nothing to disk (works
with `--read-only`), has no `EXPOSE` and no `HEALTHCHECK` (nothing listens; the restart policy is the liveness check).

## Build from source

For those who want to run only what they built. The image carries no signature of ours: the trust comes from building the public
code yourself. `infra/agent/source.Dockerfile` builds the agent from the source of a release tag on your server; base images are
pinned by digest, and the version is the tag's with `+source` (for example `0.1.0+source`), so the panel shows it is not a release
build. `agent.sh --build` does exactly this:

```bash
curl -fsSL https://github.com/yunusmi/dozor-monitoring-service/archive/refs/tags/agent-vX.Y.Z.tar.gz | tar -xz
cd dozor-monitoring-service-agent-vX.Y.Z
docker build --build-arg VERSION=X.Y.Z -t dozor-agent:X.Y.Z-source -f infra/agent/source.Dockerfile .
```

`docker build ... "https://github.com/yunusmi/dozor-monitoring-service.git#agent-vX.Y.Z"` works too where git is available to the
Docker daemon. Run the result like the image above. CI builds this file on both architectures on every change of the agent.
Tags before `source.Dockerfile` existed (up to `agent-v0.1.0-rc7`) cannot be built this way.

## Kubernetes (Helm)

```bash
bash -c 'set -eo pipefail; read -rsp "Agent token: " token; test -n "$token"; printf "%s" "$token" | kubectl create secret generic dozor-agent-token --from-file=token=/dev/stdin'
```

Run that command separately from Bash or Zsh. The chart and the image are public: no `helm registry login`, no pull secret. Always
pass `--version`: without it Helm does not pick a prerelease.

```bash
# Set url to the HTTPS origin of your installation.
helm install dozor-agent oci://ghcr.io/yunusmi/charts/dozor-agent --version 0.1.0-rc7 \
  --set url=https://app.dozor.run \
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

The agent release track is independent of the server. Use the public GitHub release `agent-v0.1.0-rc7` or a later verified agent
tag. From the release after rc7 on it also carries `dozor-agent-X.Y.Z-linux-x64.tar.gz` and `-linux-arm64.tar.gz`: the agent file
and the official Node.js build inside, so the server needs no Node. `agent.sh --no-docker` installs such an archive as a systemd
service: it checks the archive against `SHA256SUMS` (whose hash the script pins) and, when `cosign` is installed, the signature of
`SHA256SUMS`; the service runs as a dynamic user without login, with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`,
restart on failure, and gets the token through `LoadCredential`, never an environment value. Without systemd it says so and
suggests Docker.

To verify by hand, download the assets into an empty directory (the `gh` CLI or the release page; no repository access is needed). You need a trusted installation of Cosign 3. The Ed25519 public key changes per build. Authenticate the manifest first to establish trust in that key, the bundle, the archives, the chart and the image digest.

```bash
set -euo pipefail
version=0.1.0-rc7
tag="agent-v$version"
gh release download "$tag" --repo yunusmi/dozor-monitoring-service
identity="https://github.com/yunusmi/dozor-monitoring-service/.github/workflows/agent-release.yml@refs/tags/$tag"
issuer=https://token.actions.githubusercontent.com
cosign verify-blob --bundle manifest.sigstore.json --certificate-identity "$identity" --certificate-oidc-issuer "$issuer" SHA256SUMS
sha256sum --check SHA256SUMS
name="dozor-agent-$version.cjs"
base64 -d "$name.sig" > signature.bin
openssl pkeyutl -verify -pubin -inkey dozor-release.pub.pem -rawin -in "$name" -sigfile signature.bin
cosign verify --certificate-identity "$identity" --certificate-oidc-issuer "$issuer" "$(cat image.txt)"
```

OpenSSL 3 verifies the detached signature. Inspect `sbom.json` for the image contents. Pin Docker to the verified digest in `image.txt` and use the verified local chart archive instead of the registry URL for an offline chart install.

Run the verified file with Node.js 26.15.1 or later under a dedicated account. Use the token file owned by that account with mode 0600. The legacy region value below points to the hosted service. For self-hosting replace it with `DOZOR_URL=https://your-host`, never set both.

```bash
DOZOR_REGION=ru DOZOR_TOKEN_FILE=/run/secrets/dozor_token DOZOR_ALLOW_CIDRS=10.0.0.0/8 node dozor-agent-0.1.0-rc7.cjs
```

### Producing a release (maintainers)

After the agent checks pass on the intended main commit, push a dedicated `agent-vX.Y.Z` tag (a `-rc` suffix makes a prerelease). The release workflow builds the bundle with the tag's version, checks the chart, packages the bundle with an ephemeral Ed25519 key, verifies it with Node and OpenSSL, builds the Linux archives with Node.js (x64, arm64), and runs the container with a read-only filesystem. A second job on an arm64 machine builds the image natively and starts the arm64 archive. Only then it publishes the linux/amd64 + linux/arm64 image with a BuildKit SBOM, signs its digest and the asset manifest with keyless Cosign, and verifies both identities before publishing the chart and the public GitHub release. It also attaches `agent.sh` with this release pinned (version, image digest, hash of `SHA256SUMS`, source commit for `--build`) and its Cosign bundle: publish that file at get.dozor.run/agent.sh and copy the four lines into `infra/install/agent/agent.sh`. The public transparency log contains the workflow identity and digests. The private key never enters the build context. A partial failure may leave a published image or chart. Use a fresh version after inspection and only install a complete, verified release.

## Name resolution: two resolvers, one difference

The agent resolves a host name in two different ways (`apps/agent/src/checks/network.ts`, `runners.ts`):

| Checks | Resolver | Hosts file (`/etc/hosts`) | Search domains (`search` / `ndots` in `resolv.conf`) |
|---|---|---|---|
| data and infrastructure: `postgres`, `redis`, `rabbitmq`, `kafka`, `k8s`, `node` | `getaddrinfo` of the machine (`dns.lookup`) | **read** | **applied** |
| `http`, `ssl`, `tcp`, `dns` | c-ares (`dns.Resolver`, a new one per query) | **not read** | **not applied** |

So a short name such as `db` or an entry that exists only in `/etc/hosts` works for a Postgres or Redis check and fails with "name
not found" for an `http`, `ssl` or `tcp` check on the same host. The c-ares checks still use the DNS servers of the machine
(`resolv.conf`), but only for full names: write the fully qualified name (`db.corp.example`) or an IP address there. A `dns` check
without its own resolver asks the machine's DNS servers the same way (no hosts file, no search domains). In both cases the
address is checked against `DOZOR_ALLOW_CIDRS` / `DOZOR_DENY_CIDRS` after resolution, and the checked address is the one dialled.
In a container, `/etc/hosts` and `resolv.conf` are those of the container (Docker `--add-host`, Kubernetes `hostAliases`).

## Not done here (follow-ups)

- **Task T-068**: self-update inside the agent (the API has `update.available {version, url, sha256}`; the agent only logs it)
  and the signed release manifest. The real version reaches `hello` since T-548 (esbuild define in the release and source
  builds; a plain `pnpm build` still reports `0.0.0`).

**Known limit.** The signature covers the bytes of the file, not its name or version. Someone who can replace downloads can
offer an older, genuinely signed release under a newer name (a downgrade by renaming), and `verify` will accept it. The signed
manifest of T-068 (name, version, hash) closes this; until then compare the version in the file name with the one
you meant to install (`dozor-agent --version` reports the version the release was built with).
