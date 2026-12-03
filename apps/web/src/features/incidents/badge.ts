import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { isAbort, isApiError, queryKey, useApi, useSession } from '../../app/public';

// The badge lives in feature.ts, which is loaded at start and must stay light: no contracts, no zod here. It reads only the length of the
// `items` of `GET /incidents?status=` for the two open statuses (source.ts, item 1) and shows nothing for anything it cannot read.
const OPEN_STATUSES = ['triggered', 'acknowledged'] as const;
const LIMIT = 200;
const POLL_MS = 30_000;
/** Demo mode has no API; the demo page itself shows the fake list. */
const DEMO = import.meta.env.DEV && import.meta.env.MODE === 'demo';

function countItems(raw: unknown): number {
  if (typeof raw !== 'object' || raw === null || !('items' in raw) || !Array.isArray(raw.items)) throw new TypeError('incidents: the answer has no items');
  return (raw.items as unknown[]).length;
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
      const counts = await Promise.all(
        OPEN_STATUSES.map((status) => api.request({ path: '/incidents', query: { status, limit: LIMIT, ...(envId === null ? {} : { env: envId }) }, signal, parse: countItems })),
      );
      return counts.reduce((a, b) => a + b, 0);
    },
    enabled: !DEMO && orgId !== '',
    refetchInterval: POLL_MS,
    retry: (count, error) => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1,
  });
  const count = result.data ?? 0;
  return count > 0 ? count : undefined;
}
