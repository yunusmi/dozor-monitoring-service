import type { QueryClient } from '@tanstack/react-query';
import { matchesKey } from './keys';

/** Which query resources a server event makes stale. An unknown event type maps to nothing (it is ignored upstream). */
const RESOURCES_BY_EVENT: Readonly<Record<string, readonly string[]>> = {
  'check.result': ['checks', 'services', 'overview'],
  'service.state': ['services', 'overview'],
  'incident.opened': ['incidents', 'overview', 'oncall'],
  'incident.updated': ['incidents', 'overview'],
  'incident.acked': ['incidents', 'overview'],
  'incident.escalated': ['incidents', 'overview', 'oncall'],
  'incident.resolved': ['incidents', 'overview', 'services'],
  'incident.event': ['incidents'],
  'agent.status': ['agents', 'services', 'overview'],
  'schedule.changed': ['schedules', 'oncall'],
};

export function resourcesForEvent(type: string): readonly string[] {
  return RESOURCES_BY_EVENT[type] ?? [];
}

export type Invalidation = { readonly resources: ReadonlySet<string> | 'all'; readonly envId: string | null };

/**
 * Collects invalidations and flushes them together: `check.result` arrives for every check of every region, and one refetch
 * per resource per window is enough. The flush is trailing, so the last event of a burst is never lost.
 */
export class InvalidationBatcher {
  private readonly pending = new Map<string, Set<string> | 'all'>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly client: QueryClient,
    private readonly orgId: string,
    private readonly windowMs = 250,
  ) {}

  add(inv: Invalidation): void {
    const envKey = inv.envId ?? '';
    const current = this.pending.get(envKey);
    if (current === 'all' || inv.resources === 'all') this.pending.set(envKey, 'all');
    else this.pending.set(envKey, new Set([...(current ?? []), ...inv.resources]));
    this.timer ??= setTimeout(() => { this.flush(); }, this.windowMs);
  }

  flush(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const batch = [...this.pending];
    this.pending.clear();
    for (const [envKey, resources] of batch) {
      const envId = envKey === '' ? null : envKey;
      void this.client.invalidateQueries({
        predicate: (q) => matchesKey(q.queryKey, this.orgId, envId, resources),
      });
    }
  }

  dispose(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
  }
}
