# GHCR image audit before the packages go public (T-548, DZ-32)

Date: 2027-01-02. Read-only: nothing was deleted, no visibility was changed. No secret values are quoted here.

## Verdict

| Package | Versions found | Verdict |
|---|---|---|
| `dozor-agent` | 1 (`0.1.0-rc7`) | **clean**: no keys, no `.env`, no internal addresses, no local paths; one wording nit (below) |
| `charts/dozor-agent` | 1 (`0.1.0-rc7`) | **clean**; `values.yaml` still says "Private GHCR image. Configure imagePullSecrets" (fixed for the next release) |
| `dozor-api`, `dozor-worker`, `dozor-web`, `dozor-admin`, `dozor-status`, `dozor-site` | 9 releases each (rc2..rc10), two tags per release | **no secret found** at the source level; layer level not inspected (see "Limits") |
| `dozor-migrate` | 9 releases (rc2..rc10) | **no secret found**; ships test files and the demo seeder of `packages/{core,contracts,database}` (fixtures only, see below) |

The former client's name was **not** checked by name: its pattern lives only in the owner's private cleanup notes, which agents do
not open. See "Owner actions".

## Limits (read this first)

- The gh login of this machine has no `read:packages` scope (`GET /users/yunusmi/packages` answers 403 "You need at least
  read:packages scope"), and Docker has no GHCR login (anonymous pulls answer 401). Agents may not read the gh token. So the
  GHCR version list and the layers could **not** be read from the registry.
- The versions below come from the logs of **every** run of the only two workflows that push to GHCR (`agent-release.yml`: 1 run;
  `release-images.yml`: 10 runs). A version pushed by hand from a workstation would not appear there. The owner's registry
  listing (commands below) closes this gap.
- The agent image was audited through its release assets: the image is one `COPY` of the signed bundle onto the distroless base
  (`infra/agent/Dockerfile`), the asset checksums verify against the release `SHA256SUMS`, and the SBOM of the image is attached.
- The other images were audited from their build inputs: the Dockerfile, its `.dockerignore`, the build arguments and the
  tracked files at the tagged commit. CI builds from a fresh checkout, so untracked local files (`.env`, `environment`) cannot be
  in them.

## 1. `dozor-agent` and `charts/dozor-agent`

Tags: `agent-v0.1.0-rc7` is the only agent tag and the only agent release (2026-12-30, run 52773508612, success).

| Item | Value |
|---|---|
| Image | `ghcr.io/yunusmi/dozor-agent:0.1.0-rc7@sha256:35661e21a86d9597c560f2c5f2a3a6a29519430a116700ce0235cca105bb9301` (index: linux/amd64 only, plus BuildKit SBOM and `provenance=mode=min` attestations) |
| Other registry objects | the keyless cosign signature of that digest (tag `sha256-35661e21...sig`) |
| Chart | `oci://ghcr.io/yunusmi/charts/dozor-agent:0.1.0-rc7`; the workflow pulled it back and compared it byte for byte with the release asset `dozor-agent-0.1.0-rc7.tgz` |

Image content (SBOM + Dockerfile): distroless `nodejs26-debian13` (17 Debian packages, Node 26.15.1, files only under `/usr`,
`/var`, `/nodejs`) and `/app/agent.cjs`. Config: `USER 65532:65532`, `ENV NODE_ENV=production`, entrypoint node + file, build
argument `VERSION=0.1.0-rc7`. No secret mount, no token argument: the build context is the `release` directory with the signed
files only; the ephemeral signing key never enters it.

Bundle `dozor-agent-0.1.0-rc7.cjs` (2 055 281 bytes, checksum matches `SHA256SUMS`), scanned for:
- private keys (`BEGIN ... PRIVATE KEY`): none;
- GitHub, AWS, Slack, Google, OpenAI, Telegram-bot and `dz_agent_` token shapes: none;
- local paths (`C:\Users\...`, `/home/...`, `/Users/...`): none;
- `.ru` / `.su` / `.рф` host names: none; e-mail addresses: none;
- private IPv4: only the network examples of the help text and defaults (`10.0.0.0`, `10.0.4.0`, `172.16.0.0`, `192.168.0.0`,
  `192.168.1.0`);
- URLs: public documentation and dependency links only (json-schema.org, postgresql.org, developer.mozilla.org, GitHub issue
  links of dependencies), plus `app.dozor.run`;
- the source map is not shipped (only the `sourceMappingURL` comment).

Chart `0.1.0-rc7`: templates and values carry no token and no address; `imagePullSecrets: []`. Finding: the comment "Private
GHCR image. Configure imagePullSecrets for the namespace." in `values.yaml` becomes wrong when the image is public (wording only).

## 2. Other images (`release-images.yml`)

Each release run pushes `ghcr.io/yunusmi/dozor-<target>:<sha12>` and `:<git tag>` (same digest) for
`api worker status web admin site migrate`, linux/amd64, `provenance=false`. rc1 (run 51558390782) failed in pass 1 and pushed
nothing. Pushed (63 digests, 126 tags):

| Release | Commit (tag) | Run |
|---|---|---|
| v0.1.0-rc2 | 5bd3f2ab997a | 51568636479 |
| v0.1.0-rc3 | a95035d957c2 | 51610790572 |
| v0.1.0-rc4 | 75d98124fe86 | 52079622211 |
| v0.1.0-rc5 | d1816af3020c | 52090965280 |
| v0.1.0-rc6 | 2ec95c16767c | 52273626259 |
| v0.1.0-rc7 | ba2e8fa10c14 | 53125960355 |
| v0.1.0-rc8 | 246384202cac | 53133239870 |
| v0.1.0-rc9 | 5cfadfc47b36 | 53159953610 |
| v0.1.0-rc10 | e6ec1e9506cf | 53170396264 (production) |

The per-target digests are in the "pushing manifest for" lines of each run log (`gh run view <run> --log`).

What the checks found, same for rc2..rc10:
- **Config and history**: build arguments are `NODE_IMAGE` (pinned digest), `PUBLIC_APP_URL=https://app.dozor.run`,
  `PUBLIC_SITE_URL=https://dozor.run` and, from rc7, `DOZOR_REGIONS`; no secret mount, no token argument, no `ENV` with a secret
  (the Dockerfile configures everything at run time). Labels: source repository and revision.
- **Content**: api and worker ship esbuild bundles of their entry points with source maps (their sources, public anyway); web,
  admin and site ship static builds without source maps; status ships its `pnpm deploy` output; migrate ships `/repo` with
  `packages/core`, `packages/contracts`, `packages/database` (sources, tests, migrations, the demo seeder) and their
  `node_modules`.
- **Secret shapes** in the tracked files the images are built from (apps/api, worker, web, admin, status, site, agent, packages,
  infra/prod/web, infra/prod/migrate): no private key. Token-shaped strings appear only in test files (redaction fixtures in
  `packages/crypto/src/redact/*.test.ts`, `packages/checkers/src/cloud/*.test.ts`, worker Telegram and push tests, one
  fake AWS key in `packages/contracts/src/incidents/ai/ai.test.ts`). Bundled images do not contain test files; `dozor-migrate`
  contains the contracts test file (fake key, no real value). The two Telegram-token-like strings in worker tests are the ones
  already on the owner's list in docs/STATUS.md; they are not in any image.
- **Personal data**: the demo seeder uses `demo.invalid` addresses and invented names; example addresses elsewhere use
  reserved or generic domains. Nothing from the untracked workstation files can be in a CI image.
- **Internal addresses**: none found beyond examples (`*.example.*`, `.invalid`, private example networks).

## 3. Proposed deletions (owner decides; nothing was deleted)

Once public, every old version is downloadable. Keep what production and rollback need:
- `dozor-agent` and `charts/dozor-agent`: keep `0.1.0-rc7` (the only release; `infra/install/agent/agent.sh` pins it until the
  first non-rc release). Delete nothing.
- `dozor-<target>` for all seven targets: keep `v0.1.0-rc10` (production) and `v0.1.0-rc9` (rollback). Delete rc2..rc8, both tags
  (the version tag and the sha12 tag point to the same version). Reasons: they predate the cleanup of the former client's name
  (2026-12-31) and of the `.ru` example addresses (T-529, in rc10 only), and nothing deploys them.

## 4. Owner actions

1. Give gh the scope once and list the registry (this closes the "hand push" gap):
   `gh auth refresh -h github.com -s read:packages`, then for each package
   `gh api "/users/yunusmi/packages/container/dozor-agent/versions" --paginate --jq '.[] | [.id, .name, (.metadata.container.tags|join(","))] | @tsv'`
   (names: `dozor-agent`, `charts%2Fdozor-agent`, `dozor-api`, ... `dozor-migrate`). Anything not in the tables above was pushed by
   hand and needs the layer check below before the switch.
2. Layer check of the versions you keep, with the name pattern from your private cleanup notes:
   `docker pull <image>@<digest>`, `docker history --no-trunc <image>@<digest>`, then
   `docker create --name scan <image>@<digest> && docker export scan | tar -t` and
   `docker export scan | tar -xO | grep -a -i -c -e '<name pattern>'`, `docker rm scan`.
   The same pattern over the source of a kept release: `git grep -i -e '<name pattern>' v0.1.0-rc10 -- apps packages infra/prod`.
3. Then the visibility switch (GitHub cannot make a public package private again), then the pull check from a machine without
   GitHub login (T-542).
