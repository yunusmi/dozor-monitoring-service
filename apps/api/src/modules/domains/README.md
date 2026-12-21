# domains: confirmed ownership of domains and the limits of unconfirmed ones (T-086, BUSINESS_LOGIC 12)

| Endpoint (local descriptors, TODO-contracts) | Who | What |
|---|---|---|
| `GET /api/v1/domains` | `view` | the domains of the company, confirmed or not, with the instructions |
| `POST /api/v1/domains {domain, method: dns\|file}` | `org.settings` (open) | a challenge for a TXT record `_dozor-verification.<domain>` or a file `https://<domain>/.well-known/dozor-verification.txt`, both `dozor-verification=<challenge>` |
| `POST /api/v1/domains/{id}/verify` | `org.settings` | looks now: `verified`, `not_found`, `unreachable`; 429 with Retry-After within the cooldown |
| `DELETE /api/v1/domains/{id}` | `org.settings` | forgets the domain; a confirmed one only when the checks it covered pass the limits of unconfirmed domains (T-213) |

All are audited (`objectType: domain`, without the challenge). At most 100 domains per company; a domain once per company (two
companies may confirm the same one, each with its own challenge).

- Names (`name.ts`): public DNS names only; IPs in any spelling, single labels, ports, paths, wildcards and special-use/internal TLDs
  (`local`, `internal`, `localhost`, `arpa`, `test`, `onion`, ...) are refused before anything is resolved.
- Look-up (`verifier.ts`): SSRF-safe. DNS: a TXT query through a fresh c-ares resolver, only compared. File: the HTTP checker of
  `@dozor/checkers` with a public-only policy, port 443, https, no redirects, 1 KiB body, `hideForbiddenNames`; the answer is one word,
  never an address, status, body or error text. Tests: `module.ts` exports `domainsModule(verifier)`.
- Three steps (T-202, `app/probe-steps.ts`): the request stamps the look on the row (`last_checked_at`, the start of its cooldown) and
  audits it (`domains.verify`), then commits; the look-up runs with no transaction or connection held under `VERIFY_CAPS` (2 at once
  per process, 1 per company, 1 per caller, 6 s); a second short transaction writes the outcome only when the row is still there with
  the same stamp (`settleLook`: deleted -> 404, stamped again -> 409, nothing written) and audits it (`domains.verify.outcome`).
- Gate (`gate.ts`): before any lock, per process: at most 2 stamps at once, 1 per company, 10 looks per minute per company, and a
  cooldown per (company, domain name) that survives deleting and creating the domain again. The caps are checked before the name is
  counted. A refusal is 429 with Retry-After at once, never a queue. The numbers are in `VERIFY_POLICY`. One gate per process
  (`VERIFY_GATE`, T-272) is shared with the status pages' verify-domain, as `VERIFY_CAPS` are: alternating the two routes does not
  double a company's looks.
- Tests: `domains.test.ts` (names, SSRF of the look-up with fake DNS and dialer, limits), `gate.test.ts` (the gate, and the file
  look-up end to end through a real local TLS server with a test root: 200 -> checker -> preview -> verified),
  `domains.integration.ts` (HTTP on a slot database, stand-in verifier), `probe-steps.integration.ts` (T-202: a pool of two
  connections with blackhole look-ups, a deletion during a look-up, a failing look-up, and the checks probe path `testProbe`),
  `claims.test.ts` and `release.integration.ts` (T-356: the claims released by a revoke and a deletion, with the status pages and the
  public look-up in one process).
- Limits (`limits.ts`): for the checks module (T-166): `enforceUnverifiedDomainLimits(tenant, {host, intervalSeconds,
  existingUnverifiedChecks})` in the transaction of a cloud check change; the count of the other unconfirmed checks is the caller's
  (`isHostVerified`).
- Deleting a confirmed domain (T-213): the company row NO KEY UPDATE (as a save of a check takes it; after the pages, see below), then the domain rows; after
  the row is gone every cloud check of the company that now reaches a host no confirmed domain covers is judged as a saved check is
  (`services/reach.ts`): `domain_not_verified` (an interval under the limit) or `limit_reached` keeps the domain (Q-06 open: refused,
  never paused). More checks than `COUNT_SCAN_LIMIT` (`domainsModule(..., scanLimit)`): refused, fail closed. A domain never confirmed
  is deleted without a judgement. A confirmed domain revoked by a look (proof gone) is not judged: that is not a request to refuse.
  A row a look revoked earlier is deleted without a judgement too: its checks were already paused by the revoke (below), so nothing new
  becomes unconfirmed, and the pauses stay.
