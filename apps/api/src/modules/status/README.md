# status: the status page editor (T-090, P1)

| Endpoint | Who | What |
|---|---|---|
| `GET /api/v1/status-pages` | `status_page.view` | pages, newest first (keyset by created_at, id), each with its components and `domain_challenge` (`StatusPageView`) |
| `POST /api/v1/status-pages` | `status_page.manage` (engineer; `custom_domain` admin) | create with components (array order = display order) |
| `PATCH /api/v1/status-pages/{id}` | same | change; `components` replaces the list |
| `POST /api/v1/status-pages/{id}/verify-domain` | `status_page.domain` (admin) | looks for the TXT proof now |
| `GET /api/v1/status-pages/{id}/preview` | `status_page.view` | the live preview of the T-092 editor (`statusPages.preview`) |

All changes are audited (`status_page`, and `domain` when a domain row is created or looked at). The ops tables have no models in
the API: reads and writes are raw SQL with `org_id` (store.ts).

- Domain (domain.ts): the proof is the one of the domains module (T-086): TXT `_dozor-verification.<domain>` =
  `dozor-verification=<challenge>`, the challenge of the company's `domain_verifications` row for that name, created (method dns) when
  a page first names the domain. So the page answer carries the challenge before the first check (T-092 review). A domain a confirmed
  domain of the company covers (itself, or a parent confirmed by DNS) is confirmed at once. Another company that confirmed the same
  name first wins: 409 `conflict` on `body.custom_domain` (unique index of verified domains).
- Components: an entry with `id` (ComponentInput.id, T-269) keeps that id through a rename or a reorder; the id must be a component of
  this page, named once (400 `validation_failed` on `body.components.<n>.id`; a new page takes none). An entry without `id` keeps the id
  of a component whose name is unchanged and that no other entry named; any other gets a new id.
- Slug taken (in any company): 409 `slug_taken` on `body.slug`.

- Verify-domain runs in three steps (T-291, the pattern of T-202 in app/probe-steps.ts): (1) the request transaction reads the page and
  its domain row, makes the row when missing (audited), answers at once when a confirmed domain covers the name, else checks the
  cooldown and the caps, stamps `last_checked_at` on the row and audits it (`statusPages.verifyDomain`), then commits; (2) the DNS
  look-up runs with no transaction, connection or row lock held, under the caps `domains.verify` (VERIFY_CAPS_OF, shared with the domains module); the domain row is locked in step 1 (company, page, row) so the cooldown is read after any stamp committed meanwhile;
  (3) a second short transaction re-reads the page and the row and writes the outcome (`statusPages.verifyDomain.outcome` on the
  domain, the page entry with `outcome`). Page deleted or domain row deleted meanwhile: 404, nothing written. The page names another
  domain, or the row was looked at again (another stamp): 409 `conflict`, nothing written; the stamp of step 1 stays, so the
  cooldown holds. A look-up that ran out of time is `unreachable`; one that throws fails the request (500) after step 1 committed.

- Publishing an update (T-271, updates.ts): `publishStatusUpdate` writes the `status_updates` row and its `status_email` outbox row in the
  caller's transaction; the worker mails it to the confirmed subscribers (apps/worker/src/notifier/status). No route here publishes yet:
  POST /incidents/{id}/status-page (T-268) must publish through it.

- The gate before the stamp (rate per company, cooldown of a name, stamps at once) is the domains module's `VERIFY_GATE`, the same
  object for both routes (T-272): a company's looks through /domains and through /status-pages count together, as the caps do.
  `status-probe.integration.ts`: a pool of ONE connection is free while the look-up waits, no transaction of the API is open, and the
  caps and the rate hold across both routes.

- Public caches (T-309): after the COMMIT of a change (PATCH) the page's snapshots (old and new slug, `evictSnapshots`) and the
  custom-domain look-up of its old and new domain (`evictDomains`, public/domains.ts) are dropped in this process; the domain names
  are dropped on every change, since the look-up maps a name to the slug. A verify-domain look that moves the page's confirmation
  drops its name after the COMMIT of the step that wrote it (step 1 for a covered name, step 3 through `SettleStep.afterCommit`); a
  rollback drops nothing. So the next look-up of the same process reads the row again. Not told: other API processes, and a release
  by the worker's re-verification sweep (T-277, another process). There a changed or unconfirmed domain keeps answering with its
  page for up to PUBLIC_CACHE_SECONDS (30 s); no cross-process signal for now. The eviction shortens only the API's part: the
  status server's own read cache (apps/status, 30 s) and a CDN in front are not told either and may add up to their own 30 s.

Known gaps: the gate and the caps are per process (several API processes multiply them; the row cooldown holds across them); a domain row with method `file` is looked up by DNS here and marked verified on that
row; routing (CNAME to the pages host) is not checked (Q-67).
