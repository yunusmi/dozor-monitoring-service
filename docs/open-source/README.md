# Open-source status and review history

The Dozor repository is public under the [MIT license](../../LICENSE). Anyone can [build the images from source](../../infra/prod/README.md). GitHub Container Registry (GHCR) controls access to the prebuilt images separately.

For security issues, follow the [security reporting instructions](../../SECURITY.md): until GitHub Private Vulnerability Reporting is enabled, write to contact@dozor.run without details and a maintainer replies with a confidential channel. Never post credentials or reproduction steps in a public issue.

## Open items for the owner

- Enable GitHub Private Vulnerability Reporting and verify the reporting link with an external account.
- Complete the GitHub About section with a description, website and topics.
- Decide which GHCR packages to make public and check anonymous downloads before changing the installation instructions.

## Historical reviews

The dated notes below record findings and recommendations for earlier snapshots. They do not describe the current visibility of the repository. Publication alone does not resolve the audit findings.

## Fresh-tree dry run on 2026-12-31 (T-500)

Nothing was published, pushed or made public. This run reviews the files of a possible fresh single-commit public tree, apart from the Git history. The first pass used `d40ee49e`, main at review time. After review r1, the run was repeated on `8320d8be` with the fail-closed classifier, on a fresh export. That revision adds only excluded files, and the included set and its bytes are unchanged.

`candidate.mjs` classifies every tracked path and fails closed. Credential-shaped names are excluded first, mirroring `audit.mjs` and adding key stores and local databases. The private areas follow. Then an allow-list of roots, root files and named `docs/open-source/` files decides what ships. A path that matches nothing is `unclassified`. It is excluded and always listed, and the script exits 1. The run found no unclassified or credential-shaped path.

The script exports the candidate outside every checkout of the repository and reports `rule path:line` without matched values. In a scratch directory, the export was committed once under a synthetic identity. All 2,984 exported files matched the included blobs byte for byte. Both scanners and the license test then ran against that commit. No provider, remote or other network service was contacted.

### Candidate set

| | Files | Why |
| --- | ---: | --- |
| Source tree | 3,185 | Every tracked path at `8320d8be` (3,183 at `d40ee49e`) |
| Included | 2,984 | `apps/` 2,054, `packages/` 802, `infra/` 63, `terraform/` 20, `e2e/` 10, `.github/` 8, 6 files in `docs/open-source/`, `scripts/operator/`, root build and community files, `.env.example` |
| `private-handoff` | 125 | `design_handoffs/`: product spec, mockups with personal-looking data and remote third-party resources, the brand kit |
| `agent-harness` | 56 | `.claude/`, `scripts/harness/`, the `harness` and `claude-review` workflows |
| `agent-instructions` | 3 | `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` |
| `tracker-snapshot` | 1 | `TASKS.md` |
| `internal-notes` | 12 | `docs/` status, decisions, owner questions, minors, coverage, dependency approvals, `docs/handoff/` |
| `internal-security-review` | 1 | `docs/security/` |
| `prepublication-review` | 3 | This file, plus `candidate.mjs` and its test, which list the private paths (1 at `d40ee49e`) |
| `credential-file`, `unclassified` | 0 | Not shipped, always listed |

A fresh tree carries no earlier commits, authors or emails. The single commit needs a neutral author and committer. That choice belongs to the owner.

### Findings in the candidate

The object scanner returned 1 for 14 objects with 25 occurrences and no restricted paths. Gitleaks 8.30.1 (`git` and `dir` modes, `--redact=100`) returned 1 with 32 findings. Both modes found the same set. These units differ from the history scans above, so do not compare or sum the counts. No finding is a confirmed credential. Static review cannot prove that none was ever issued.

