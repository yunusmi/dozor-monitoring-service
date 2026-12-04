// The publish API for modules. An event is a committed fact: it is staged inside the transaction that makes the change and published
// only after that transaction COMMITs. A rollback (an error, a 4xx, a failed audit) drops it.
//
//   constructor(@Inject(REALTIME) private readonly realtime: Realtime) {}
//
//   // code that owns its scope (a job of the API, a test): the scope resolves only after COMMIT
//   await this.realtime.withCommit((stage) =>
//     db.tenant(orgId, async (scope) => {
//       ...change...
//       this.realtime.publish(stage, scope, { type: 'service.state', org_id: scope.orgId, env_id, at, data: { service_id, state } });
//     }),
//   );
//
//   // an HTTP handler: the request scope is committed by the foundation pipeline, and the RequestContext is the hook
//   // (ctx.afterCommit runs after that COMMIT, never after a rollback):
//   this.realtime.publish(ctx, ctx.tenant!, event);
//
// Order and loss: callbacks of different requests may run in another order than their COMMITs, and an event is lost when the COMMIT
// went through but its reply did not reach the API (the request fails, nothing is published). Events are therefore invalidation hints:
// each carries `at`, the client refetches what it shows on every (re)connect, and no consumer may treat the stream as complete or ordered.
import { FoundationError } from '../../app/index.ts';
import { WsServerEvent } from '@dozor/contracts/ws';
import type { RealtimeBus } from './bus.ts';

/** Something that runs callbacks after its transaction committed and drops them on rollback. */
export interface CommitHook {
  afterCommit(callback: () => void): void;
}

/** The scope the event is staged in: its company must be the company of the event. */
export interface EventScope {
  readonly orgId: string;
}

export const REALTIME = Symbol('dozor.realtime');

export interface Realtime {
  /** Validates the event now (inside the transaction) and publishes it after `hook` committed. Throws on a broken or foreign event. */
  publish(hook: CommitHook, scope: EventScope, event: WsServerEvent): void;
  /** Runs `work`, which opens and commits its own scope, and calls the staged callbacks only when it resolved. */
  withCommit<T>(work: (stage: CommitHook) => Promise<T>): Promise<T>;
  /**
   * For a fact already committed that this process learnt alone: validates and publishes at once, to the connections of this process
   * and (with a relay) to the other instances too. Never for a feed that every instance consumes by itself (each instance would send it
   * on again): such a feed writes to the in-process bus, as the relay does.
   */
  publishCommitted(event: WsServerEvent): void;
  /**
   * A membership or an environment scope changed (`userId`), or something company-wide (`null`): after `hook` committed, the
   * connections of the person (at once) or of the company (spread over a few seconds) check their access again.
   */
  accessChanged(hook: CommitHook, orgId: string, userId: string | null): void;
  /** A session or token of the person ended (logout, revoke, password reset): after `hook` committed, every connection rechecks. */
  sessionEnded(hook: CommitHook, userId: string): void;
}

/** The issue paths of an invalid event, never its values. */
function describeIssues(error: { issues: readonly { path: readonly PropertyKey[]; code: string }[] }): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.code}`)
    .join('; ');
}

export function validateEvent(event: unknown): WsServerEvent {
  const parsed = WsServerEvent.safeParse(event);
  if (!parsed.success) throw new FoundationError(`realtime event does not match contracts/ws: ${describeIssues(parsed.error)}`);
  // The web client compares org and environment ids as strings with the lower-case ids of the API.
  const { org_id: orgId, env_id: envId } = parsed.data;
  return { ...parsed.data, org_id: orgId.toLowerCase(), env_id: envId === null ? null : envId.toLowerCase() };
}

/** The callbacks of one scope; `committed` runs them once, `discard` forgets them. */
export class CommitStage implements CommitHook {
  #callbacks: (() => void)[] | null = [];

  afterCommit(callback: () => void): void {
    if (this.#callbacks === null) throw new FoundationError('the scope of this stage is already over');
    this.#callbacks.push(callback);
  }

  committed(onError: (error: unknown) => void): void {
    const callbacks = this.#callbacks ?? [];
    this.#callbacks = null;
    for (const callback of callbacks) {
      try {
        callback();
      } catch (error) {
        onError(error);
      }
    }
  }

  discard(): void {
    this.#callbacks = null;
  }
}

export class RealtimePublisher implements Realtime {
  constructor(
    private readonly bus: RealtimeBus,
    private readonly onError: (error: unknown) => void,
  ) {}

  publish(hook: CommitHook, scope: EventScope, event: WsServerEvent): void {
    const valid = validateEvent(event);
    // An event of another company than the scope that stages it would leak across tenants: a programming error, refused loudly.
    if (valid.org_id.toLowerCase() !== scope.orgId.toLowerCase()) throw new FoundationError('realtime event of another company than its scope');
    hook.afterCommit(() => {
      this.bus.publish({ kind: 'event', event: valid });
    });
  }

  async withCommit<T>(work: (stage: CommitHook) => Promise<T>): Promise<T> {
    const stage = new CommitStage();
    let result: T;
    try {
      result = await work(stage);
    } catch (error) {
      stage.discard();
      throw error;
    }
    stage.committed(this.onError);
    return result;
  }

  publishCommitted(event: WsServerEvent): void {
    this.bus.publish({ kind: 'event', event: validateEvent(event) });
  }

  accessChanged(hook: CommitHook, orgId: string, userId: string | null): void {
    const message = { kind: 'access', orgId: orgId.toLowerCase(), userId: userId === null ? null : userId.toLowerCase() } as const;
    hook.afterCommit(() => {
      this.bus.publish(message);
    });
  }

  sessionEnded(hook: CommitHook, userId: string): void {
    const message = { kind: 'session', userId: userId.toLowerCase() } as const;
    hook.afterCommit(() => {
      this.bus.publish(message);
    });
  }
}
