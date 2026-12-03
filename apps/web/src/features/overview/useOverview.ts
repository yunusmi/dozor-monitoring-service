import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { isApiError, queryKey, useSession } from '../../app/public';
import type { OverviewSource } from './source';

/**
 * The snapshot of the overview for the current environment, kept fresh by `source.subscribe` (a poll or, later, pushed events):
 * a tick (not after a definite 4xx without data) invalidates the query, so a failing refresh keeps the last data and flags the error (the page says "as of HH:MM").
 */
export function useOverview(source: OverviewSource) {
  const client = useQueryClient();
  const { company, environment } = useSession();
  const envId = environment?.id ?? null;
  const key = queryKey({ orgId: company?.id ?? '', envId }, 'overview', 'snapshot');
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => source.load({ envId }, signal),
  });
  const keyText = JSON.stringify(key);
  useEffect(() => source.subscribe(() => {
    // no data and a definite refusal (4xx): a poll would only repeat it; the retry button is the way out
    const state = client.getQueryState(key);
    if (state?.data === undefined && isApiError(state?.error) && state.error.status >= 400 && state.error.status < 500) return;
    void client.invalidateQueries({ queryKey: key });
  }),
    // `key` is rebuilt every render; its content is `keyText`
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [source, client, keyText]);
  return query;
}
