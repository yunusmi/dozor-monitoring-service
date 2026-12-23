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

Equal work for known and unknown addresses in resend and forgot (a known address writes a code or a link; an unknown one does not),
the breach-corpus password check, and `scopes.userNow` of the foundation to replace the scopes `attempts.ts` opens itself.
