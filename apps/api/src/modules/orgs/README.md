# orgs module (T-031, T-158)

The action of every route is the one of its descriptor (T-144); no route names its own.

| Endpoint | Action (core) | Notes |
|---|---|---|
| `POST /orgs` | none, `newOrg` | company, settings, environments (core `validateEnvironmentSet`, on-call on for production only), creator as owner; slug found by savepoint retries (`slug.ts`); the address it was created from in `org_signups` (T-461, `signup-address.ts`, see below) |
| `GET /orgs/{org}` | `view` | company-wide: a member limited to some environments is refused (Q-57 open) |
| `PATCH /orgs/{org}` | `org.settings`, `ai_enabled` also `org.ai`, `mfa_required` also `org.mfa_policy` (owner) | before/after audited (the company row and `mfaRequired` of org_settings); `accountRows` (the owner's own credentials for the switch-on rule) |
| `POST /orgs/{org}/transfer-ownership` | `org.transfer_ownership` (owner) | T-383, `transfer.controller.ts`: to an admin of every environment; the owner becomes an admin in the same transaction; both member rows audited (before/after); T-420: step-up of the owner, 2FA of the target in a 2FA company, letters to both owners through the outbox; `accountRows` |
| `POST /orgs/{org}/leave` | `org.leave` (reach `self`) | any member, limited too (Q-39 16); company row, then own row, owners locked before counting; the last owner gets 409 `conflict` |
| `GET /orgs/{org}/members` | `view` | at most 1000, oldest first; Q-57 open, so a limited member is refused |
| `PATCH /orgs/{org}/members/{user}` | `roles.manage` | core `validateMemberUpdate`; owner rows `FOR NO KEY UPDATE` when the target is an owner |
| `DELETE /orgs/{org}/members/{user}` | `members.manage` | company row first; invites and tokens of the removed person lose their sender (FK `SET NULL`) |
| `GET /orgs/{org}/invites` | `members.manage` | not accepted (pending and expired), newest first, at most 1000 |
| `POST /orgs/{org}/invites` | `members.manage` | core `validateInvite`; earlier invites of the address that are not accepted are deleted (replaced); optional `teams` (T-249) |
| `POST /orgs/{org}/invites/{id}/resend` | `members.manage` | same id, new token and 7 days; the resender becomes the sender (checked against their rights now); role, scope and teams kept |
| `DELETE /orgs/{org}/invites/{id}` | `members.manage` | the row is deleted; accepted or unknown: 404 |
| `POST /invites/{token}/accept` | public | `accept.controller.ts` + `accept.ts`: new account (cookie or app tokens) or the signed-in account of the invited address; the member gets the teams of the invite |
| `GET /invites/{token}` | public | preview for web A5 (`preview.ts`, T-250): company name, address, role, environment NAMES of the scope, sender's name, teams, expiry; `no-store` |

The address a company was created from (T-461; Q-98, operator panel T-197):

- `POST /orgs` writes it with `recordSignup` (`@dozor/database/models/operator`) in its own transaction, right after the company row;
  dozor_app may only insert it, never read it back. Only the operator aggregates of dozor_stats read it; the worker janitor deletes it
  after 90 days (`apps/worker/src/jobs/janitor`, task `org_signups`).
- The client is the one the address limit of the foundation sees (`requestAddress` of `app/rate-limit.ts`: Express `request.ip`, which
  follows TRUSTED_PROXIES, else the socket). The FULL address is stored; IPv6 is grouped by its /64 only when it is read. An IPv6 zone id is
  dropped (inet refuses it), and an IPv4-mapped IPv6 address of any spelling is stored as IPv4 (the CHECK refuses the mapped form).
- A request without a usable address still creates the company: no row, and the warning `orgs.signup_address_unknown` with the company id
  only (never the address). An idempotent replay of the same key writes nothing again.

Invites:

- Every change of invites takes the company row `NO KEY UPDATE` first, and so do leaving, removal and the archive of an environment;
  acceptance then locks the invite `FOR UPDATE` and the sender's membership `FOR SHARE` (see `accept.ts` for the deadlock note).
- The token is only in the letter; the database keeps its SHA-256. Unknown, expired, used, replaced and revoked tokens answer
  `token_invalid` alike; refused tries count per client address (5 in 15 minutes lock it for 15 minutes, 429, per process; key below).
- The audit snapshot of an invite has no address (PII; Q-62 4): id, role, scope, sender, expiry.
- Mail (T-251): `invite-delivery.ts` writes ONE outbox row of kind `invite_email` in the transaction of create and of resend, so the
  letter commits or rolls back with the invite; the worker sends it (`apps/worker/src/notifier/invite`) through the one mailer of its
  instance, with the retries and backoff of the outbox. The API has no SMTP connection for invites. The row is
  `{v: 1, inviteId, locale, token}` and nothing else (CHECK of migration 0004-03): the token is sealed with ENCRYPTION_KEY (envelope
  purpose `invite-token`, bound to the company and the invite), so the database still holds no usable token. The worker reads the
  address, the company name and the expiry when it sends and checks the token against the hash of the invite: a revoked, replaced,
  resent (older row) or accepted invite gets no letter. Logs carry ids and codes only. Deploy order: migration 0004-03, the worker, then
  the API (an older worker fails such rows as unreadable).
- Retry window (decided, owner 2026-12-10: keep 5 attempts): the row keeps the outbox defaults (`max_attempts` 5, backoff 30 s
  doubling), so the attempts are at about 0, 30, 90, 210 and 450 s. A mail server down for longer than about 7.5 min ends the row
  `failed` (`attempts_exhausted`), well before the 60-min expiry, and the admin resends.
- Letter limits (`invite-limits.ts`, INTERIM until Q-104; numbers in `DEFAULT_INVITE_MAIL_LIMITS`): create and resend send at most
  one letter per address per minute PER COMPANY (keyed by a hash of company id and normalised address, so company A neither blocks
  nor reveals its invite to company B), letters to one address from at most 10 DISTINCT companies per 24 hours (each company counts once, so one company cannot
  block the others; its 429 says only that the address got many letters and Retry-After is the whole 24 hours, no timing), and at most 100 letters per company within 24 hours (counted
  from the audit log, so across processes). The two address limits live in the memory of ONE process, like the other limits: N
  processes allow N times as much. They are reserved in one synchronous step at the check (two parallel creates for one address are
  limited) and given back when the handler fails and the request rolls back (409, failed insert or delivery), so a failed request
  burns nothing. Anything that fails after the handler returned (the COMMIT, an answer failing the contract check, the audit check) rolls back without a refund: the cooldown of one minute stays. 429 with
  Retry-After. Q-104 (the owner confirms the numbers): cooldown 60 s per company and address, 10 distinct companies per address per day, 100 letters per company.
- Acceptance: the locked invite must still carry the hash of the presented token (a resend keeps the id, changes the hash).
  Refused tries are keyed by `addressKey(request.ip)` (of `app/`; the limiter of letters has `inviteAddressKey`): TRUSTED_PROXIES followed, IPv6 by its /64.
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
  `full`, INTERIM: an open product point of T-250). Not shown: member and service counts (data minimisation).
