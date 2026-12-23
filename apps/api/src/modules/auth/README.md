# auth and me (T-030)

Sign-in of people: sign-up with an email code, login (password, then TOTP or a backup code), password reset, the web cookie session,
access and refresh tokens of the apps (`X-Dozor-Client: ios|android[/version]`), pairing codes, GitHub and Google OAuth; `/me` for
the profile, sessions, password change and the second factor. `core.ts` holds the shared services (no routes); `module.ts` (auth)
and `../me/module.ts` (me) add the controllers.

## Guessing and locks

- Every guess is **reserved before it is checked** (`attempts.ts`): one atomic `UPDATE ... RETURNING` on `user_credentials` counts it and
  refuses it while the account is locked, in a transaction of its own that commits at once (an error answer rolls the request back).
  20 parallel guesses get at most 5 evaluated. Password and second factor: 5 within 15 minutes lock for 15 minutes; a success resets.
- Email codes count per person across codes (`reserveEmailCode`): 5 tries within 15 minutes, a new code gives no new tries.
- Addresses without an account are counted per process (`throttle.ts`, keyed by a hash of the address), so a lock says nothing about
  an account. With several API processes an unknown address gets 5 tries per process: accepted (nothing to guess there).
- While locked nothing is checked and `account_locked` is answered whatever the password: no password oracle through the lock.
  `email_not_verified` comes only after a correct password.

## Password hasher

argon2id from `@dozor/crypto/password`, one hasher per process: at most 2 hashes at a time and 8 waiting (`settings.ts`). A 9th
waiting request gets `503 unavailable` at once instead of queueing behind abandoned work (T-009 review m2). Login of an unknown
address does the same argon2 work as a wrong password. Under a flood of logins the queue fills and honest logins get 503 too; the
address rate limit of the foundation and the lock above keep that short. Raise `hasher` only together with the CPU of the API.

## New passwords

`passwords.ts` (`assertNewPassword`, used by sign-up, reset, `/me` password change and invite acceptance): not the address or its
local part, not on the short list of common passwords, not monotonous (`password_weak`), then not on the offline list of leaked
passwords (`password_leaked`, Q-12; no external service). The list, its source and how to rebuild it: `leaked/README.md`.

## Outstanding proofs

A password reset or change, and an OAuth identity that takes over an unconfirmed account, end every reset link, email code and MFA
ticket of the person (`voidPendingProofs`). The OAuth takeover also clears the password of the unconfirmed sign-up and ends its
sessions (pre-hijack). Reset links carry the token in the fragment (`/reset-password#token=...`, web T-164).

## Pre-registration (sign-up by someone who is not the mailbox owner)

- A sign-up for an address that has an account, confirmed or not, changes nothing: no code, no password. The mailbox gets
  `signup_existing` with the reset link; the answer is the same 201 as for a new address. A reset proves the mailbox, sets the
  password and confirms the address.
- A code proves the mailbox, not who chose the stored password (whoever typed the address first). verify-email therefore keeps the
  stored password only when the request carries it (`password`, optional in `VerifyEmailRequest`; the web sends the one of its sign-up
  form, T-164). Without it, or with another one, the address is confirmed and the mailbox owner gets a session, but the stored password
  is cleared, every link, code, ticket and session ends, and a reset link is mailed (set your password). The answer is the usual
  session plus `password_kept` (T-205): true only when the password was sent and matched, so the client shows "set a new password"
  from the answer instead of guessing, also when it sent a password that did not match (someone else signed up first). Only the
  success answer of a proven code carries it; a wrong, expired or used code answers exactly as before.
- Until the web sends the password, every confirmation takes the second way: the person is signed in and sets a password with the link.
- Every wrong verify-email try counts per process for every address (`<email key>:verify-email`), on top of the per-person count in
  the database: unknown, unconfirmed and confirmed addresses answer alike (5 x invalid_code, then account_locked).

## Refresh tokens

Rotated on every use. A used token presented again, and the loser of two parallel refreshes with one token, end the whole session
(the app signs in again at worst; a copied token racing the app looks the same).

## Mail

Sign-in mail (`mail.ts`) leaves after the answer through the one SMTP mailer of the process: SMTP_MAILER of `modules/mail` (T-251),
which the core imports (`mail` of the core options; the shipped module passes `processMail`, the same class the public module imports).
One transport, one limit of concurrent sends, closed once at shutdown. Without SMTP_URL the kind of each mail is logged
(`auth.mail_not_configured`). Invite letters are the worker's (outbox kind `invite_email`, `orgs/README.md`).

