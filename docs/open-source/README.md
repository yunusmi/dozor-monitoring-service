# Prepublication review

The repository remains private. Publishing code and changing the repository visibility are separate actions.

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
| 27 generic keys and 3 key blocks | Test files, including integration and redaction suites | Review privately before publication |
| 2 provider-shaped matches in the object scan | Both end in the EXAMPLE marker | Consistent with examples, review privately |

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

- Have a maintainer privately classify the 45 hits. Rotate any genuine credentials before purging them from every reachable branch, tag and release. Coordinate any history rewrite separately.
- Repeat on the final candidate and inspect other public refs, binary assets, Git LFS, screenshots, issue attachments, internal infrastructure references and personal data. This format scan does not cover arbitrary secrets. Repeat the independent redacted scan on the final revision.
- Check licenses for fonts, artwork, mockups and vendored material. Confirm the private reporting channel in GitHub settings and test the link in SECURITY.md.
- Check anonymous access to release artifacts, documentation and images before advertising the installer. Obtain explicit owner approval for publication.
