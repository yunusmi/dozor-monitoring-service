# secrets module (T-033, T-159, T-169)

| Endpoint | Action (core) | Notes |
|---|---|---|
| `GET /secrets` | `secrets.manage` | names, types, `used_by`, `value_env_ids`, `ca_expires_at`; never a value |
| `POST /secrets` | `secrets.manage` | values checked (`values.ts`) and encrypted per environment (`store.ts`); company row `NO KEY UPDATE` for the cap and the name |
| `PATCH /secrets/{id}` | `secrets.manage` | rename, retype, rotate; secret row `NO KEY UPDATE`; values that stay are re-read for a new type or name |
| `DELETE /secrets/{id}` | `secrets.manage` | secret and value rows `FOR UPDATE`; `409 conflict` while a webhook or telegram channel names it |

## Channels that name a secret (T-177 webhooks, T-370 telegram bots)

`channelUses` (`usage.ts`) reads the channels of the company that name the secret, in one statement (`channelsNamingSecret` of the
alerting module): webhook channels whose `hmac_secret` and telegram channels whose `bot_token` is `{secret: name}`, enabled or not,
each only on its own type (the places the contract and the worker read). It answers the first `MAX_NAMED_CHANNELS` (5) by name, and
the count of each kind; a count that is not a whole number fails closed. Telegram bot tokens count since T-370 (owner answer to the
T-177 question, 2026-12-20). With any channel:

- every value written under the name (create, rotation, a rename onto the name) must fit every kind that names it, `400
  validation_failed` on `body.values.N.value` (or `body.name` / `body.type` for values that stay): `webhookSecretProblem` (16..256
  bytes) for a webhook, the BotFather form (`BOT_TOKEN` of alerting telegram.ts, the rule the channels API applies on save) for a
  telegram bot;
- a rename or a type change of the secret is `409 conflict` (field `body.name` / `body.type`), as for checks: the channel names it and
  accepts only a `password` or `token` secret;
- a deletion is `409 conflict` without a field (unlike a check, which may lose its secret): the worker never sends a webhook unsigned,
  and a telegram channel whose bot secret is gone cannot send (`telegram.bot_secret_missing`), so the channel would go silent. Remove
  the channel or point it at another secret first.

The message of the 409 names the channels: `notification channels use this secret: "Ops bot" (telegram), "Hooks" (webhook) and 2 more;
change them first` (stored channel names, each cut at 100 characters; never a URL, a chat id or a value). Code and field are the
same as before T-370; only the text names the channels now. The API answer keeps `used_by` = the checks (the contract has no field for
channels; the screen counts checks).

The secret row is locked before the count (`NO KEY UPDATE` for PATCH, `FOR UPDATE` for DELETE) and the channels API locks it
`FOR SHARE` while it saves a reference (`assertSecretsUsable`, both `hmac_secret` and `bot_token`), so a channel saved at the same time
is either counted or finds no secret (integration tests for a webhook delete, a telegram delete and a telegram rename).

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
  the value rows. A row that is locked by a writer is read again without a lock and answered, not written; the next list writes it.
  No other lock is taken, so no deadlock with PATCH, DELETE or the cascade of an environment deletion.
- Retyped in between (T-182): the unlocked re-read is one statement joined to `secrets` with `type = 'ca_cert'`, so a secret a PATCH
  turned into another type since the first read gives no date and is not decrypted (no false `not_a_ca_bundle` line). A row whose
  `not_after` another request wrote since the first read is answered as stored, not read again.
- Batch (T-182): the dates are written with one `UPDATE secret_values ... FROM (VALUES ...)` per 1000 rows (`writeExpiries`), not one
  statement per row; it sets only `not_after` and only where it is still NULL.
- Visibility: only the rows of the environments the reader is shown (`shownValueEnvIds`) are decrypted and filled; a limited reader leaves
  the other rows NULL for a reader who sees them.
- `updated_at`: the touch trigger fires only for `UPDATE OF value_enc` since `0003-03`, so the write-back does not look like a
  rotation in `updated_at` of the answer. It is not audited (no change of the secret).
- A value that does not decrypt or read gives no date and a `secrets.value_unreadable` log line (place and reason, never the value), on
  every list until it is rotated.

### Deploy note (0003-03)

- No mixed versions: once `0003-03` is applied, every API instance must run the code that writes `not_after`. An older instance
  rotates or retypes a value without touching the column, so the stale date of the previous bundle stays and the list shows a wrong
  expiry (the lazy fill only covers NULL). Replace all instances in one rollout; do not run old and new side by side.
- Rollback: roll the API code back first, then run `down` of `0003-03`. The new code selects and writes `not_after`; after `down`
  dropped the column every list and write of a secret would fail. The old code ignores the column, so it runs on both schemas.
- Code rolled back without `down`: if old code ran on `0003-03` and rotated or retyped values, their `not_after` may be stale. Before
  deploying the new code again, set `not_after` to NULL (or run `down` and `up`) so the lazy fill reads the dates again.

Tests: `pnpm --filter @dozor/api exec vitest run src/modules/secrets` (unit) and the module part of
`pnpm --filter @dozor/api exec vitest run --config test/vitest.integration.config.ts` (two slots in `DOZOR_IT_DATABASES`).
