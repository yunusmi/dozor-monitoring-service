# status: the status page editor (T-090, P1)

| Endpoint | Who | What |
|---|---|---|
| `GET /api/v1/status-pages` | `status_page.view` | pages, newest first (keyset by created_at, id), each with its components and `domain_challenge` |
| `POST /api/v1/status-pages` | `status_page.manage` (engineer; `custom_domain` admin) | create with components (array order = display order) |
| `PATCH /api/v1/status-pages/{id}` | same | change; `components` replaces the list |
| `POST /api/v1/status-pages/{id}/verify-domain` | `status_page.domain` (admin) | looks for the TXT proof now |
| `GET /api/v1/status-pages/{id}/preview` | `status_page.view` | TODO-contract: the live preview of the T-092 editor |

All changes are audited (`status_page`, and `domain` when a domain row is created or looked at). The ops tables have no models in
the API: reads and writes are raw SQL with `org_id` (store.ts).

- Domain (domain.ts): the proof is the one of the domains module (T-086): TXT `_dozor-verification.<domain>` =
  `dozor-verification=<challenge>`, the challenge of the company's `domain_verifications` row for that name, created (method dns) when
  a page first names the domain. So the page answer carries the challenge before the first check (T-092 review). A domain a confirmed
  domain of the company covers (itself, or a parent confirmed by DNS) is confirmed at once. Another company that confirmed the same
  name first wins: 409 `conflict` on `body.custom_domain` (unique index of verified domains).
- Components keep their id when their name is unchanged (TODO-contract: `ComponentInput` has no id).
- Slug taken (in any company): 409 `slug_taken` on `body.slug`.

Known gaps: the look-up runs inside the request transaction like the domains module (T-202 moves probes out of it); this module has
its own `ProbeGate`, so a process may run the gate's numbers once for domains and once for status pages; a domain row with method
`file` is looked up by DNS here and marked verified on that row; routing (CNAME to the pages host) is not checked (Q-67).
