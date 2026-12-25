# Prepublication review

The repository remains private. Publishing code and changing the repository visibility are separate actions.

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
- Repeat on the final candidate and inspect other public refs, binary assets, Git LFS, screenshots, issue attachments, internal infrastructure references and personal data. This format scan does not cover arbitrary secrets. Use an independent secret scanner in redacted mode.
- Check licenses for fonts, artwork, mockups and vendored material. Confirm the private reporting channel in GitHub settings and test the link in SECURITY.md.
- Check anonymous access to release artifacts, documentation and images before advertising the installer. Obtain explicit owner approval for publication.
