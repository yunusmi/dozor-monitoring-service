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
