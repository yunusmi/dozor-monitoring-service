// "A session of this person ended" for the realtime gateway (T-056): logout, revoke, sign out everywhere, password change and reset
// call `sessionEnded(ctx, userId)`, and after the COMMIT of the request every open socket of the person checks its session again at
// once instead of at the next periodic recheck (ws/README.md). The ws module is global and optional here: without it (a test API of
// some modules) nothing is called, and the periodic recheck still ends the socket within ~2.5 minutes.
import { Inject, Injectable, Optional } from '@nestjs/common';
import { REALTIME, type CommitHook, type Realtime } from '../ws/module.ts';

export const SESSION_EVENTS = Symbol('dozor.auth.session-events');

export interface SessionEvents {
  /** After `hook` committed (`ctx` of the request, or `committedNow` for a write that already committed): the sockets of the person recheck. */
  sessionEnded(hook: CommitHook, userId: string): void;
}

/** For a change that committed in a transaction of its own (AttemptStore): the callback runs at once. */
export const committedNow: CommitHook = { afterCommit: (callback) => callback() };

@Injectable()
export class GatewaySessionEvents implements SessionEvents {
  constructor(@Optional() @Inject(REALTIME) private readonly realtime?: Realtime) {}

  sessionEnded(hook: CommitHook, userId: string): void {
    this.realtime?.sessionEnded(hook, userId);
  }
}
