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
  /** Null: not a member of this company (or it does not exist). Throws like `authenticate`. */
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
  #byKind: ReadonlyMap<string, Authenticator> | null = null;
  readonly #limit: ConcurrencyLimit;

  /** `authenticators` is read on the first connection: the list of the foundation is made after this module's providers. */
  constructor(
    private readonly authenticators: () => readonly Authenticator[],
    private readonly database: ApiDatabase,
    limits: { readonly maxInFlight: number; readonly maxWaiting: number },
  ) {
    this.#limit = new ConcurrencyLimit(limits.maxInFlight, limits.maxWaiting);
  }

  #ways(): ReadonlyMap<string, Authenticator> {
    this.#byKind ??= new Map(this.authenticators().filter((a) => a.kind === 'session' || a.kind === 'bearer').map((a) => [a.kind, a]));
    return this.#byKind;
  }

  async authenticate(request: AuthRequest, cookieAllowed: boolean, options: CheckOptions = {}): Promise<Caller | null> {
    const way = wayOf(request, cookieAllowed);
    if (way === null) return null;
    const authenticator = this.#ways().get(way);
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
          const environments = await scope.models.Environment.findAll({ attributes: ['id'], transaction: scope.transaction });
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
