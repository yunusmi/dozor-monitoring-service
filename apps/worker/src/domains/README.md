# domains: re-verification of confirmed domains (T-277)

A company that confirmed a domain (apps/api domains module, BUSINESS_LOGIC 12) and later lost it kept the confirmation for ever, and
its status page kept the unique verified claim on the name (`status_pages_custom_domain_key`): the new owner got 409. `ReverifySweep`
(`sweep.ts`) looks at every confirmed `domain_verifications` row again and releases a confirmation whose proof stayed definitely gone.

| File | What |
|---|---|
| `params.ts` | `INTERIM_REVERIFY_PARAMS`: a look every 6 h (`intervalMs`), a release after 72 h (`graceMs`). Not in the spec: open for the owner. |
| `probe.ts` | `DomainProofProbe`: the TXT record or the file, as the API's verifier, with an injectable `DnsTransport` and `Dialer`. Gone: NXDOMAIN, NODATA, an answer without the value, an HTTP answer that is not 5xx/408/429, or (file) a host whose own A/AAAA look-up says NXDOMAIN or NODATA for both. Anything else is `unreachable`. `productionProofProbe` for the running worker. |
| `decide.ts` | Pure rules: the streak (audit entries `domains.reverify.missing|restored|released`, and API looks `domains.verify.outcome` / `statusPages.verifyDomain.outcome` with outcome `verified`, which end it), `decide`, coverage of a confirmed domain (DNS: subdomains, file: exact, the API's PLACEHOLDER). |
| `sweep.ts` | Companies (dozor_system, ids only) -> company pass (dozor_app, RLS: uncovered page claims released, due rows) -> stamp (`SKIP LOCKED`, `last_checked_at`) -> look (no transaction) -> settle (company KEY SHARE, covered pages, all rows of the company in id order; compare-and-set on the stamp). |

Rules: a release needs a look that finds the proof gone and another one at least `graceMs` later that still finds it gone, with no
look in between (of the sweep or of the API) that found it; `unreachable` (SERVFAIL, time-out, a thrown look, an aborted look, a
refused connection, a TLS failure) never starts, continues or ends the wait. A release clears `verified_at` of the row and
`domain_verified_at` of every page of the company the row covered and no other confirmed domain of the company covers. A page claim that
no confirmed domain of the company covers at all (the API revoked the row after a look, or the row was deleted) is released on the
next company pass, without a wait. All audited with actor `system`, source `system` (a job of the worker, Q-62 answer 5; deploy migration 0003-99 first). A release pauses the cloud
runs of the checks over the limits of unconfirmed domains (T-353, `pause.ts`, the same plan as the API look: `planRevokePauses` of
`@dozor/core/checks`; audit `checks.cloud_paused` by system); the scheduler then moves their due rows but publishes no cloud job, agent
locations keep running. A later confirmation by the API resumes them. The pause never holds up the release: the release commits with
`checks_pause: pending` in its audit entry, the pause runs right after in a transaction of its own (the company NO KEY UPDATE, the domain
rows, the check rows; only the checks a revoke may pause are read, at most `MAX_PAUSE_CHECKS`) and writes `domains.checks_paused` on the
row. A pause still pending (a crash or failure in between, an API look whose company had too many checks) is done by a later company pass
(`PENDING_SQL`); pending revokes are replayed in their order. Gap: a revoked row deleted before its pause was done takes the pending mark
with it (the rows are what the pass reads); more than `MAX_PAUSE_CHECKS` candidates: a warning every pass, nothing paused.

Open questions: the two values of `params.ts`; Q-24: a file-confirmed host that now resolves only to denied addresses (private, or
Dozor's own, e.g. a CNAME to the Dozor pages host) stays `unreachable` and is never released.

Wiring: `apps/worker/src/worker.ts` starts `ReverifySweep` with `productionProofProbe({ denyCidrs })` on the scheduler instance
(`config.domainReverify`, read by `config.ts` from `DOMAIN_REVERIFY_INTERVAL_HOURS`, `DOMAIN_REVERIFY_GRACE_HOURS`,
`DOMAIN_REVERIFY_DENY_CIDRS`; see apps/worker/README.md) and stops it with the other producers. The stop aborts the tick in flight: every
scope gets the sweep's signal (the statement is cancelled) and so does the look-up. The first tick comes `firstTickMs` (default a tick)
after the start.

Tests: `decide.test.ts`, `probe.test.ts` (fake DNS and dialer, no network), `sweep.test.ts` (start and stop, the audit source),
`reverify.integration.ts` (slot database, only its own companies).
