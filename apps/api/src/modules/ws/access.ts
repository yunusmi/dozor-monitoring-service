// Who is connecting, and what may they subscribe to. Authentication uses the authenticators of the modules (T-030 brings session and
// bearer; tests bring a stub); the membership is read in a tenant scope of the company the client names, like every request does, and a
// company that requires a second factor the person has not switched on is closed to them like on HTTP (T-382, auth/company-mfa.ts).
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { loadMember, StoredAccessError } from '@dozor/database/models/core';
import { ApiError, type ApiDatabase, type Authenticator, type AuthRequest, readCookie } from '../../app/index.ts';
import { companySecondFactorMissing, type SecondFactorReader, secondFactorReader, SHIPPED_COMPANY_MFA } from '../auth/company-mfa.ts';
import { resolveSubscription, type Subscription } from './policy.ts';

/** A person on a connection. Only people subscribe: API tokens, agents and one-time tokens are refused (4401). */
export interface Caller {
  readonly userId: string;
  readonly via: 'session' | 'bearer';
}

/** `cancelled`: the connection that asks is gone; a check still waiting for a slot is skipped (CheckCancelled). */
export interface CheckOptions {
  readonly cancelled?: () => boolean;
}

export interface AccessChecker {
  /**
   * Null: no valid credential (none, wrong, expired, or a cookie that may not be used from this origin). Throws only when the check
   * itself failed (the database is down), or ChecksQueueFull / CheckCancelled. `cookieAllowed`: the Origin may use the cookie session.
   */
  authenticate(request: AuthRequest, cookieAllowed: boolean, options?: CheckOptions): Promise<Caller | null>;
  /**
   * Null: not a member of this company (or it does not exist), or a member the company refuses until they switch a second factor on
   * (T-382; the same 4403, the HTTP requests of the client answer 403 mfa_required). Throws like `authenticate`.
   */
  subscription(caller: Caller, orgId: string, envIds: readonly string[], options?: CheckOptions): Promise<Subscription | null>;
}

/** Too many checks wait already: the connection is closed with 1013 and retries later. */
export class ChecksQueueFull extends Error {
  override readonly name = 'ChecksQueueFull';
}
/** The connection closed while its check waited: the check never ran. */
export class CheckCancelled extends Error {
  override readonly name = 'CheckCancelled';
}

/**
 * The upgrade request as the authenticators read it: headers only (copied, the request object is not kept for the connection's life).
 * The URL is never read, so a credential in the query string (`?token=`) is ignored.
 */
export function authRequestOfUpgrade(request: Pick<IncomingMessage, 'headers'>): AuthRequest {
  const headers: IncomingHttpHeaders = { ...request.headers };
  return { method: 'GET', headers, params: {}, cookie: (name) => readCookie(typeof headers.cookie === 'string' ? headers.cookie : undefined, name) };
}

/**
 * The one way a request is checked with, chosen from its headers: an `Authorization: Bearer` header is the mobile app (a stale cookie
 * in the same request cannot hide it); otherwise the cookie session, and only when the Origin may use it. A cookie from a foreign origin
 * is treated exactly like no credential, so a foreign page cannot learn whether the visitor is signed in.
 */
export function wayOf(request: AuthRequest, cookieAllowed: boolean): 'session' | 'bearer' | null {
  const authorization = request.headers.authorization;
  if (typeof authorization === 'string' && /^bearer\s/i.test(authorization)) return 'bearer';
  return cookieAllowed ? 'session' : null;
}

interface Waiter {
  readonly go: () => void;
  readonly skip: () => void;
  readonly cancelled: () => boolean;
}

/**
 * At most `limit` checks in flight; the others wait in order, at most `maxWaiting` of them (one more: ChecksQueueFull). A waiter
 * whose connection closed meanwhile is skipped when its turn comes (CheckCancelled), it never takes a slot.
 * A broadcast recheck of a big company cannot exhaust the database pool.
 */
export class ConcurrencyLimit {
  #running = 0;
  readonly #waiting: Waiter[] = [];

  constructor(
    private readonly limit: number,
    private readonly maxWaiting: number = Number.POSITIVE_INFINITY,
  ) {}

  get inFlight(): number {
    return this.#running;
  }

  get queued(): number {
    return this.#waiting.length;
  }

