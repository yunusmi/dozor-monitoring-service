# Prepublication review

The repository remains private. Publishing code and changing the repository visibility are separate actions.

## Candidate review on 2026-12-29

Publication remains on hold. The owner requires GitHub Private Vulnerability Reporting. The repository API returned private visibility and the reporting settings endpoint returned HTTP 404. [GitHub documents this feature for public repositories](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configure-for-a-repository). The owner must resolve this ordering constraint before any visibility change. The project has no verified public reporting link today.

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
node --test docs/open-source/audit.test.mjs docs/open-source/license.test.mjs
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

## Before changing visibility

- Resolve the remaining fixture provenance questions. Rotate any genuine credentials before purging them from every reachable branch, tag and release. Coordinate any history rewrite separately.
- Repeat on the final candidate and inspect other public refs, binary assets, Git LFS, screenshots, issue attachments, internal infrastructure references and personal data. This format scan does not cover arbitrary secrets. Repeat the independent redacted scan on the final revision.
- Retain the bundled asset notices and check any remaining vendored material. Confirm the private reporting channel in GitHub settings and test the link in SECURITY.md.
- Check anonymous access to release artifacts, documentation and images before advertising the installer. Obtain explicit owner approval for publication.
