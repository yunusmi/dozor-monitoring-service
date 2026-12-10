// The `action_token` way (T-054, T-239): the one-time token of a push (or, later, a Telegram button) that acts on one incident as one
// member, without opening the app. The apps call `POST /incidents/{id}/ack` (escalate, snooze) with `Authorization: Bearer dz_ack_...`.
// The worker made the token (apps/worker/src/notifier/push/sender.ts) and stored only its SHA-256 in ack_tokens, with the incident, the
// member and the expiry.
//
//   1. Not a `dz_ack_` bearer: not ours (null), the next way of the descriptor is asked.
//   2. Form and checksum without the database; then the row by its hash, before the company is known (lookup scope: app.lookup_hash
//      shows exactly the row with that hash). Unknown, already used or expired: refused here, nothing is written.
//   3. The principal carries the member, the company, the INCIDENT of the token and the id of its row (T-239). The authenticator does
//      not read the path: the incident routes compare `params.id` with `principal.incidentId` and answer 404 for another incident
//      (modules/incidents/access.ts assertOwnIncident), before anything is read or locked, so the token stays good for its own.
//   4. Used once, IN THE TRANSACTION OF THE REQUEST (useActionToken, called by the incident route after its locks and its access
//      check): ONE conditional UPDATE `used_at IS NULL AND expires_at > now()`. Of two requests with the same token exactly one gets
//      the row (the other waits for the row and then finds it used); a request that is refused afterwards (403 role, 409 resolved
//      incident, 429, any error) rolls the UPDATE back, so the token is NOT burnt by a refusal and the person may press again or
//      fall back to the signed-in session. Decision of T-239: a refused action changes nothing, the token included; a success or a
//      no-change repeat (already acknowledged) commits and uses it.
//      The action of the route (ACK, ESCALATE, SNOOZE) must be one of the token's `actions`; a token without it is token_invalid
//      for that route and stays good for its own actions (the UPDATE matches nothing, nothing is written).
//      The expiry is judged on the clock of the DATABASE only (the worker wrote expires_at from it too): the lookup reads now() with
//      the row, the UPDATE compares with now(), so a skew between the API and the database never moves the window.
//   5. The pipeline then checks the membership and the role of the member as for any person (a member who left, or a viewer, is
//      refused there, before the route runs: the token stays unused).
//
// ONE answer for a token that is malformed, unknown or used (token_invalid, 401); an expired one is token_expired (401). Nothing of the
// token is logged; the audit entry of the action names the member (source: see README.md).
//
// Every route that accepts the way MUST call assertOwnIncident and useActionToken; authenticator.test.ts pins the set of such routes
// (incidents.ack, incidents.escalate, incidents.snooze), so a new one cannot take a token without being looked at.
import { Inject, Injectable } from '@nestjs/common';
import { PUSH_ACTIONS } from '@dozor/contracts/push';
import { parseToken, TOKEN_PREFIXES } from '@dozor/crypto/tokens';
import { type ApiDatabase, ApiError, type AuthRequest, type Authenticator, DATABASE, FoundationError, type Principal } from '../../app/index.ts';
import type { ActionTokenSource } from '../../app/auth.ts';

const BEARER = /^Bearer[ \t]+(\S{1,256})[ \t]*$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The audit source of an action done with a token of this way (T-152, Q-62 answer 5). Only the push sender of the worker makes `dz_ack_`
 * tokens, and ack_tokens has no channel column: a Telegram token of its own needs one (or a prefix of its own) before it can say `telegram`.
 */
export const TOKEN_SOURCE: ActionTokenSource = 'push';

export type ActionTokenPrincipal = Extract<Principal, { readonly kind: 'action_token' }>;

/** An action a token can be made for (ack_tokens.actions). */
export type PushAction = (typeof PUSH_ACTIONS)[number];

/** A query of the transaction of the request (tenant scope). */
export type ActionTokenQuery = (sql: string, values?: readonly unknown[]) => Promise<readonly Readonly<Record<string, unknown>>[]>;