| Scanner and rule | Location | Class | Basis |
| --- | --- | --- | --- |
| object `bot-token`, 10 occurrences | `apps/worker/src/config.test.ts`, `integration/telegram-wiring.integration.ts`, `notifier/core/audience.test.ts`, `notifier/telegram/{api,sender,settings}.test.ts` | test fixture | Bot ids are the ascending and descending nine-digit runs. An offline comparison found the same 35-character suffix in seven occurrences as in the invalid-id fixture at `api.test.ts:43`. The other three differ in three positions. That suffix appears to match the sample token in Telegram's public Bot API documentation. This was recalled, not checked online. If a maintainer confirms it by hand, the history question above is answered for these strings. |
| object `private-key`, 14 occurrences | `apps/worker/src/notifier/push/jwt.test.ts`, `packages/checkers/src/cloud/{http,redact}.test.ts`, `packages/crypto/src/redact/{bypass,cost,edges,round3}.test.ts` | test fixture | PEM headers around short markers or repeated filler. None carries a key body. |
| object `provider-token`, 1 | `packages/crypto/src/redact/readable.test.ts:177` | test fixture | EXAMPLE suffix |
| gitleaks `private-key`, 4 | `packages/checkers/src/cloud/redact.test.ts:95`, `packages/crypto/src/redact/round3.test.ts:175,178,186` | test fixture | Same marker blocks |
| gitleaks `curl-auth-user`, 1 | `.github/workflows/ci.yml:163` | test fixture | Administrator of the throwaway RabbitMQ service container on 127.0.0.1 in CI |
| gitleaks `generic-api-key`, 1 | `infra/prod/README.md:459` | false positive | RFC 6455 sample `Sec-WebSocket-Key` nonce |
| gitleaks `generic-api-key`, 3 | `apps/web/src/features/maintenance/http.test.ts:24`, `secrets/secrets.test.tsx:584`, `team/source.test.ts:88` | false positive | Sequential `Idempotency-Key` values in request assertions |
| gitleaks `generic-api-key`, 10 | `apps/api/src/modules/alerting/{alerting,channels}.integration.ts:123,61`, `telegram/telegram.integration.ts:22`, `apps/worker/src/notifier/webhook/webhook.test.ts:180`, `packages/checkers/src/cloud/http.test.ts:1001`, `cloud/redact.test.ts:52,61,70,75`, `terraform/internal/client/client_test.go:16` | test fixture | Values built from alphabet or digit runs |
| gitleaks `generic-api-key`, 6 | `apps/android/.../alerts/{FcmBridgeTest,RecipientTest}.kt:21,35`, `apps/api/src/modules/secrets/secrets.integration.ts:730`, `apps/web/src/features/team/team.test.tsx:512`, `packages/contracts/src/checks/checks.test.ts:449` (one each), `packages/crypto/src/internal/primitives.test.ts:15` | test fixture | Named sentinels (`abc` runs, dictionary words, a token named secret), a repeated hex test key beside zero vectors |
| gitleaks `generic-api-key`, 4 | `packages/crypto/src/keyring/keyring.test.ts:192-195` | test fixture | Known-answer subkeys derived from the hash of a fixed fixture phrase |
| gitleaks `generic-api-key`, 3 | `packages/crypto/src/totp/totp.test.ts:16`, `totp/injected.test.ts:51,52` | test fixture | RFC 6238 appendix B secret |

The privacy review skips the text rules only for known media extensions. Any other file is read as text, even one with a NUL byte. The candidate has no such file. The review found no home-directory paths. The 18 media files have no PNG text or EXIF chunks and no JPEG EXIF segment. Visible pixels were not reviewed.

- **Email-like values.** The review flagged 270 lines in 58 files, mostly test fixtures. They use real registrable domains instead of reserved example names. One demo tenant domain looks like a real product of the owner. Counting hostnames as well, it occurs 445 times in 68 candidate files. It came from the mockups, which use it in 16 files. Another real-looking domain appears in status-page tests. Replace these with RFC 2606 names, or record the owner's consent.
- **Public IPv4.** The review flagged 334 lines in 64 files. Most are intended: public resolvers in DNS checks, cloud metadata addresses in SSRF deny lists, range-boundary vectors, historical example.com addresses and X.509 OIDs. Two groups need a decision. Demo sessions in `apps/web/src/features/auth/fake.ts:53-77` carry real allocated addresses. A cloud-provider address taken from the mockups is a DNS answer in seven checker and contract files. Use RFC 5737 addresses unless the owner confirms them.
- **Public IPv6.** The review flagged 63 lines in 16 files. It ignores loopback, mapped, link-local, unique-local and multicast addresses and the documentation prefixes 2001:db8::/32 and 3fff::/20. All 63 lines are intended:
  - Special-purpose prefix constants (NAT64, 6to4, Teredo and others) in `packages/checkers/src/cloud/ip.ts`, `dns.ts`, `apps/status/src/lib/visitor.ts` and `apps/status/README.md`.
  - Public resolver addresses in DNS checks.
  - Range-boundary vectors next to reserved blocks, and addresses of large public providers, in checker, status, API, worker and contract tests.

  None resembles a deployment address.
