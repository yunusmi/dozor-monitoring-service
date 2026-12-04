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

## Outstanding proofs

A password reset or change, and an OAuth identity that takes over an unconfirmed account, end every reset link, email code and MFA
ticket of the person (`voidPendingProofs`). The OAuth takeover also clears the password of the unconfirmed sign-up and ends its
sessions (pre-hijack). A repeated sign-up never replaces the password of a pending one; it sends a new code (within the 60 s pause:
nothing). Reset links carry the token in the fragment (`/reset-password#token=...`, web T-164).

## Refresh tokens

Rotated on every use. A used token presented again, and the loser of two parallel refreshes with one token, end the whole session
(the app signs in again at worst; a copied token racing the app looks the same).

## Left (see the T-030 report)

Equal work for known and unknown addresses in resend and forgot (a known address writes a code or a link; an unknown one does not),
the breach-corpus password check, and `scopes.userNow` of the foundation to replace the scopes `attempts.ts` opens itself.
