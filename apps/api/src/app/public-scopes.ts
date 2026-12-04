// Scopes of a route that has none of its own (public: sign-up, login, invites). The request owns them: a `user` or `tenant` scope the
// handler opens stays open after its callback returns and COMMITs only after the pipeline has checked the answer against the contract
// and the audit count; a failure rolls it back. So a 500 never leaves a committed change without its audit entry.
// One such scope per request (one connection held until the end); `lookup` scopes only read the sign-in rows and commit at once.
import type { LookupKind, LookupValue, Scope, TenantScope, UserScope } from '@dozor/database/client';
import { FoundationError } from './errors.ts';
import type { ApiDatabase, ApiModels } from './tokens.ts';

interface Pending {
  release(): void;
  abort(error: unknown): void;
  readonly done: Promise<unknown>;
  /** The callback threw: rolled back already, and the handler got the error. */
  readonly failed: () => boolean;
}

export class PublicScopes {
  readonly #database: ApiDatabase;
  #pending: Pending | null = null;
  #finished = false;

  constructor(database: ApiDatabase) {
    this.#database = database;
  }

  /** Reads before the account or company is known (sign-in). Commits at once: a lookup scope sees only the exact row and writes nothing. */
  lookup<K extends LookupKind, T>(kind: K, value: LookupValue[K], fn: (scope: Scope<ApiModels>) => Promise<T>): Promise<T> {
    this.#open();
    return this.#database.lookup(kind, value, fn);
  }

  /** The account scope; committed with the request. */
  user<T>(userId: string, fn: (scope: UserScope<ApiModels>) => Promise<T>): Promise<T> {
    return this.#defer((body) => this.#database.user(userId, body), fn);
  }

  /** A tenant scope (with `userId`: also app.user_id); committed with the request. */
  tenant<T>(orgId: string, options: { readonly userId?: string }, fn: (scope: TenantScope<ApiModels>) => Promise<T>): Promise<T> {
    return this.#defer((body) => this.#database.tenant(orgId, options.userId === undefined ? {} : { userId: options.userId }, body), fn);
  }

  #open(): void {
    if (this.#finished) throw new FoundationError('a scope of the request is opened after the request ended');
  }

  #defer<S, T>(open: (body: (scope: S) => Promise<void>) => Promise<void>, fn: (scope: S) => Promise<T>): Promise<T> {
    this.#open();
    if (this.#pending !== null) throw new FoundationError('one writing scope per public request');
    let release: () => void = () => undefined;
    let abort: (error: unknown) => void = () => undefined;
    const gate = new Promise<void>((resolve, reject) => {
      release = resolve;
      abort = reject;
    });
    gate.catch(() => undefined);
    let deliver: (value: T) => void = () => undefined;
    let fail: (error: unknown) => void = () => undefined;
    const result = new Promise<T>((resolve, reject) => {
      deliver = resolve;
      fail = reject;
    });
    let failed = false;
    const done = open(async (scope) => {
      let value: T;
      try {
        value = await fn(scope);
      } catch (error) {
        failed = true;
        fail(error);
        throw error;
      }
      deliver(value);
      // The transaction stays open (bounded by the scope timeout) until the pipeline decides.
      await gate;
    });
    done.catch((error: unknown) => fail(error));
    this.#pending = { release, abort, done, failed: () => failed };
    return result;
  }

  /**
   * After the checks: COMMIT (`ok`) or ROLLBACK. A failed COMMIT is thrown. True when nothing was rolled back: the writing scope
   * committed, or there was none. False after a rollback, also of a scope whose callback threw and whose error the handler caught
   * (the pipeline then drops the `afterCommit` callbacks of the request).
   */
  async finish(ok: boolean): Promise<boolean> {
    this.#finished = true;
    const pending = this.#pending;
    if (pending === null) return ok;
    if (ok) {
      pending.release();
      if (pending.failed()) {
        await pending.done.catch(() => undefined);
        return false;
      }
      await pending.done;
      return true;
    }
    pending.abort(new FoundationError('the request failed'));
    await pending.done.catch(() => undefined);
    return false;
  }
}
