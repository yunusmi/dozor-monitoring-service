# Push module (T-054, T-239)

The `action_token` authenticator: the one-time token of a push acts on its incident as its member, once, without opening the app.

```
POST /incidents/{id}/ack | /escalate | /snooze   Authorization: Bearer dz_ack_...   (routes of the incidents module)
```

- The worker made the token (`apps/worker/src/notifier/push/sender.ts`); `ack_tokens` holds only its SHA-256, the incident, the member,
  the actions and `expires_at` (30 min, INTERIM).
- The authenticator finds the row by hash in a lookup scope and writes nothing. Unknown, used or expired: refused at once. The
  principal carries the member, the company, the incident of the token and the id of its row. The authenticator does not read the
  path.
- Bound to the incident (T-239): the incident routes compare the path `id` with the principal's incident (`assertOwnIncident` in
  `modules/incidents/access.ts`). Another incident answers 404, as if it did not exist, before anything is read or locked; the token is
  NOT used and stays good for its own incident. A route whose handler does not take the way refuses the token (`token_invalid`).
- Bound to the action: the action of the route (ack `ACK`, escalate `ESCALATE`, snooze `SNOOZE`) must be in the token's `actions`;
  another action is `token_invalid` and the token stays good for its own actions.
- Used once, inside the transaction of the request (`useActionToken`, called by the incidents module after the incident lock and the
  access check): ONE conditional UPDATE (`used_at IS NULL AND expires_at > now()`, the row, company, incident, member and action).
  Of two requests with the same token the second waits for the incident row and then finds the token used (`token_invalid`).
- A refused action does NOT use the token (decision of T-239): a viewer or a member below the role (403), a member who left (404), a
  resolved incident (409), a rate limit (429) or any fault rolls the use back with the action, so the person may press again or the
  app falls back to the signed-in session. A success or a repeat that changes nothing (already acknowledged) commits and uses it.
  A member who left also loses their tokens with the membership (foreign key, ON DELETE CASCADE).
- Answers: `token_invalid` 401 for malformed, unknown, used, or not made for the action of the route; `token_expired` 401 for
  expired; `not_found` 404 for another incident.
- Every contract route that accepts the way must bind and use the token; `authenticator.test.ts` pins the list (ack, escalate, snooze).

## Interim

- **Audit source** (T-152, Q-62 answer 5). The principal carries `source: 'push'` (`TOKEN_SOURCE`): only the push sender makes
  `dz_ack_` tokens and ack_tokens has no channel column. The pipeline (`actorOf`) audits the action with the member as the actor and
  that source; a principal without a known source is a 500, never `api`. A Telegram token of its own needs a channel column first.