## Mail abuse (T-434)

Sign-up, verify-email resend and password forgot make Dozor mail an address anybody types. Beside the pause of one minute per address
(`throttle.ts`) and the address limit of the foundation (1200/min, `app/rate-limit.ts`), three limits (`mail-gate.ts`):

- **Per client.** The three routes share one window per client address and hour (`AUTH_MAIL_PER_CLIENT_PER_HOUR`, default 10). The
  client is the one the address limit of the foundation sees (`requestAddressKey`: Express `request.ip`, which follows TRUSTED_PROXIES,
  else the socket; IPv6 by its /64). An IPv6 client also counts in the window of its /48 (`AUTH_MAIL_PER_IPV6_BLOCK_PER_HOUR`, default
  100, about ten /64s), so rotating through the /64s of one site gives no fresh windows; the /48 counts only requests its /64 allowed (a
  subscriber that spends its own window does not spend the block of its neighbours). IPv4 has no coarser window. Every request counts,
  also one the pause refuses; sign-up counts after the checks of the form (address the mailer accepts, password rules) and before the
  argon2 work, so one client cannot fill the hasher queue either. Over a window: 429 `rate_limited` with Retry-After, the same for every
  address, before anything about the address is read.
  A /48 whose window is spent is refused before its /64 is looked at (`RateLimiter.peek`, nothing counted or stored), so one /48 adds at
  most `AUTH_MAIL_PER_IPV6_BLOCK_PER_HOUR` (100) keys to the client table, never one per /64 (a /48 has 65 536 of them).
  Both tables hold at most 100 000 keys and, when full, never evict a window that has not ended (`{ overflowLimit }` of `WhenFull` in
  `app/rate-limit.ts`; the foundation's own tables still evict the oldest). Evicting would let a client that makes 100 000 new keys reset
  its own windows. Instead, while a table is full, every NEW key counts in one shared overflow window of `AUTH_MAIL_OVERFLOW_PER_HOUR`
  (default 1000, a hundred times the window of one client): a full table slows newcomers down, it does not shut them out. Clients known
  before the flood keep their own windows; the tables make room as windows end (at most an hour).
  Filling the client table within the hour takes about 1 000 IPv6 /48s (100 keys each) or 100 000 IPv4 addresses.
  **Known trade-off (Q-72):** IPv4 has no coarser window, so a residential proxy network (many real IPv4 addresses, each a client of its
  own) can fill the table and then share the overflow window with the real newcomers: for up to an hour new clients get at most 1000
  sign-up, resend or forgot requests together. Known clients are not affected, nothing is evicted, and each proxy address is still held
  to 10. A /24 window for IPv4 would also hit carrier NAT and offices; that and the numbers are for Q-72.
- **Unconfirmed addresses: one budget per process.** Every mail to an address that is not a confirmed account (codes of sign-up and
  resend; the "already have an account" notice and the reset link of an account that is not confirmed) is counted when it is decided,
  before its code or link is made: `AUTH_MAIL_UNCONFIRMED_PER_HOUR` (default 200).
  **Trade-off:** this budget protects the sender domain and can be exhausted on purpose. About 20 client keys at 10 sign-ups each use up
  200 in an hour; for the rest of that hour every sign-up still answers 201 but gets no code (and resend sends none), and the only signal
  is the warning `auth.mail_dropped` (`audience: unconfirmed`, `reason: budget`, at most one line a minute with the count). Operators
  should alert on that line. The numbers are revisited with Q-72.
- **Confirmed accounts: a cap per account and kind** (T-434 review B1, round 2). The reset link and the "already have an account" notice
  to a confirmed account count per account id, each kind in a cap of its own: `AUTH_MAIL_PER_ACCOUNT_PER_HOUR` (default 5 reset links
  and 5 notices). Sign-ups with the address of a victim (one a minute) therefore never use up its reset links. A shared budget for accounts could be drained by a few
  addresses of the attacker, withholding every real reset for the hour; per account, an attacker only exhausts the accounts they
  target (and can already annoy those with one mail a minute through the pause). That table evicts its oldest window when full (100 000
  accounts): the worst an eviction does is give an account a fresh cap, and `overflow` there would let a filled table withhold the resets
  of every account not in it.
- Over a limit no code or link is made and nothing is sent; the answer does not change (Q-73); `auth.mail_dropped` is logged with
  audience, reason (`budget`, `account_cap`, `busy`) and kind, at most once a minute per audience and reason with the count, never an
  address, account or client. Mail after a proven step is outside these limits but not outside the send slots below: the reset link
  after verify-email, and `password_changed` after a reset and after the `/me` password change (me module, T-447). The `/me` letter has
  no cap per account on purpose: only someone with a session and the current password triggers it, and a cap would let whoever holds
  both withhold the notice of their next change.
- **Password changes of `/me` are limited instead** (T-448; `PasswordChangeWindows` of `me/me.controller.ts`). A successful change
  resets the counter of failed tries, so before this one signed-in account alternating two passwords could make 5-10 letters a second
  and fill the account lane below (4 sends and 32 waiting), and the reset links and notices of OTHER accounts were dropped as `busy`;
  with a victim's password an attacker could flood first and then change it so that its notice was lost. Successful changes are counted
  per account id (`AUTH_PASSWORD_CHANGES_PER_ACCOUNT_PER_HOUR`, default 5) and per client address, the one of the address limit of the
  foundation (`requestAddressKey`, IPv6 by its /64; `AUTH_PASSWORD_CHANGES_PER_CLIENT_PER_HOUR`, default 20); development and test have
  1000 and 10 000 (`PASSWORD_CHANGE_LIMITS_DEVELOPMENT`). PLACEHOLDER numbers with Q-72. A spent window answers 429 `rate_limited` with
  Retry-After before anything else: the try is not counted, the password is not checked and argon2 does no work (so with a spent window
  a wrong password also gets 429; only the holder of the session can spend or reach it). Only successful changes count, at the end of
  the change in one synchronous look-and-count: changes running at once cannot together go past a window, and one refused there is
  rolled back with its transaction and sends nothing. Every change that happens still sends its letter. The client table keeps live
  windows when full (new clients share an overflow window of 50 times the window of one client); the account table evicts its oldest.
- **The account lane can still drop letters under load.** Its queue (32) is per process and shared by every letter to a confirmed
  account; enough reset links, "already have an account" notices and `password_changed` letters at once (or many attackers, each within its limits) still drop
  the newest ones as `busy`, which is logged (`auth.mail_dropped`, `audience: account`, `reason: busy`) and should be alerted on.
- **Send slots per audience.** The process mailer has `PROCESS_MAILER_SLOTS` (8) concurrent sends, its `maxConcurrentSends`, defined
  only in `modules/mail/mailer.ts` (settings.ts re-exports it). Every sender of the API holds a share of them (T-434, T-439, T-446):
  - sign-in mail of unconfirmed addresses: `AUTH_MAIL_UNCONFIRMED_SLOTS` (default 2);
  - sign-in mail of accounts: `AUTH_MAIL_ACCOUNT_SLOTS` (default 4), every letter to a confirmed account, the `/me` one included;
  - status page subscription mail (modules/public): `STATUS_MAIL_SLOTS` (default 1);
  - test letters of alerting e-mail channels (modules/alerting): `CHANNEL_TEST_MAIL_SLOTS` (default 1).

  With the defaults 2 + 4 + 1 + 1 = 8. The auth settings refuse the two sign-in shares when they exceed 8 together; the public and
  alerting modules refuse to start when the four exceed 8 (`checkMailerShares` of mail/mailer.ts, naming the variables, never a value),
  so raising one share needs lowering another. Sign-in mail goes only through `AuthMailGate.send` (`MAIL_GATE`), never straight through
  `AUTH_MAIL`: each audience sends in its own slots and waits in a queue of its own (32), a mail beyond it is dropped and logged
  (`reason: busy`). What this guarantees: no sender holds more than its share, so none can make the mailer refuse a code or a reset link
  as `busy`, and the mail of unconfirmed addresses never takes a slot the mail of accounts could use. How the other two wait or drop:
  `public/README.md` (subscription mail) and `alerting/channel-test.ts` (`CHANNEL_TEST_MAIL`).

Defaults: `MAIL_LIMITS` (settings.ts). A process with NODE_ENV `development` or `test` (the rule of `secureCookies`) has the larger
`MAIL_LIMITS_DEVELOPMENT`, because local stands and the e2e suite sign up many accounts from one address; explicit variables win in every
mode. Values: whole numbers, malformed ones stop the start naming the variable. The numbers are parameters until the owner confirms them
(Q-72, like the other limits).

All of them are in the memory of ONE process: with N API processes a client gets N windows and the budget and caps are N times as
large. The API has no Redis connection, so there is no cluster-wide budget yet (follow-up).

**Same time for every address.** Resend and forgot answer from the in-memory checks only (windows, pause) and do the lookup, the write
(code or reset link, with its account audit entry in the same transaction) and the mail after the answer was sent (`deferred.ts`, on
the `finish` of a 2xx answer). The answer no longer waits for a lookup or a transaction that only a known address has. This is the one
exception to the foundation rules "a handler never injects DATABASE" and "never write to the database in a callback"
(`app/README.md`): the routes are `audited: false` (`action: null`), and the deferred job opens one account scope of its own in which the
code or link and its audit entry commit together. The deferred work is bounded: 2 jobs at once (one pool connection each), 64 waiting,
more are dropped and logged (`auth.deferred_dropped`, grouped per minute like dropped mail). At shutdown it drains after Nest closed the
HTTP server (`onApplicationShutdown`; the database closes after `app.close`), for at most 10 s, then drops what is left and logs the
count. The mailer of the process closes after that drain: Nest runs the shutdown hooks of the shallower module first, and the mail
module is always imported by the auth core, so it is deeper (`mail-shutdown.test.ts` checks it, with the mail module also at the root as
in the process). A job that fails is logged at error level (`auth.deferred_failed`) with its label and the name and code of the error, never its
message. Sign-up keeps its work in the request: both of its paths hash the password and write an audit entry already.

## Company-required second factor (T-382)

`company-mfa.ts`: the check of one request of a member to a company that requires a second factor (`org_settings.mfa_required`,
switched by the owner in the orgs module). It reuses what sign-in has: TOTP of /me/mfa (`user_credentials.totp_enabled_at`) and the
error code `mfa_required`, answered 403 (the session is valid; the company is closed to it until A3). Account routes (/me/mfa/setup,
/me/mfa/enable) are never company routes, so the person can always switch TOTP on.

- Reads: org_settings in the tenant scope of the request (tenant policy), one primary-key read. The second factor is NOT read there:
  `SessionService.authenticate` reads `user_credentials.totp_enabled_at` in the account scope it already holds for the session
  (`hasSecondFactor`, `self` policy) and the authenticators put it on the principal (`secondFactor`; missing counts as none). Rule:
  never acquire a connection while holding one (a nested account scope beside the tenant one was hold-and-wait on the pool: ten
  parallel requests of one member starved every company). The tenant scope of a company request never gets app.user_id either: that
  would open every account table of the person (sessions, refresh tokens, credentials, backup codes) to every company handler.
- Parameters without a default (open product points): `owners` `required` | `exempt`; `grace` for sessions that exist when the
  requirement is switched on: only `none` can be built (no column keeps the time of the switch). Shipped `SHIPPED_COMPANY_MFA`
  (INTERIM): owners included, no grace.
- Wired in the request pipeline (`app/pipeline.ts`, `checkCompanySecondFactor`): right after the member is read in `#inScope` and
  in `#recheck`, for session principals only. Account and public routes are never checked; no company route is exempt. Action
  tokens and API tokens are not bound (Q-132). A session that exists when the requirement is switched on is refused from its next
  company request. Sign-in itself cannot tell that a company requires it: org_settings has no policy for the account scope of
  login, so the web client sends the person to setup on the first 403 `mfa_required`.
- Wired in the realtime gateway too (`ws/access.ts`, `DatabaseAccess.subscription`, same shipped policy): no subscription (4403) for a
  refused member; switching the requirement on asks for a company-wide recheck, which closes open ones. Switching one's own TOTP off
  (/me/mfa/disable, me module) asks for none: an open socket keeps the company until its periodic recheck (~2.5 min), which
  authenticates again and so reads the second factor again.
- Left to the owner, open question Q-132 (one-time actions from notifications and what binds them), not fixed in code:
  - I1: an action token is not bound. The Telegram «Беру» acknowledgement (telegram/ack.ts) and push actions still act in a company
    that requires a second factor, for a member without one.
  - M1: leaving the company is refused like every company route: a member without TOTP who wants to leave must set it up first or
    be removed by an admin.
  - M2: the owner's switch-on rule takes the owner's second factor as their session read it at the start of the request. An owner
    who switches TOTP off in another tab while the switch runs can turn the requirement on without one; they are then refused the
    company (account routes stay open) until they switch TOTP on again.

## Left (see the T-030 report)

The breach-corpus password check, and `scopes.userNow` of the foundation to replace the scopes `attempts.ts` opens itself. (Equal time
for known and unknown addresses in resend and forgot: done by T-434, see "Mail abuse".)
