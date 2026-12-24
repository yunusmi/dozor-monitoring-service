// What a handler gets: `@Ctx() ctx: RequestContext<typeof servicesCreate>`. Input is validated by the contract, the caller is known and
// allowed, and the scope of the request (one transaction with app.org_id, or app.user_id) is open until the handler returns.
import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Action, Role } from '@dozor/core/config';
import type { Endpoint, ResponseContentType, SuccessStatus } from '@dozor/contracts/common';
import type { TenantScope, UserScope } from '@dozor/database/client';
import type { z } from 'zod';
import type { AuditRecorder } from './audit.ts';
import type { Principal } from './auth.ts';
import { FoundationError } from './errors.ts';
import type { OperatorApiScope, OperatorPrincipal } from './operator.ts';
import type { OperatorAuditRecorder } from './operator-audit.ts';
import { stateOf } from './request-state.ts';
import type { PublicScopes } from './public-scopes.ts';
import type { ApiModels } from './tokens.ts';

/** The member of the company of the request, read in the transaction of the request (with a share lock for a mutation). */
export interface Member {
  readonly userId: string;
  readonly role: Role;
  /** null: every environment. */
  readonly envScope: readonly string[] | null;
}

export interface RequestContext<E extends Endpoint = Endpoint> {
  readonly requestId: string;
  readonly endpoint: E;
  /** The action of the descriptor (core/config); null for a route without a company role. */
  readonly action: Action | null;
  /** The caller. An API token as read again in the transaction of the request, when its authenticator implements `reread`. */
  readonly principal: Principal;
  /** The time of the request; use it instead of `new Date()`. */
  readonly now: Date;
  readonly params: z.output<E['params']>;
  readonly query: z.output<E['query']>;
  readonly body: z.output<E['body']>;
  /**
   * Routes of a company: the transaction with app.org_id. Null otherwise. Its `savepoint` drops the `afterCommit` callbacks of a
   * savepoint that rolled back; `ctx.account` likewise.
   */
  readonly tenant: TenantScope<ApiModels> | null;
  /** Routes of `minRole: 'user'`: the transaction with app.user_id. Null otherwise. */
  readonly account: UserScope<ApiModels> | null;
  /** Null for a caller who is not a person of the company (token, agent, heartbeat, anonymous). */
  readonly member: Member | null;
  readonly audit: AuditRecorder;
  /**
   * Only for routes without a scope of their own (public): scopes owned by the request, committed after the checks (public-scopes.ts).
   * Null on every other route: a handler never opens a second scope (another company, an e-mail lookup, a second connection).
   */
  readonly scopes: PublicScopes | null;
  /**
   * Runs `callback` once after the scope of the request COMMITted (the tenant or user scope, the one of a new company, or the one of
   * `ctx.scopes`), before the answer is sent; never after a rollback (an error, a 4xx, a failed contract or audit check). Only for
   * effects outside the database that must follow a committed change: a realtime event, a cache drop. A throw or a rejected promise
   * is logged and changes nothing of the answer; a promise (or any thenable) is not awaited. A replayed Idempotency-Key answer runs
   * no handler, so nothing is called again. A callback registered inside `ctx.tenant.savepoint(...)` or `ctx.account.savepoint(...)`
   * is dropped when that savepoint rolls back (also when the handler catches the error and the request commits); so is any other one
   * registered while the savepoint ran, which is why statements and callbacks never run beside a savepoint.
   */
  afterCommit(callback: () => void | Promise<void>): void;
}

/**
 * What a handler of the operator API gets (T-198): `@OperatorCtx() ctx: OperatorContext<typeof adminHealth>`. Never a company, an account
 * or a member: the one scope is the transaction of the operator (role dozor_operator, app.operator_id), in which the operator was read
 * again (a disabled one is refused) and in which `ctx.audit` writes operator_audit_log. `@Ctx()` on such a route throws, and so does
 * `@OperatorCtx()` on a route of a company.
 */
export interface OperatorContext<E extends Endpoint = Endpoint> {
  readonly requestId: string;
  readonly endpoint: E;
  readonly principal: OperatorPrincipal;
  readonly now: Date;
  readonly params: z.output<E['params']>;
  readonly query: z.output<E['query']>;
  readonly body: z.output<E['body']>;
  readonly operator: OperatorApiScope;
  /** Every operator route records at least one entry (reads too), else 500 and rollback. */
  readonly audit: OperatorAuditRecorder;
  /** As `RequestContext.afterCommit`: after the COMMIT of the operator transaction only. */
  afterCommit(callback: () => void | Promise<void>): void;
}

/** A promise of any realm or library: anything with a callable `then` (reading `then` may throw, the caller catches that). */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return false;
  return typeof (value as { then?: unknown }).then === 'function';
}

/** The callbacks of `ctx.afterCommit` of one request: run once after its COMMIT, or dropped. */
export class CommitCallbacks {
  #callbacks: (() => void | Promise<void>)[] | null = [];

  add(callback: () => void | Promise<void>): void {
    if (this.#callbacks === null) throw new FoundationError('afterCommit is called after the scope of the request ended');
    this.#callbacks.push(callback);
  }

  /** How many callbacks are registered: a mark for `trim`. */
  mark(): number {
    return this.#callbacks?.length ?? 0;
  }

  /** Drops the callbacks registered after `mark` (inside a savepoint that rolled back). Nothing after the scope ended. */
  trim(mark: number): void {
    if (this.#callbacks !== null && mark >= 0 && mark < this.#callbacks.length) this.#callbacks.length = mark;
  }

  /**
   * After COMMIT: every callback in order; one that throws, or returns a promise or any other thenable that rejects, goes to
   * `onError` and the others still run. `onError` itself failing (a broken logger) stops nothing either.
   */
  committed(onError: (error: unknown) => void): void {
    const callbacks = this.#callbacks ?? [];
    this.#callbacks = null;
    const report = (error: unknown): void => {
      try {
        onError(error);
      } catch {
        // Nothing is left to report to: the answer is committed and the other callbacks must still run.
      }
    };
    for (const callback of callbacks) {
      try {
        const result: unknown = callback();
        // Promise.resolve adopts a foreign thenable; a `then` that throws becomes a rejection, so it is reported too.
        if (isThenable(result)) Promise.resolve(result).then(undefined, report);
      } catch (error) {
        report(error);
      }
    }
  }

  /** After a rollback: nothing runs. */
  discard(): void {
    this.#callbacks = null;
  }
}

/** Another success answer than the primary one of the descriptor (one of its `responses`), or a body that is not JSON. */
export class Reply {
  constructor(
    readonly status: SuccessStatus,
    readonly body: unknown,
    readonly contentType: ResponseContentType = 'application/json',
  ) {}
}

export const Ctx = createParamDecorator((_data: unknown, context: ExecutionContext): RequestContext => {
  const state = stateOf(context.switchToHttp().getRequest<object>());
  if (state.context === undefined) throw new FoundationError('the request context is made by the pipeline');
  return state.context;
});

export const OperatorCtx = createParamDecorator((_data: unknown, context: ExecutionContext): OperatorContext => {
  const state = stateOf(context.switchToHttp().getRequest<object>());
  if (state.operatorContext === undefined) throw new FoundationError('the operator context is made by the pipeline of an operator route');
  return state.operatorContext;
});