- **Personal identifiers.** The owner's GitHub account is the registry and release namespace. It appears 26 times on 25 lines in 16 files: 9 in `terraform/`, 5 in `infra/`, `.github/workflows/agent-release.yml` and `SECURITY.md`. This becomes public with the repository; the owner should confirm. The owner's first name is a fixture in `apps/api/src/modules/admin/admin.test.ts:306`. Replace it with a synthetic name.
- **Internal infrastructure.** `infra/prod/shared/` and the shared-server sections of `infra/prod/README.md` describe the owner's shared host. They cover the edge proxy, private networks, the trust chain and the separate infrastructure repository: 41 and 43 occurrences of its two names in 8 files. They contain no public address or real hostname. `dozor.sh` uses the overlay. The owner should decide to publish it as a generic example or to move it to the infrastructure repository.
- **References to excluded files.** 54 lines in 38 files. Ignore rules are harmless. Provenance comments in Android, iOS, site, status, web and `packages/ui` name the brand kit. Several things break:
  - `README.md` links the mockup screenshot, the spec, status, decisions, owner questions, `TASKS.md` and `CLAUDE.md`. Its `scripts/harness` commands do not exist in the candidate.
  - `CONTRIBUTING.md:3` links `AGENTS.md`.
  - The root `harness:test` script runs excluded paths.
  - `packages/ui/src/brand/Brand.test.tsx:10` reads the brand SVGs at test time.

  In the candidate, `node --test docs/open-source/license.test.mjs docs/open-source/audit.test.mjs` passes 5 of 6. The link check fails on the first README link.

The brand kit was reviewed on its own as a possible addition. It has 63 files and owner-confirmed MIT. Its only URL is the SVG namespace. It has no email-like values or addresses, no owner names and no PNG metadata. Including `design_handoffs/dozor-brand/` would fix the UI test and the brand comments. The product spec and mockups would still stay out.

### Owner decisions requested during the dry run

1. Choose the publication form: a fresh single-commit tree, as here, or the full history, which needs the history findings above resolved. Name the neutral author.
2. Decide whether the agent harness and its instructions stay private, as assumed here. Then a public `README.md`, `CONTRIBUTING.md` and root `package.json` must drop or replace the references above until the license test passes in the export.
3. Decide on the brand kit. Keep the product spec and mockups out unless every identity and third-party resource is cleared.
4. Replace or approve the owner-related demo domain, the real-looking fixture domains and addresses, and the first-name fixture.
5. Decide where the shared-host deployment notes belong.
6. Resolve the reporting-channel ordering constraint below before any visibility change. Repeat this dry run, the object scan and Gitleaks on the final export. Get explicit approval to publish.

## Candidate review on 2026-12-29

Publication remained on hold at review time. The owner requires GitHub Private Vulnerability Reporting. The repository API returned private visibility and the reporting settings endpoint returned HTTP 404. [GitHub documents this feature for public repositories](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configure-for-a-repository). The review did not verify a confidential reporting link.

### Follow-up review on 2026-12-30

The updated scanner reads the entry names in each unique Git tree, including aliases for the same object. It checks basenames before requesting blob contents. The same subtree can occur in many commits. The counts below cover distinct tree entries, not a sum across checkouts. Restricted counts refer to distinct object IDs, including any object with a restricted alias.

| Scope | Commits | Objects | Tree entries | Restricted | Pattern hits / occurrences |
| --- | ---: | ---: | ---: | ---: | ---: |
| `4a36bf19` | 4,266 | 37,048 | 232,551 | 0 | 45 / 77 |
| HEAD, local and remote-tracking branches and tags at review | 4,333 | 37,510 | 236,909 | 0 | 46 / 78 |

Both scans exited 1 because the content patterns still matched. The first bot-shaped value entered worker API and settings tests in `2b712fc1`. The sender tests in `82240412` introduced a second. Configuration and audience tests in `fe085a3a`, then wiring integration tests in `839e09d6`, reused this pair. This establishes reuse across tests. The original source of the strings still requires maintainer confirmation.

