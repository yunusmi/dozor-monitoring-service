---
paths:
  - "apps/api/**"
  - "apps/worker/**"
  - "apps/agent/**"
  - "packages/core/**"
  - "packages/contracts/**"
  - "packages/database/**"
  - "packages/checkers/**"
  - "packages/crypto/**"
  - "packages/mailer/**"
  - "packages/openapi/**"
  - "infra/**"
  - "terraform/**"
---

# Backend rules

- `packages/core` is pure: no I/O, no clock, no dependencies; domains do not import each other, except `time` after T-019 (see its README).
- Every tenant table has `org_id` and RLS; notifications go through the outbox in the same transaction as the state change.
- A URL or host that comes from a user is an SSRF risk: check the resolved address, also after redirects.
- Public API changes are additive only; released clients keep working.
- Validation schemas are the single source of truth for request validation.
- Errors use the project's typed error class; no swallowed `catch`.
- Migrations are reversible; procedure - skill `database-migration`.
- Heavy work runs off the request path (queue/worker); no N+1 queries.
- Logs never contain secrets or personal data.
- Database access is Sequelize; schema changes only through sequelize-cli migrations with a working `down`, never `sequelize.sync()`.
- A tenant query without a transaction with `app.org_id` is a defect, whatever RLS does.
- Row locks: every insert that references `orgs` or `memberships` (idempotency keys, audit log, tokens, invites) takes `FOR KEY SHARE` on that row. To serialise writers on a parent row whose key you do not change, lock it with `NO KEY UPDATE` (`transaction.LOCK.NO_KEY_UPDATE`), never `FOR UPDATE` (advisory locks are refused by the SQL guard of `@dozor/database`). `FOR UPDATE` deadlocks against the request's own FK inserts. Only a row you delete needs `FOR UPDATE`. A concurrency test must be able to fail without the lock, and it must assert the error code, because a deadlock is also a 409.