  async run<T>(fn: () => Promise<T>, options: CheckOptions = {}): Promise<T> {
    const cancelled = options.cancelled ?? (() => false);
    if (cancelled()) throw new CheckCancelled();
    if (this.#running >= this.limit) {
      // Waiters of closed connections do not count against the cap.
      this.#dropCancelled();
      if (this.#waiting.length >= this.maxWaiting) throw new ChecksQueueFull();
      await new Promise<void>((resolve, reject) => {
        this.#waiting.push({ go: resolve, skip: () => reject(new CheckCancelled()), cancelled });
      });
    } else this.#running += 1;
    try {
      return await fn();
    } finally {
      this.#release();
    }
  }

  /** The slot passes straight to the next waiter that is still wanted; the count only drops when nobody waits. */
  #release(): void {
    for (let next = this.#waiting.shift(); next !== undefined; next = this.#waiting.shift()) {
      if (!next.cancelled()) {
        next.go();
        return;
      }
      next.skip();
    }
    this.#running -= 1;
  }

  #dropCancelled(): void {
    for (let i = this.#waiting.length - 1; i >= 0; i -= 1) {
      const waiter = this.#waiting[i];
      if (waiter !== undefined && waiter.cancelled()) {
        this.#waiting.splice(i, 1);
        waiter.skip();
      }
    }
  }
}

export class DatabaseAccess implements AccessChecker {
  readonly #byKind: ReadonlyMap<string, Authenticator>;
  readonly #limit: ConcurrencyLimit;
  readonly #secondFactor: SecondFactorReader;

  /** `authenticators`: AUTHENTICATORS of the foundation (every module's); only session and bearer are used here. */
  constructor(
    authenticators: readonly Authenticator[],
    private readonly database: ApiDatabase,
    limits: { readonly maxInFlight: number; readonly maxWaiting: number },
  ) {
    this.#byKind = new Map(authenticators.filter((a) => a.kind === 'session' || a.kind === 'bearer').map((a) => [a.kind, a]));
    this.#limit = new ConcurrencyLimit(limits.maxInFlight, limits.maxWaiting);
    this.#secondFactor = secondFactorReader(database);
  }

  async authenticate(request: AuthRequest, cookieAllowed: boolean, options: CheckOptions = {}): Promise<Caller | null> {
    const way = wayOf(request, cookieAllowed);
    if (way === null) return null;
    const authenticator = this.#byKind.get(way);
    if (authenticator === undefined) return null;
    let principal;
    try {
      principal = await this.#limit.run(() => authenticator.authenticate(request, { kind: way }), options);
    } catch (error) {
      // A credential that is there but wrong (unauthenticated, token_expired, ...): the connection is not signed in.
      if (error instanceof ApiError) return null;
      throw error;
    }
    if (principal === null || principal.kind !== 'user') return null;
    return { userId: principal.userId.toLowerCase(), via: way };
  }

  async subscription(caller: Caller, orgId: string, envIds: readonly string[], options: CheckOptions = {}): Promise<Subscription | null> {
    try {
      return await this.#limit.run(() =>
        this.database.tenant(orgId.toLowerCase(), async (scope) => {
          const member = await loadMember(scope, caller.userId, 'none');
          if (member === null) return null;
          // T-382, the check of the request pipeline with the same (shipped) policy: the credentials only when the company requires a
          // second factor, in an account scope of the person (a second connection inside this check's slot). A recheck applies it to
          // open subscriptions: the orgs module asks for a company-wide one when the requirement is switched on.
          const refused = await companySecondFactorMissing(scope, { userId: member.userId, role: member.role }, SHIPPED_COMPANY_MFA, this.#secondFactor);
          if (refused) return null;
          // Archived environments are not environments of the company here (Q-65): nobody subscribes to one, and the recheck that the
          // archive asks for (accessChanged, company-wide) drops the subscriptions that named it, also those of an unlimited member.
          const environments = await scope.models.Environment.findAll({ attributes: ['id'], where: { archivedAt: null }, transaction: scope.transaction });
          return resolveSubscription(scope.orgId, member, environments.map((row) => row.id), envIds);
        }),
        options,
      );
    } catch (error) {
      // A stored right that cannot be read gives no access, as everywhere else.
      if (error instanceof StoredAccessError) return null;
      throw error;
    }
  }
}
