// The `path_token` way: the secret of a heartbeat check is in the path (`/api/v1/heartbeat/{token}`). Form and checksum are checked
// without the database, the row is found by the SHA-256 of the token (a lookup that sees only the row with exactly that hash), and the
// hash is compared again in constant time in the transaction of the request (signals.ts), where the check is read once more.
// ONE answer for everything that is not a working token: a malformed one, an unknown one, one of a check that was deleted or whose token
// was replaced. It names neither the company nor the check, and nothing of it is logged.
import { Inject, Injectable } from '@nestjs/common';
import { parseToken } from '@dozor/crypto/tokens';
import { findHeartbeatCheckByHash } from '@dozor/database/models/core';
import { type ApiDatabase, ApiError, type AuthRequest, type Authenticator, CLOCK, type Clock, DATABASE, type Principal } from '../../app/index.ts';
import { type HeartbeatLimits } from './limits.ts';

export const HEARTBEAT_LIMITS = Symbol('dozor.heartbeat.limits');

export const unknownToken = (): ApiError => new ApiError('not_found', 'no such heartbeat');

@Injectable()
export class PathTokenAuthenticator implements Authenticator {
  readonly kind = 'path_token' as const;

  constructor(
    @Inject(DATABASE) private readonly database: ApiDatabase,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(HEARTBEAT_LIMITS) private readonly limits: HeartbeatLimits,
  ) {}

  async authenticate(request: AuthRequest): Promise<Principal | null> {
    const token = Object.hasOwn(request.params, 'token') ? request.params['token'] : undefined;
    if (token === undefined) return null;
    const parsed = parseToken(token, 'heartbeat');
    if (parsed === null) throw unknownToken();
    const hit = await findHeartbeatCheckByHash(this.database, parsed.hash);
    if (hit === null) throw unknownToken();
    // Only a token that exists counts here (unknown ones count by address), so a stranger cannot fill the table of keys with guesses.
    this.limits.token.check(`hb:${hit.checkId}`, this.clock().getTime());
    return { kind: 'path_token', orgId: hit.orgId, objectId: hit.checkId };
  }
}