- Accepted limits of the refused-try counter (T-158): a script without browser headers behind the same NAT or the same IPv6 /64 as
  a person can use up that key's preview/accept budget (5 refused tries) for 15 minutes. Browsers without `Sec-Fetch-Site` (Safari
  before 16.4) are judged by `Origin`, which a GET such as an image load does not carry, so a cross-site image load still reaches
  the counter there and its refused tries are counted.
- For T-024 / Q-10: the cross-site check (`originOf` of auth/http.ts) lets only `Sec-Fetch-Site: same-origin` (or an `Origin` equal to
  the `Host`) through, so a web app and the API on DIFFERENT origins (also sibling subdomains: `same-site` is refused) would get 403
  on every preview and accept. Serve the web app and the API from one origin, or change the check first.
- Teams on an invite (T-249, Q-62 9, migration 0004-11): FREE LABELS like `memberships.teams`, no table of teams and no ids, so no
  team can be deleted between the invite and its acceptance. `InviteRequest.teams` uses `TeamsInput` of the contract, the one schema
  of the member PATCH (at most 20, each 1..80 characters, not blank); repeats are collapsed by `uniqueTeams` (data.ts, shared with
  the member PATCH: the first occurrence kept, exact labels). Left out or `[]`: none. Fixed with the invite: no UPDATE grant, a resend
  inserts the row again with the same teams. The acceptance puts them into the one membership INSERT of its transaction (no new
  lock, the order above is unchanged); invites.teams has the CHECK of memberships.teams word for word, so a stored invite always
  fits. Answered in `Invite`, the preview and the company export; the audit snapshots of an invite and of the new member name them.
  Deploy order: migration 0004-11, then the API and the worker (both load the Invite model), then the web (it sends `teams` only
  when the form names some, and reads a missing `Invite.teams` as none).

