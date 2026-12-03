import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { isAbort, isApiError, queryKey, useSession } from '../../app/public';
import type { OverviewSource } from './source';

/**
 * The snapshot of the overview for the current environment, kept fresh by `source.subscribe` (a poll or, later, pushed events):
 * a tick invalidates the query, so a failing refresh keeps the last data and flags the error (the page says "as of HH:MM").
 */
export function useOverview(source: OverviewSource) {
  const client = useQueryClient();
  const { company, environment } = useSession();
  const envId = environment?.id ?? null;
  const key = queryKey({ orgId: company?.id ?? '', envId }, 'overview', 'snapshot');
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => source.load({ envId }, signal),
    // a refusal (4xx) is final; a flaky network or a 5xx is worth one more try
    retry: (count, error) => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1,
  });
  const keyText = JSON.stringify(key);
  useEffect(() => source.subscribe(() => { void client.invalidateQueries({ queryKey: key }); }),
    // `key` is rebuilt every render; its content is `keyText`
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [source, client, keyText]);
  return query;
}