export const invalidActionToken = (): ApiError => new ApiError('token_invalid', 'the action token is not valid; open the app');
export const expiredActionToken = (): ApiError => new ApiError('token_expired', 'the action token has expired; open the app');

/** The `dz_ack_` token of an Authorization header, or null when the header carries anything else (another way decides). */
export function actionTokenOf(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string' || header.length > 300) return null;
  const value = BEARER.exec(header)?.[1];
  return value !== undefined && value.startsWith(TOKEN_PREFIXES.ack) ? value : null;
}

interface StoredToken {
  readonly orgId: string;
  readonly id: string;
  readonly incidentId: string;
  readonly userId: string;
  readonly expiresAt: Date;
  readonly usedAt: Date | null;
  /** now() of the database in the lookup. */
  readonly databaseNow: Date;
}

const uuidOf = (value: unknown): string | null => (typeof value === 'string' && UUID.test(value.toLowerCase()) ? value.toLowerCase() : null);

function storedOf(row: Readonly<Record<string, unknown>> | undefined): StoredToken | null {
  if (row === undefined) return null;
  const { expires_at: expiresAt, used_at: usedAt, database_now: databaseNow } = row;
  const orgId = uuidOf(row['org_id']);
  const id = uuidOf(row['id']);
  const incidentId = uuidOf(row['incident_id']);
  const userId = uuidOf(row['user_id']);
  if (orgId === null || id === null || incidentId === null || userId === null) return null;
  if (!(expiresAt instanceof Date) || !(usedAt === null || usedAt instanceof Date) || !(databaseNow instanceof Date)) return null;
  return { orgId, id, incidentId, userId, expiresAt, usedAt, databaseNow };
}

@Injectable()
export class ActionTokenAuthenticator implements Authenticator {
  readonly kind = 'action_token' as const;

  constructor(@Inject(DATABASE) private readonly database: ApiDatabase) {}

  async authenticate(request: AuthRequest): Promise<Principal | null> {
    const value = actionTokenOf(request.headers.authorization);
    if (value === null) return null;
    const parsed = parseToken(value, 'ack');
    if (parsed === null) throw invalidActionToken();
    const rows = await this.database.lookup('hash', parsed.hash, ({ query }) =>
      query('SELECT org_id, id, incident_id, user_id, expires_at, used_at, now() AS database_now FROM ack_tokens WHERE token_hash = $1', [parsed.hash]),
    );
    const stored = storedOf(rows[0]);
    if (stored === null || stored.usedAt !== null) throw invalidActionToken();
    if (stored.expiresAt.getTime() <= stored.databaseNow.getTime()) throw expiredActionToken();
    return { kind: 'action_token', orgId: stored.orgId, userId: stored.userId, incidentId: stored.incidentId, tokenId: stored.id, source: TOKEN_SOURCE };
  }
}

/**
 * Uses the token of `principal` up in the transaction of the request (`query`, the tenant scope of `orgId`): ONE conditional UPDATE,
 * bound to the row, its company, its incident, its member and `action` (one of the token's `actions`). Used already (a second request
 * with the same token, which waited for the row), expired meanwhile, or not made for this action: token_invalid, and the request rolls
 * back. Committed only with the action.
 */
export async function useActionToken(query: ActionTokenQuery, orgId: string, principal: ActionTokenPrincipal, action: PushAction): Promise<void> {
  if (principal.orgId !== orgId) throw new FoundationError('an action token is used in the scope of its own company');
  // Checked at run time too: the value goes into SQL as a parameter and must be one the worker writes.
  if (!(PUSH_ACTIONS as readonly string[]).includes(action)) throw new FoundationError('an unknown push action');
  const taken = await query(
    `UPDATE ack_tokens SET used_at = now()
      WHERE org_id = $1 AND id = $2 AND incident_id = $3 AND user_id = $4 AND $5::text = ANY(actions) AND used_at IS NULL AND expires_at > now()
      RETURNING id`,
    [orgId, principal.tokenId, principal.incidentId, principal.userId, action],
  );
  if (taken.length !== 1) throw invalidActionToken();
}
