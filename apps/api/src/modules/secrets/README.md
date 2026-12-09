# secrets module (T-033, T-159, T-169)

| Endpoint | Action (core) | Notes |
|---|---|---|
| `GET /secrets` | `secrets.manage` | names, types, `used_by`, `value_env_ids`, `ca_expires_at`; never a value |
| `POST /secrets` | `secrets.manage` | values checked (`values.ts`) and encrypted per environment (`store.ts`); company row `NO KEY UPDATE` for the cap and the name |
| `PATCH /secrets/{id}` | `secrets.manage` | rename, retype, rotate; secret row `NO KEY UPDATE`; values that stay are re-read for a new type or name |
| `DELETE /secrets/{id}` | `secrets.manage` | secret and value rows `FOR UPDATE`; `409 conflict` while a webhook channel signs with it |

## Webhook channels that sign with a secret (T-177, found during T-339)

`webhookUses` (`usage.ts`) counts the webhook channels of the company whose `hmac_secret` names the secret
(`webhookChannelsSigningWith` of the alerting module). With a count above 0:

- every value written under the name (create, rotation, a rename onto the name) must pass `webhookSecretProblem` (16..256 bytes),
  `400 validation_failed` on `body.values.N.value` (or `body.name` / `body.type` for values that stay);
- a rename or a type change of the secret is `409 conflict` (field `body.name` / `body.type`), as for checks: the channel names it and
  accepts only a `password` or `token` secret;
- a deletion is `409 conflict` (unlike a check, which may lose its secret): the worker never sends unsigned, so the channel would go
  silent. Remove the channel or point it at another secret first.

The secret row is locked before the count (`NO KEY UPDATE` for PATCH, `FOR UPDATE` for DELETE) and the channels API locks it
`FOR SHARE` while it saves a reference, so a channel saved at the same time is either counted or finds no secret. A `bot_token`
reference of a Telegram channel is not counted here (not asked; see the T-177 report).

## CA expiry: `secret_values.not_after` (T-169)

A `ca_cert` value is read as certificates once, when it is saved (`readCaBundle` in `ca.ts`, the rules of `caSecretState` of the
checkers in one pass). The earliest end of validity of the bundle is stored beside the envelope in `secret_values.not_after`
(migration `0003-03`); every other type stores NULL. A type change sets it for the values that stay (the reading of the new type).
`caExpiries` reads the column and decrypts nothing.

Rows saved before the column have NULL and the migration cannot read them (it has no key). The choice: **lazy write-back in the
request**. When a list (or the answer of a create or change) meets a CA value with NULL, it decrypts and reads it once, answers the
date and writes it back in the same transaction:

- RLS: the request runs in the tenant scope; `dozor_app` has `UPDATE (not_after)`, nothing else is written.
- Locks: the request never waits. `FOR SHARE SKIP LOCKED` on the secrets that are still `ca_cert` (a PATCH holds `NO KEY UPDATE` until
  it commits, a later one waits for this request, so the type cannot change under the write), then `FOR NO KEY UPDATE SKIP LOCKED` on
  the value rows. A row that is locked by a writer is read and answered, not written; the next list writes it. No other lock is taken,
  so no deadlock with PATCH, DELETE or the cascade of an environment deletion.
- `updated_at`: the touch trigger fires only for `UPDATE OF value_enc` since `0003-03`, so the write-back does not look like a
  rotation in `updated_at` of the answer. It is not audited (no change of the secret).
- A value that does not decrypt or read gives no date and a `secrets.value_unreadable` log line (place and reason, never the value), on
  every list until it is rotated.

Tests: `pnpm --filter @dozor/api exec vitest run src/modules/secrets` (unit) and the module part of
`pnpm --filter @dozor/api exec vitest run --config test/vitest.integration.config.ts` (two slots in `DOZOR_IT_DATABASES`).