- Pause of the cloud runs on a revoke (T-353, Q-123 of 2026-12-21): a look that revokes a confirmed row (here and in the status page
  verify-domain) reads the checks a revoke may pause (a cloud location, not a heartbeat, running; at most `COUNT_SCAN_LIMIT`: with more
  the look revokes, pauses nothing and marks its outcome entry `checks_pause: pending`, and the worker's sweep pauses them in a transaction
  of its own, apps/worker domains/pause.ts) (`pause.ts`, `pauseOnRevoke`) and plans with
  `planRevokePauses` of `@dozor/core/checks`: the cloud checks that reached the ended domain and now reach a host no confirmed domain
  covers are taken oldest first; one the limits still allow (`allowedUnconfirmed`: interval >= 300 s and under 20 per company) is counted
  and runs, one over them gets `cloud_paused_reason = 'domain_revoked'` (agent locations keep running; an open incident is left as is).
  Audit `checks.cloud_paused` per check (`{cloud_paused_reason, cloud_paused_at, domain, domain_id, cause: proof_gone}`). A look that
  confirms a row (from null) resumes every paused check whose hosts are all covered now (`resumeOnConfirm`, `planResumes`, audit
  `checks.cloud_resumed`, cause `domain_confirmed`). The revoke takes the company NO KEY UPDATE after the pages and before the domain rows
  (`serialiseCompany`), a confirm before its row: a concurrent check save (which takes the company row first) is waited for and read.
- Status page claims (`claims.ts`, T-356): when a look revokes a confirmed row (`settleLook`) or a confirmed row is deleted, every status
  page of the company whose `domain_verified_at` that row covered and no other confirmed domain covers loses it in the same transaction
  (audited with the action the worker's sweep uses, `statusPages.domain.released`; the entry has `before.domain_verified_at` and
  `after: {domain_verified_at: null, domain: <the released name>, domain_id, reason: proof_gone | domain_deleted}`), so the new
  owner of the name can confirm it at once; after the COMMIT the names leave the domain look-up cache of this process (`evictDomains`,
  other API processes within their 30 s). A refusal or rollback (409 of a settle, a T-213 refusal) releases and evicts nothing.
  Coverage is `covers` of `name.ts` (DOMAIN_RULES), the same as the status pages and the worker (T-277). Lock order of T-277: the
  company KEY SHARE, every page whose name the row covers, confirmed or not (NO KEY UPDATE, id order: a page being confirmed right now
  is waited for and read as committed), for a deletion then the company NO KEY UPDATE (after the pages, as the status editor takes it
  after its page: the other order deadlocks), every domain row of the company (NO KEY UPDATE, id order, `lockDomains`), then a deleted
  row FOR UPDATE. A look whose outcome cannot revoke (`verified`, `unreachable`, or `onProofGone: keep`) locks its row alone.
  Remaining gap: a page that takes a covered name while the revoke or deletion runs (a page renamed into the name, or a new page with
  it) is not among the locked pages, and the status editor judges "covered" on unlocked domain rows (status/domain.ts
  `coveredByConfirmed`), so it can be confirmed by the domain that is ending and keep that claim; the worker's sweep releases it (T-277).

Open questions as parameters (one place each): Q-06 limits `UNVERIFIED_DOMAIN_LIMITS` (300 s, 20; the values live in
`@dozor/core/checks` `UNCONFIRMED_DOMAIN_LIMITS`, shared with the worker); Q-67 and coverage `DOMAIN_RULES`
(no IDN; DNS covers subdomains, a file only its host); `VERIFY_POLICY` (cooldown 30 s, a proof that is gone revokes, 2 at once, 1 per company, 10 per minute per company);
`PROBE_SETTINGS` (5 s, `denyCidrs` of Dozor itself empty until Q-24); `DOMAINS_MANAGE` (owner and admin); `MAX_DOMAINS` 100.

Known gaps: the gate and the caps are per process (several API processes multiply its numbers; the row cooldown holds across them); the DNS TXT
look-up is tested with a fake transport only.
