# orgs module (T-031, T-158)

The action of every route is the one of its descriptor (T-144); no route names its own.

| Endpoint | Action (core) | Notes |
|---|---|---|
| `POST /orgs` | none, `newOrg` | company, settings, environments (core `validateEnvironmentSet`, on-call on for production only), creator as owner; slug found by savepoint retries (`slug.ts`) |
| `GET /orgs/{org}` | `view` | company-wide: a member limited to some environments is refused (Q-57 open) |
| `PATCH /orgs/{org}` | `org.settings`, `ai_enabled` also `org.ai` | before/after audited |
| `POST /orgs/{org}/leave` | `org.leave` (reach `self`) | any member, limited too (Q-39 16); company row, then own row, owners locked before counting; the last owner gets 409 `conflict` |
| `GET /orgs/{org}/members` | `view` | at most 1000, oldest first; Q-57 open, so a limited member is refused |
| `PATCH /orgs/{org}/members/{user}` | `roles.manage` | core `validateMemberUpdate`; owner rows `FOR NO KEY UPDATE` when the target is an owner |
| `DELETE /orgs/{org}/members/{user}` | `members.manage` | company row first; invites and tokens of the removed person lose their sender (FK `SET NULL`) |
| `GET /orgs/{org}/invites` | `members.manage` | not accepted (pending and expired), newest first, at most 1000 |
| `POST /orgs/{org}/invites` | `members.manage` | core `validateInvite`; earlier invites of the address that are not accepted are deleted (replaced) |
| `POST /orgs/{org}/invites/{id}/resend` | `members.manage` | same id, new token and 7 days; the resender becomes the sender (checked against their rights now) |
| `DELETE /orgs/{org}/invites/{id}` | `members.manage` | the row is deleted; accepted or unknown: 404 |
| `POST /invites/{token}/accept` | public | `accept.controller.ts` + `accept.ts`: new account (cookie or app tokens) or the signed-in account of the invited address |
| `GET /invites/{token}` | public | preview for web A5 (`preview.ts`, T-250): company name, address, role, environment NAMES of the scope, sender's name, expiry; `no-store` |

Invites:

- Every change of invites takes the company row `NO KEY UPDATE` first, and so do leaving, removal and the archive of an environment;
  acceptance then locks the invite `FOR UPDATE` and the sender's membership `FOR SHARE` (see `accept.ts` for the deadlock note).
- The token is only in the letter; the database keeps its SHA-256. Unknown, expired, used, replaced and revoked tokens answer
  `token_invalid` alike; refused tries count per client address (5 in 15 minutes lock it for 15 minutes, 429, per process; key below).
- The audit snapshot of an invite has no address (PII; Q-62 4): id, role, scope, sender, expiry.
- Mail: `invite-delivery.ts`, after the COMMIT, through `@dozor/mailer` (kind `invite`) with the SMTP settings of the sign-in module;
  without SMTP the invite id is logged. No outbox kind for mail exists, so a failed letter is not retried (resend).
- Letter limits (`invite-limits.ts`, INTERIM until Q-104): create and resend send at most one letter per address per minute (keyed
  by a hash of the normalised address; in the memory of ONE process, like the other limits: N processes allow N letters a minute)
  and at most 100 letters per company within 24 hours (counted from the audit log, so across processes). 429 with Retry-After.
- Acceptance: the locked invite must still carry the hash of the presented token (a resend keeps the id, changes the hash).
  Refused tries are keyed by `addressKey(request.ip)`: TRUSTED_PROXIES followed, IPv6 by its /64.
- Preview (`GET /invites/{token}`): the same hash lookup, then `inviteOfToken` and `usableScope` of `accept.ts` without locks, so it
  shows a link exactly when acceptance would take it now; token_invalid alike for unknown, malformed, expired, used, revoked, replaced
  and resent-old links; invalid_state (409) like the acceptance for a sender without the right to invite and a scope with no
  environment left. Refused previews count in the SAME counter and key as refused acceptances (one budget of 5 per 15 minutes per
  client address for both routes), and a good preview resets nothing. On both routes a cross-site request (`Sec-Fetch-Site` /
  `Origin` of another site) is refused with 403 BEFORE the counter: a page of another site cannot lock its visitors' address out by
  loading junk links. No locks and no writes of its own (an ordinary transaction: the database client has no read-only tenant
  scope). It does not know who will accept: for an address that is a member already it shows a usable invite, and the acceptance
  then answers already_member (409). No ids, token, hash or sender address in the answer; archived
  environments are not named. The address is shown in full or masked (`previewEmail` of the module options, no default; shipped
  `full`, INTERIM: an open product point of T-250). Not shown: teams (no column yet), member and service counts (data minimisation).
- Not yet: teams on an invite (Q-62 9) need an `invites.teams` column (database task).

Tests: `pnpm --filter @dozor/api exec vitest run src/modules/orgs` (unit) and, with two slots,
`DOZOR_IT_DATABASES=dozor_tNNN,dozor_tNNNb pnpm exec vitest run --config test/vitest.integration.config.ts src/modules/orgs` in `apps/api`.
