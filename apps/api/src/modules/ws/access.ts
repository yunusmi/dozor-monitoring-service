// Who is connecting, and what may they subscribe to. Authentication uses the authenticators of the modules (T-030 brings session and
// bearer; tests bring a stub); the membership is read in a tenant scope of the company the client names, like every request does.
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { loadMember, StoredAccessError } from '@dozor/database/models/core';
import { ApiError, type ApiDatabase, type Authenticator, type AuthRequest } from '../../app/index.ts';
import { readCookie } from '../../app/auth.ts';
import { resolveSubscription, type Subscription } from './policy.ts';

/** A person on a connection. Only people subscribe: API tokens, agents and one-time tokens are refused (4401). */
export interface Caller {
  readonly userId: string;
  readonly via: 'session' | 'bearer';
}

export interface AccessChecker {
  /** Null: no valid credential (none, wrong, expired). Throws only when the check itself failed (the database is down). */
  authenticate(request: AuthRequest): Promise<Caller | null>;
  /** Null: not a member of this company (or it does not exist). Throws only when the check itself failed. */
  subscription(caller: Caller, orgId: string, envIds: readonly string[]): Promise<Subscription | null>;
}

/** The upgrade request as the authenticators read it. The headers are copied: the request object is not kept for the connection's life. */
export function authRequestOfUpgrade(request: Pick<IncomingMessage, 'headers'>): AuthRequest {
  const headers: IncomingHttpHeaders = { ...request.headers };
  return { method: 'GET', headers, params: {}, cookie: (name) => readCookie(typeof headers.cookie === 'string' ? headers.cookie : undefined, name) };
}

/** The ways a person signs in, in the order the web (cookie) and the mobile apps (bearer) use. */
const WAYS = [{ kind: 'session' }, { kind: 'bearer' }] as const;

export class DatabaseAccess implements AccessChecker {
  #byKind: ReadonlyMap<string, Authenticator> | null = null;

  /** `authenticators` is read on the first connection: the list of the foundation is made after this module's providers. */
  constructor(
    private readonly authenticators: () => readonly Authenticator[],
    private readonly database: ApiDatabase,
  ) {}

  #ways(): ReadonlyMap<string, Authenticator> {
    this.#byKind ??= new Map(this.authenticators().filter((a) => a.kind === 'session' || a.kind === 'bearer').map((a) => [a.kind, a]));
    return this.#byKind;
  }

  async authenticate(request: AuthRequest): Promise<Caller | null> {
    for (const way of WAYS) {
      const authenticator = this.#ways().get(way.kind);
      if (authenticator === undefined) continue;
      let principal;
      try {
        principal = await authenticator.authenticate(request, way);
      } catch (error) {
        // A credential that is there but wrong (unauthenticated, token_expired, ...): the connection is not signed in.
        if (error instanceof ApiError) return null;
        throw error;
      }
      if (principal === null) continue;
      if (principal.kind !== 'user') return null;
      return { userId: principal.userId.toLowerCase(), via: way.kind };
    }
    return null;
  }

  async subscription(caller: Caller, orgId: string, envIds: readonly string[]): Promise<Subscription | null> {
    try {
      return await this.database.tenant(orgId.toLowerCase(), async (scope) => {
        const member = await loadMember(scope, caller.userId, 'none');
        if (member === null) return null;
        const environments = await scope.models.Environment.findAll({ attributes: ['id'], transaction: scope.transaction });
        return resolveSubscription(scope.orgId, member, environments.map((row) => row.id), envIds);
      });
    } catch (error) {
      // A stored right that cannot be read gives no access, as everywhere else.
      if (error instanceof StoredAccessError) return null;
      throw error;
    }
  }
}