### Design export and personal data

Static inspection of 125 tracked files at `4a36bf19` identified the following items. No mockup scripts were executed, no remote assets were fetched, and no contact details are recorded here.

- The 25 files in the exported designs contain 21 occurrences of 11 distinct email-like addresses across three domains. Only two occurrences used common example-style domain labels. A Russian full-name heuristic also matched 24 times. Many values occur in profile, invitation and email fields. Confirm all identities are fictitious or replace them with synthetic data before release. Inspect earlier versions too. A pattern match alone does not identify a real person.
- The 32 screenshots and 41 other PNGs had no tEXt, zTXt, iTXt or eXIf metadata chunks. This does not cover visible text, faces, avatars or other identifying pixels. Review the rendered screenshots privately before publication. Include the image used by the root README.
- The design exports reference UNPKG resources for Phosphor, React, React DOM and Babel, and Google Fonts CSS. No inline image, font or application data URI was detected in the scanned text. Do not treat the owner's MIT grant as clearance for the remote resources. Review the support scripts and design-system bundle independently and retain notices for any redistributed third-party material.

### History and fixture triage

| Revision or scope | Commits | Objects | Object-pattern pairs | Occurrences | Restricted paths |
| --- | ---: | ---: | ---: | ---: | ---: |
| `2a279d6f` | 4,264 | 37,022 | 45 | 77 | 0 |
| HEAD plus local branches, remote-tracking branches and tags at review | 4,323 | 37,362 | 46 | 78 | 0 |

Both scans inspected 74 bodies containing NULs and returned 1. No finding was suppressed. Gitleaks 8.30.1 reported 32 findings for the candidate history and 36 across branches and tags. Different scanners count different things. Do not sum those totals.

| Scope | Assessment | Action |
| --- | --- | --- |
| 24 bot-format hits in worker tests | All 43 occurrences reduce to two strings with 32 of 35 suffix positions shared. Test pairing, fake transports and redaction cases are consistent with related fixtures. Static review cannot establish issuance. | Confirm their origin with the maintainer before publishing historical versions. Never submit them to a provider for validation. |
| 19 key header hits | 32 occurrences comprise 21 short marker pairs and 11 header fragments in JWT, HTTP and redaction tests. No conventional multiline PEM payload was observed in the reviewed matches. | Test inputs for rejecting or removing sensitive text. Keep the scanner active. |
| 2 provider-format hits | Both use the EXAMPLE suffix in redaction tests. | Example fixtures. |
| 27 generic Gitleaks matches in tests | Reviewed the redacted locations in Android and Terraform clients, API integration, web UI, worker, contract, checker, keyring and TOTP suites. They include patterned counters, alphabet sequences, named sentinel strings, fixed test vectors and expected outputs. | Consistent with synthetic inputs and assertions. No provider checks performed. |
| 3 Gitleaks key matches in candidate history | Redaction tests in `cc585fef`, `5d546ca5` and `ae540448`. | Short key-shaped test text. |
| 2 Gitleaks matches outside tests | WebSocket documentation nonce and local CI provisioning, detailed below. | Examples for local use. |
| 4 additional Gitleaks matches in `6a19e019` | Three TLS fixture blocks and one RabbitMQ test in a single unmerged local branch. One additional key-shaped object was found by the object scan. No remote-tracking branch or tag contained this commit. | Keep that branch private. Review fixture provenance before any push of that history. |

No active credential was confirmed. This is a static assessment with unresolved provenance, not proof of absence. No history was edited. Repeat both scans on the final candidate and inspect all refs intended for publication. Store any detailed reports privately.

### Distribution inventory

- The owner confirmed MIT for original mockups under `design_handoffs/` and the Dozor logo. The root LICENSE and workspace metadata agree. This grant does not relicense third-party materials embedded in a design export.
- Android bundles Inter 4.001 and 25 Phosphor-derived vector resources. The font metadata identifies the Inter Project Authors and SIL OFL 1.1. The [Inter notice](Inter-LICENSE.txt) and [Phosphor notice](Phosphor-LICENSE.txt) come from the locked packages @fontsource/inter 5.3.0 and @phosphor-icons/react 2.1.10. Include these notices in mobile distributions as well.
- Before a public export, check the bundled design scripts, third-party notices, screenshots, attachments and metadata for redistribution rights and personal data. Private GHCR images are separate from the public installer archive.

