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

/** `check.result` arrives for every check of every region, many times a second: it is applied lazily (see InvalidationBatcher). */
export function isHighVolume(type: string): boolean {
  return type === 'check.result';
}

export interface Invalidation {
  readonly resources: ReadonlySet<string> | 'all';
  readonly envId: string | null;
  /** A high-volume event: wait the long window before refetching. */
  readonly slow?: boolean;
}

export const FAST_WINDOW_MS = 250;
export const SLOW_WINDOW_MS = 3000;

/**
 * Collects invalidations and flushes them together. Two rules keep a busy stream from starving the screen:
 * 1. a refetch that is already running is NOT cancelled (`cancelRefetch: false`); an invalidation that arrives while one runs
 *    would otherwise abort it again and again, and with an API slower than the window nothing would ever complete;
 * 2. instead, when a flush finds a matching fetch in flight, the same queries are invalidated ONCE more when it ends, because that
 *    fetch may have read the data before the event.
 */
export class InvalidationBatcher {
  private readonly pending = new Map<string, Set<string> | 'all'>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dueAt = 0;
  private disposed = false;

  constructor(
    private readonly client: QueryClient,
    private readonly orgId: string,
    private readonly windowMs = FAST_WINDOW_MS,
    private readonly slowWindowMs = SLOW_WINDOW_MS,
  ) {}

  add(inv: Invalidation): void {
    if (this.disposed) return;
    const envKey = inv.envId ?? '';
    const current = this.pending.get(envKey);
    if (current === 'all' || inv.resources === 'all') this.pending.set(envKey, 'all');
    else this.pending.set(envKey, new Set([...(current ?? []), ...inv.resources]));
    const delay = inv.slow === true ? this.slowWindowMs : this.windowMs;
    const due = Date.now() + delay;
    if (this.timer === undefined || due < this.dueAt) {
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.dueAt = due;
      this.timer = setTimeout(() => { this.flush(); }, delay);
    }
  }

  flush(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const batch = [...this.pending];
    this.pending.clear();
    for (const [envKey, resources] of batch) {
      const envId = envKey === '' ? null : envKey;
      const filters = { predicate: (q: { queryKey: readonly unknown[] }) => matchesKey(q.queryKey, this.orgId, envId, resources) };
      const busy = this.client.isFetching(filters) > 0;
      const done = this.client.invalidateQueries(filters, { cancelRefetch: false });
      if (busy) {
        void done.then(() => {
          if (!this.disposed) void this.client.invalidateQueries(filters, { cancelRefetch: false });
        });
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
  }
}
