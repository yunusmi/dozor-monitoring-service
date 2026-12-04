# orgs module (T-031)

| Endpoint | Action (core) | Notes |
|---|---|---|
| `POST /orgs` | none, `newOrg` | company, settings, environments (core `validateEnvironmentSet`, on-call on for production only), creator as owner; slug found by savepoint retries (`slug.ts`) |
| `GET /orgs/{org}` | `view` | company-wide: a member limited to some environments is refused (Q-57 open) |
| `PATCH /orgs/{org}` | `org.settings`, `ai_enabled` also `org.ai` | before/after audited |
| `POST /orgs/{org}/leave` | `view` | core `validateMemberLeave`; owner rows locked before counting; the last owner gets 409 `conflict` |
| `GET /orgs/{org}/members` | `view` | at most 1000, oldest first |
| `PATCH /orgs/{org}/members/{user}` | `roles.manage` | core `validateMemberUpdate`; owner count read in the writing transaction (owner rows `FOR UPDATE` when the target is an owner) |
| `DELETE /orgs/{org}/members/{user}` | `members.manage` | core `validateMemberRemoval`; invites and tokens of the removed person lose their sender (FK `SET NULL`) |
| `POST /orgs/{org}/invites` | `members.manage` | core `validateInvite`; pending invites to the same address expire; the token goes only to `INVITE_DELIVERY` |

Not bound here yet:

- `POST /invites/{token}/accept`: the company part is `acceptInvite` (`accept.ts`): locked invite, inviter's rights of now (Q-51),
  deleted environments dropped (Q-62), conditional `accepted_at`. The account, password and session belong to T-030.
- Invite mail: `UnconfiguredInviteDelivery` refuses with 503 until an outbox kind for invite mail exists.

Tests: `pnpm --filter @dozor/api exec vitest run src/modules/orgs` (unit) and
`pnpm --filter @dozor/api exec vitest run --config src/modules/orgs/vitest.integration.config.ts` (slot `dozor_t031`).