Company-required second factor (T-382, BUSINESS_LOGIC 1, `org_settings.mfa_required`):

- `GET /orgs/{org}` and every `Org` answer carry `mfa_required`; a company without a settings row (seeds, tests) reads the default of the
  column, false. Only the owner sends `mfa_required` (`org.mfa_policy`): anyone else is 403 `forbidden` on `body.mfa_required`, also
  with the stored value and beside other fields, before anything is written. A missing settings row is inserted by the first switch;
  the company row (NO KEY UPDATE) serialises the switches, so two owners at once never race on that insert.
- Switching it ON is ruled by `mfaSwitch` of the module options (`mfa-policy.ts`, no default; shipped `own_second_factor`, INTERIM,
  open product point): the owner needs their own TOTP first, else 409 `invalid_state` on `body.mfa_required`. Off is never refused.
- The audit entry of the company has `mfaRequired` in before and after (the diff keeps the changed keys only).
- Enforcement on the use of a session (a member without TOTP refused the company with 403 `mfa_required`, and its sockets) is
  `auth/company-mfa.ts`; see the README of auth for what is wired and what is not. Switching it on asks the ws module for a
  company-wide recheck after the COMMIT (`accessChanged(ctx, orgId, null)`); the switch-on rule takes the owner's own second factor from
  their session (`principal.secondFactor`, read by the authenticator; no second connection, no app.user_id in the tenant scope).

Ownership transfer (T-383, BUSINESS_LOGIC 1; API.md names no route, the path is ours):

- `POST /orgs/{org}/transfer-ownership {user_id}` answers `{previous_owner, owner}` (both `Member`). Core `validateOwnershipTransfer`
  (not oneself, not limited) and the rule of this route: the target is an `admin` (`TRANSFER_TARGET_ROLE`; the acceptance of T-383).
  Refusals: 409 `invalid_state` / 404 `not_found` on `body.user_id`; anyone but the owner 403.
- Exactly one owner: owners are made only by `POST /orgs` and here, and here one is unmade in the same transaction. The two membership
  rows are locked FOR NO KEY UPDATE in the order of their user ids before the decision reads them, so a concurrent role change, removal
  or leaving of the target is either seen or waits. Two transfers by one owner at once: both hold the owner's row FOR SHARE from the
  pipeline, Postgres ends one with a deadlock (409 `conflict`) or the later one finds an admin (403). No company row lock (no invites
  are touched). `transfer.integration.ts` races transfers against each other, a demotion, a removal and a leaving.