### Repeatable checks

Run from the root. The two object scans fail closed on any matching object. Use local redacted output only. These commands do not fetch remote history.

```sh
node --test docs/open-source/audit.test.mjs docs/open-source/license.test.mjs docs/open-source/candidate.test.mjs
node docs/open-source/candidate.mjs HEAD --manifest --export <empty directory outside every checkout>
# in that directory: git init, commit once, then run audit.mjs HEAD, both gitleaks modes and the license test
node docs/open-source/audit.mjs HEAD
node docs/open-source/audit.mjs --all-refs
gitleaks git --redact=100 --log-opts=HEAD .
gitleaks git --redact=100 --log-opts="--branches --remotes --tags" .
```

## Release history review on 2026-12-27

Scanned the history reachable from `09f1dc66` (4,249 commits and 36,909 Git objects). The updated scanner
checks embedded ASCII even when a body contains NUL bytes, plus UTF-16 text with a byte-order mark.
All 74 NUL-containing bodies were inspected, including a TypeScript source. They added no matches.
The scan found 77 occurrences across 45 object-pattern pairs. It returned 1 as expected.
No paths matched the restricted-path rule. This is a format check, not a clearance for public release.

An independent Gitleaks 8.30.1 scan with full redaction returned 32 findings. Its units differ from
the object scan. Do not sum the counts or infer that the smaller set is a subset of the larger one.

| Finding | Evidence | Disposition |
| --- | --- | --- |
| 1 generic key in the installation guide | `a7a02cbc`, `infra/prod/README.md:370`, matches the standard WebSocket sample nonce | Documentation example |
| 1 curl authentication finding | `4e3a8220`, `.github/workflows/ci.yml:116-117`, local CI service provisioning | CI fixture, keep isolated |
| 27 generic keys and 3 key blocks | Test files, including integration and redaction suites | Triaged on 2026-12-29 above |
| 2 provider-shaped matches in the object scan | Both end in the EXAMPLE marker | Example fixtures, triaged above |

No matches were sent to providers. No credentials were revoked and no history was rewritten.
Review the other branches and tags separately. Check image metadata, embedded text in other encodings,
untracked distribution files and artwork rights before changing repository visibility.

Run `node --test docs/open-source/audit.test.mjs` to check scanner behaviour with generated data.
Run `node docs/open-source/audit.mjs HEAD` for the object scan and `gitleaks git --redact=100 --log-opts=HEAD .`
for a separate local check. Keep any detailed reports private and outside the repository.

## History scan on 2026-12-25

Ran `node docs/open-source/audit.mjs a2982d7cdfed1352aaf6498a3d68ea0bccd4652a` on the candidate branch. The scan visited 4,221 commits and 36,398 Git objects, skipped 74 binary bodies, and found no restricted file paths. It flagged 45 object-pattern pairs in test sources. The nonzero exit is intentional.

| Pattern | Hits | Paths requiring private review |
| --- | ---: | --- |
| Bot credential format | 24 | Worker config tests, Telegram wiring, audience, API, sender and settings tests |
| Key header | 19 | Worker JWT, cloud HTTP and redaction, crypto redaction tests |
| Provider credential format | 2 | Crypto redaction readable tests |

The scanner prints Git object identifiers only. Resolve them locally against `git rev-list --objects HEAD`. A path in a test directory does not establish that the credential is synthetic. No values were printed, validated with a provider or committed to this report. Nothing was revoked or removed from history.

## Historical prepublication checklist

- Resolve the remaining fixture provenance questions. Rotate any genuine credentials before purging them from every reachable branch, tag and release. Coordinate any history rewrite separately.
- Repeat on the final candidate and inspect other public refs, binary assets, Git LFS, screenshots, issue attachments, internal infrastructure references and personal data. This format scan does not cover arbitrary secrets. Repeat the independent redacted scan on the final revision.
- Retain the bundled asset notices and check any remaining vendored material. Confirm the private reporting channel in GitHub settings and test the link in SECURITY.md.
- Check anonymous access to release artifacts, documentation and images before advertising the installer. Obtain explicit owner approval for publication.
