# Push module (T-054)

The `action_token` authenticator: the one-time token of a push acts on its incident as its member, once, without opening the app.

```
POST /incidents/{id}/ack | /escalate | /snooze   Authorization: Bearer dz_ack_...   (routes of the incidents module)
```

- The worker made the token (`apps/worker/src/notifier/push/sender.ts`); `ack_tokens` holds only its SHA-256, the incident, the member,
  the actions and `expires_at` (30 min, INTERIM).
- Found by hash in a lookup scope, then taken by ONE conditional UPDATE in the company scope (`used_at IS NULL AND expires_at > now`):
  of two requests with the same token exactly one passes.
- Bound to the incident: the path `id` must be the token's incident. Another incident is refused and the token is NOT used up.
- The token is used up even if the action is then refused (resolved incident, viewer role, member left): the app falls back to the
  signed-in session. A member who left loses their tokens with the membership (foreign key, ON DELETE CASCADE).
- Answers: `token_invalid` 401 for malformed, unknown, used, another incident, a route without `id`; `token_expired` 401 for expired.

## Interim

- **Audit source.** T-152 has not landed, so the pipeline audits an action token with `source: 'api'` and the member as the actor
  (`pipeline.ts` `actorOf`). T-152 changes it to `push` (and `telegram`).
- **Actions.** The authenticator does not see which route it guards. Any one of ACK, ESCALATE or SNOOZE on the token's incident uses
  the token. The `actions` column is written but not checked.
- **T-239** puts the incident id into the principal. Until then this authenticator compares the path `id` itself.