- A repeat with the same Idempotency-Key after a success is 403: the pipeline checks the rights (now an admin) before a stored answer.
- Hardening (T-420, owner answer Q-135; `step-up.ts`, `ownership-mail.ts`). Order in the handler: the refusals about the target
  (above), then the 2FA rule of the company, then the step-up, then the writes, the audit and the letters. Refusals about the target
  therefore cost the owner no try of a factor.
  - Step-up: the body carries exactly ONE factor (contract refine): with the second factor on `code` or `backup_code` (a
    `current_password` is 409 `invalid_state` on `body.code`), with it off `current_password` (a code is 409 `invalid_state` on its own
    field). The route has `accountRows` (app.user_id of the owner beside app.org_id), so the owner's credentials and backup codes are
    read and the code USED (compare-and-set) in the transaction of the transfer: a transfer that fails later rolls the use back. Tries
    are counted by `AttemptStore` of auth (its own short transaction, committed whatever the answer), the same counters as sign-in and
    /me: 5 failures within 15 minutes lock the factor 15 minutes (423 `account_locked`, Retry-After), for sign-in too. Wrong password:
    403 `invalid_credentials` on `body.current_password` (not the 401 of /me/password: the session is valid); wrong code: 400
    `invalid_code` on `body.code` / `body.backup_code` with the tries left. An account without a password (OAuth only) and without
    2FA cannot confirm (403): it switches 2FA on first (open point in the T-420 report).
  - Company-required 2FA: the target must have TOTP on, else 409 `mfa_required` on `body.user_id` (409, not the 403 of the pipeline,
    which tells the CALLER to set up their own). The target's `user_credentials` row is visible only in its own account scope (RLS
    `self`), so it is read by `hasSecondFactor` in a short `database.user(target)` transaction while the tenant one is held (a second
    connection, as the AttemptStore reservation also takes). Not locked: the target switching it off right after gives an owner the
    company refuses until they switch it on again (enforcement of T-382).
  - Letters: `OWNERSHIP_MAIL` (module option `ownershipMail`, default `OutboxOwnershipMail`) writes two outbox rows of kind
    `ownership_email` in the transaction of the transfer, payload `{v: 1, recipient: previous_owner|new_owner, previousOwnerId,
    newOwnerId, locale}` (locale of the recipient's account; no address, no name). A failed insert fails the transfer (rolls back).
    The kind comes with T-427 (migration 0004-20: outbox_kind_check, a payload CHECK, OUTBOX_KINDS; the sender in
    apps/worker/src/notifier). Deploy order: migration 0004-20 → the worker → the API. Without the migration the shipped default makes
    every transfer fail (500) on the CHECK, so T-420 merges only after T-427.
  - Idempotency: the factor (`current_password`, `code`, `backup_code`) is not part of the stored request hash (UNHASHED_BODY_FIELDS
    of app/idempotency.ts; which factor was sent still counts).

Tests: `pnpm --filter @dozor/api exec vitest run src/modules/orgs` (unit) and, with two slots,
`DOZOR_IT_DATABASES=dozor_tNNN,dozor_tNNNb pnpm exec vitest run --config test/vitest.integration.config.ts src/modules/orgs` in `apps/api`.

## Company storage (T-463)

The hosted deployment assigns the only region on creation. The wire code defaults to `ru` and is not a storage-location claim.
When running from source, a self-hosted API can set `DOZOR_REGIONS=eu` or `DOZOR_REGIONS=ru,eu`. Build the web panel with
`VITE_DOZOR_REGIONS` set to the same list. With one entry the API assigns that entry even for older clients that still send
a picker value. With several entries a valid explicit choice is required. Existing records keep their immutable region.
This setting is independent of the locations used for monitoring checks.

The stock Docker deployment uses the single default region. Its Compose file does not forward `DOZOR_REGIONS` to the API,
and the prebuilt panel cannot read runtime overrides. For a different configuration, build the panel from source
with the matching list and pass that list to the API process. Changing only the deployment environment file has no effect.
