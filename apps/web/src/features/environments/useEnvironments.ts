import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { ApiError, isAbort, queryKey, useSession } from '../../app/public';
import type { EnvironmentRow, EnvironmentsSource } from './source';

/** `['dozor', org, 'all', 'environments', ...]`: environments belong to the company, not to one environment. */
export function useEnvironmentsScope() {
  const { company } = useSession();
  const orgId = company?.id ?? '';
  return useMemo(() => ({ orgId, envId: null }), [orgId]);
}

export function useEnvironmentList(source: EnvironmentsSource) {
  const { company } = useSession();
  const scope = useEnvironmentsScope();
  const result = useQuery({
    queryKey: queryKey(scope, 'environments', 'list'),
    queryFn: ({ signal }) => source.list(signal),
    // an abort is not a failure; anything else is shown with a retry
    retry: (count, error) => !isAbort(error) && count < 1,
  });
  const limited = company?.unrestrictedScope !== true;
  const allowedIds = useMemo(() => new Set((company?.environments ?? []).map((e) => e.id)), [company?.environments]);
  // the server already applies env_scope (Q-51); a limited member also never sees a row outside the session's own list (fails closed)
  const rows = useMemo<readonly EnvironmentRow[]>(() => {
    const data = result.data ?? [];
    return limited ? data.filter((r) => allowedIds.has(r.id)) : data;
  }, [result.data, limited, allowedIds]);
  return { result, rows, all: result.data ?? [], limited };
}

export function useRefreshEnvironments(): () => Promise<void> {
  const client = useQueryClient();
  const scope = useEnvironmentsScope();
  return useCallback(() => client.invalidateQueries({ queryKey: queryKey(scope, 'environments') }), [client, scope]);
}

export type ServerProblem = { kind: 'conflict'; field: 'name' | 'key' } | { kind: 'forbidden' } | { kind: 'other' };

/** What a failed write means for the form. The code decides, never the message text. */
export function readServerProblem(error: unknown): ServerProblem {
  if (error instanceof ApiError) {
    if (error.code === 'conflict') return { kind: 'conflict', field: error.field === 'key' ? 'key' : 'name' };
    if (error.code === 'forbidden' || error.status === 403) return { kind: 'forbidden' };
  }
  return { kind: 'other' };
}
