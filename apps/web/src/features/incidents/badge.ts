import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { isAbort, isApiError, queryKey, useApi, useSession } from '../../app/public';

// The badge lives in feature.ts, which is loaded at start and must stay light: no contracts, no zod here. It reads only the length of the
// `items` of `GET /incidents?status=` for the two open statuses (source.ts, item 1) and shows nothing for anything it cannot read.
// TODO(T-055, Q-46): a count endpoint is only ASSUMED (`GET /incidents/count?status=` or a `total` in the page). Nothing is invented here:
// when T-055 settles it, replace the two page reads below with one exact count and drop `more` / the lower bound.
const OPEN_STATUSES = ['triggered', 'acknowledged'] as const;
const LIMIT = 200;
const POLL_MS = 30_000;

export interface BadgePage {
  readonly count: number;
  /** A next cursor exists: there are more than `count`. */
  readonly more: boolean;
}

export function readBadgePage(raw: unknown): BadgePage {
  if (typeof raw !== 'object' || raw === null || !('items' in raw) || !Array.isArray(raw.items)) throw new TypeError('incidents: the answer has no items');
  const cursor = 'next_cursor' in raw ? raw.next_cursor : null;
  return { count: (raw.items as unknown[]).length, more: typeof cursor === 'string' && cursor !== '' };
}

/** Number of open incidents of the current environment; undefined while unknown, on an error and at 0 (a quiet product shows nothing). */
export function useOpenBadge(): number | undefined {
  const api = useApi();
  const { company, environment } = useSession();
  const orgId = company?.id ?? '';
  const envId = environment?.id ?? null;
  const scope = useMemo(() => ({ orgId, envId }), [orgId, envId]);
  const result = useQuery({
    queryKey: queryKey(scope, 'incidents', 'badge'),
    queryFn: async ({ signal }) => {
      // demo data: the open incidents of the demo's one fake (the list shows the same); a production build drops this branch and the import
      if (import.meta.env.DOZOR_DEMO_DATA) {
        const demo = await (await import('./useSource')).loadDemoIncidents();
        return (await demo.list({ view: 'open', envId, assignee: null, from: null, cursor: null, signal })).items.length;
      }
      const counts = await Promise.all(
        OPEN_STATUSES.map((status) => api.request({ path: '/incidents', query: { status, limit: LIMIT, ...(envId === null ? {} : { env: envId }) }, signal, parse: readBadgePage })),
      );
      // a lower bound when a page was full: the shell's badge takes a number only, so "200+" is shown as 200 (source.ts, item 10)
      return counts.reduce((a, b) => a + b.count, 0);
    },
    enabled: orgId !== '',
    refetchInterval: POLL_MS,
    retry: (count, error) => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1,
  });
  const count = result.data ?? 0;
  return count > 0 ? count : undefined;
}
