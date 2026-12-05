// The `action_token` way (T-054): the one-time token of a push (or, later, a Telegram button) that acts on one incident as one member,
// without opening the app. The apps call `POST /incidents/{id}/ack` (escalate, snooze) with `Authorization: Bearer dz_ack_...`.
// The worker made the token (apps/worker/src/notifier/push/sender.ts) and stored only its SHA-256 in ack_tokens, with the incident, the
// member and the expiry.
//
//   1. Not a `dz_ack_` bearer: not ours (null), the next way of the descriptor is asked.
//   2. Form and checksum without the database; then the row by its hash, before the company is known (lookup scope: app.lookup_hash
//      shows exactly the row with that hash).
//   3. Bound to the incident: the `id` of the path must be the incident of the token. A token of another incident is refused WITHOUT
//      being used (it stays good for its own incident). A route without an `id` never takes a token (fail closed).
//   4. Used once: ONE conditional UPDATE in the scope of the company, `used_at IS NULL AND expires_at > now()`. Of two requests with
//      the same token exactly one gets the row; the other is refused. The expiry is judged on the clock of the DATABASE only (the
//      worker wrote expires_at from it too): the lookup reads now() with the row, the UPDATE compares with now(), so a skew between
//      the API and the database never moves the window. The token is used even if the action itself is then refused (a
//      resolved incident, a role that may not ack): the app falls back to the signed-in session.
//   5. The principal is the member of the token in the company of the token; the pipeline then checks the membership and the role
//      as for any person (a member who left, or a viewer, is refused there).
//
// ONE answer for a token that is malformed, unknown, used or of another incident (token_invalid, 401); an expired one is
// token_expired (401). Nothing of the token is logged; the audit entry of the action names the member (source: see README.md).
import { Inject, Injectable } from '@nestjs/common';
import { parseToken, TOKEN_PREFIXES } from '@dozor/crypto/tokens';
import { type ApiDatabase, ApiError, type AuthRequest, type Authenticator, DATABASE, type Principal } from '../../app/index.ts';

const BEARER = /^Bearer[ \t]+(\S{1,256})[ \t]*$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

function storedOf(row: Readonly<Record<string, unknown>> | undefined): StoredToken | null {
  if (row === undefined) return null;
  const { org_id: orgId, id, incident_id: incidentId, user_id: userId, expires_at: expiresAt, used_at: usedAt, database_now: databaseNow } = row;
  if (typeof orgId !== 'string' || typeof id !== 'string' || typeof incidentId !== 'string' || typeof userId !== 'string') return null;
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
    const pathId = Object.hasOwn(request.params, 'id') ? request.params['id']?.toLowerCase() : undefined;
    if (pathId === undefined || !UUID.test(pathId)) throw invalidActionToken();
    const rows = await this.database.lookup('hash', parsed.hash, ({ query }) =>
      query('SELECT org_id, id, incident_id, user_id, expires_at, used_at, now() AS database_now FROM ack_tokens WHERE token_hash = $1', [parsed.hash]),
    );
    const stored = storedOf(rows[0]);
    if (stored === null || stored.incidentId !== pathId || stored.usedAt !== null) throw invalidActionToken();
    if (stored.expiresAt.getTime() <= stored.databaseNow.getTime()) throw expiredActionToken();
    const taken = await this.database.tenant(stored.orgId, ({ query }) =>
      query('UPDATE ack_tokens SET used_at = now() WHERE org_id = $1 AND id = $2 AND used_at IS NULL AND expires_at > now() RETURNING id', [stored.orgId, stored.id]),
    );
    // Used (or expired) between the lookup and now: a second request with the same token.
    if (taken.length !== 1) throw invalidActionToken();
    return { kind: 'action_token', orgId: stored.orgId, userId: stored.userId };
  }
}
