// What the foundation knows about one request while it runs. Kept beside the request object, never on it (a handler that spreads
// the request cannot copy it, and nothing of it is serialised).
import { randomUUID } from 'node:crypto';
import type { Principal } from './auth.ts';
import type { RequestContext } from './context.ts';
import type { RouteDefinition } from './route.ts';

export interface RequestState {
  readonly requestId: string;
  readonly startedAt: number;
  route?: RouteDefinition;
  principal?: Principal;
  context?: RequestContext;
}

const states = new WeakMap<object, RequestState>();

export function stateOf(request: object): RequestState {
  let state = states.get(request);
  if (state === undefined) {
    state = { requestId: randomUUID(), startedAt: performance.now() };
    states.set(request, state);
  }
  return state;
}
