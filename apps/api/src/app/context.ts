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
  readonly action: Action | null;
  readonly principal: Principal;
  /** The time of the request; use it instead of `new Date()`. */
  readonly now: Date;
  readonly params: z.output<E['params']>;
  readonly query: z.output<E['query']>;
  readonly body: z.output<E['body']>;
  /** Routes of a company: the transaction with app.org_id. Null otherwise. */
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
   * is logged and changes nothing of the answer; a promise is not awaited. A replayed Idempotency-Key answer runs no handler, so
   * nothing is called again. Inside `scope.savepoint(...)`, register only after the savepoint resolved: one rolled back to by itself
   * leaves the request committing, and its callbacks would still run.
   */
  afterCommit(callback: () => void | Promise<void>): void;
}

/** The callbacks of `ctx.afterCommit` of one request: run once after its COMMIT, or dropped. */
export class CommitCallbacks {
  #callbacks: (() => void | Promise<void>)[] | null = [];

  add(callback: () => void | Promise<void>): void {
    if (this.#callbacks === null) throw new FoundationError('afterCommit is called after the scope of the request ended');
    this.#callbacks.push(callback);
  }

  /** After COMMIT: every callback in order; one that throws or rejects goes to `onError` and the others still run. */
  committed(onError: (error: unknown) => void): void {
    const callbacks = this.#callbacks ?? [];
    this.#callbacks = null;
    for (const callback of callbacks) {
      try {
        const result = callback();
        if (result instanceof Promise) result.catch(onError);
      } catch (error) {
        onError(error);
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
