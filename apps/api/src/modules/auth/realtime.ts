// "A session of this person ended" for the realtime gateway (T-056): logout, revoke, sign out everywhere, password change and reset
// call `sessionEnded`, and every open socket of the person checks its session again at once instead of at the next periodic recheck.
//
// The gateway provides REALTIME (`Realtime.sessionEnded(hook, userId)`, the hook runs the call after the COMMIT). Until T-056 and
// T-151 are on main this module cannot import that token, so it is found once, lazily, by its description among the providers
// of the application; no gateway, no call (nothing else depends on it, the periodic recheck still ends the socket within ~2.5 min).
// FOLLOW-UP after T-056/T-151 merge: replace the lookup by `@Optional() @Inject(REALTIME)` and pass `ctx` as the hook.
import type { ServerResponse } from 'node:http';
import { Inject, Injectable } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { LOGGER, type Logger } from '../../app/index.ts';
import { afterSuccess } from './http.ts';

/** The hook of T-056: callbacks run after the transaction committed. */
export interface CommitHook {
  afterCommit(callback: () => void): void;
}

interface RealtimeLike {
  sessionEnded(hook: CommitHook, userId: string): void;
}

export const SESSION_EVENTS = Symbol('dozor.auth.session-events');

export interface SessionEvents {
  /** After the answer of this request went out with a 2xx status (so after its COMMIT): the sockets of the person recheck. */
  sessionEnded(response: ServerResponse, userId: string): void;
}

const REALTIME_DESCRIPTION = 'dozor.realtime';

function isRealtime(value: unknown): value is RealtimeLike {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'sessionEnded') === 'function';
}

@Injectable()
export class GatewaySessionEvents implements SessionEvents {
  #realtime: RealtimeLike | null | undefined;

  constructor(
    @Inject(ModulesContainer) private readonly modules: ModulesContainer,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  sessionEnded(response: ServerResponse, userId: string): void {
    const realtime = this.#find();
    if (realtime === null) return;
    // The hook of the gateway is called at once; the work it stages runs after the answer (the COMMIT came before it).
    const hook: CommitHook = { afterCommit: (callback) => afterSuccess(response, callback) };
    try {
      realtime.sessionEnded(hook, userId);
    } catch (error) {
      this.logger.error('auth.session_event_failed', error);
    }
  }

  #find(): RealtimeLike | null {
    if (this.#realtime !== undefined) return this.#realtime;
    let found: RealtimeLike | null = null;
    for (const module of this.modules.values()) {
      for (const [token, wrapper] of module.providers) {
        if (typeof token === 'symbol' && token.description === REALTIME_DESCRIPTION && isRealtime(wrapper.instance)) found = wrapper.instance;
      }
    }
    this.#realtime = found;
    return found;
  }
}
