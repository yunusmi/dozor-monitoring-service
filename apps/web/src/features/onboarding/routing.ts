import { MAX_ROUTES } from './contract';
import type { AlertingSource, RouteEntry } from '../alerting/source';

/**
 * T-368 (owner answer to the T-244 question): a channel added in step 4 gets critical incidents by default. The contract has no
 * per-channel route call, only the whole matrix (`GET /routes`, `PUT /routes` replaces it, admin), so the wizard reads the matrix,
 * appends the pair `critical` x the new channel and writes it back. Every row it read is written back as it came (also rows of
 * channels or events this client does not know). Which other events go to the channel stays a setting of «Уведомления».
 */
export const DEFAULT_NEW_CHANNEL_EVENT = 'critical';

export type CriticalRoutePlan =
  | { readonly kind: 'present' }
  | { readonly kind: 'full' }
  | { readonly kind: 'add'; readonly routes: readonly RouteEntry[] };

/** What to write so that `channelId` gets critical incidents: nothing when it already does, `full` when the matrix is at the contract limit. */
export function planCriticalRoute(routes: readonly RouteEntry[], channelId: string): CriticalRoutePlan {
  if (routes.some((r) => r.event === DEFAULT_NEW_CHANNEL_EVENT && r.channelId === channelId)) return { kind: 'present' };
  if (routes.length >= MAX_ROUTES) return { kind: 'full' };
  return { kind: 'add', routes: [...routes, { event: DEFAULT_NEW_CHANNEL_EVENT, channelId }] };
}

/** The matrix is at the contract limit: one more pair would be refused, so nothing is sent. */
export class RoutesFull extends Error {
  constructor() {
    super('routes: the matrix is at the contract limit');
    this.name = 'RoutesFull';
  }
}

/** Reads the matrix and adds the critical pair of the channel; answers the matrix as the server now holds it. */
export async function routeCriticalTo(source: Pick<AlertingSource, 'getRoutes' | 'putRoutes'>, channelId: string): Promise<readonly RouteEntry[]> {
  const current = await source.getRoutes(new AbortController().signal);
  const plan = planCriticalRoute(current, channelId);
  if (plan.kind === 'present') return current;
  if (plan.kind === 'full') throw new RoutesFull();
  return source.putRoutes(plan.routes);
}
