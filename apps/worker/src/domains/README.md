# domains: re-verification of confirmed domains (T-277)

A company that confirmed a domain (apps/api domains module, BUSINESS_LOGIC 12) and later lost it kept the confirmation for ever, and
its status page kept the unique verified claim on the name (`status_pages_custom_domain_key`): the new owner got 409. `ReverifySweep`
(`sweep.ts`) looks at every confirmed `domain_verifications` row again and releases a confirmation whose proof stayed definitely gone.

| File | What |
|---|---|
| `params.ts` | `INTERIM_REVERIFY_PARAMS`: a look every 6 h (`intervalMs`), a release after 72 h (`graceMs`). Not in the spec: open for the owner. |
| `probe.ts` | `DomainProofProbe`: the TXT record or the file, as the API's verifier, with an injectable `DnsTransport` and `Dialer`. Only NXDOMAIN, NODATA, an answer without the value, or an HTTP answer that is not 5xx/408/429 count as gone; anything else is `unreachable`. `productionProofProbe` for the running worker. |
| `decide.ts` | Pure rules: the streak (audit entries `domains.reverify.missing|restored|released`), `decide`, coverage of a confirmed domain (DNS: subdomains, file: exact, the API's PLACEHOLDER). |
| `sweep.ts` | Companies (dozor_system, ids only) -> due rows (dozor_app, RLS) -> stamp (`SKIP LOCKED`, `last_checked_at`) -> look (no transaction) -> settle (company KEY SHARE, covered pages, row; compare-and-set on the stamp). |

Rules: a release needs a look that finds the proof gone and another one at least `graceMs` later that still finds it gone, with no
look in between that found it; `unreachable` (SERVFAIL, time-out, a thrown look, an aborted look) never starts, continues or ends the
wait. A release clears `verified_at` of the row and `domain_verified_at` of every page of the company the row covered and no other
confirmed domain of the company covers; all audited with actor `system`, source `api` (INTERIM as the janitor's). Cloud checks of a
released domain keep running: the limits of unconfirmed domains are judged when a check is saved (API), the same as after an API look
that revokes; re-judging existing checks is T-213.

Wiring (not in this directory): `apps/worker/src/worker.ts` starts `new ReverifySweep({ system, app, logger, probe:
productionProofProbe({ denyCidrs }) })` with the scheduler (`WORKER_SCHEDULER=on`) and stops it with the other producers;
`apps/worker/src/config.ts` may read the two parameters and the deny list.

Tests: `decide.test.ts`, `probe.test.ts` (fake DNS and dialer, no network), `reverify.integration.ts` (slot database).
