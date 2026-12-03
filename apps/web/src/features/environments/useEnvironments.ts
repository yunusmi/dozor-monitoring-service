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

export type ServerProblem =
  | { kind: 'conflict'; field: 'name' | 'key' }
  | { kind: 'forbidden' }
  /** The outcome is not known (no answer, 5xx, 408, an unreadable 2xx): the change may already be saved. Never say "not accepted". */
  | { kind: 'unknown' }
  | { kind: 'other' };

const FORBIDDEN_CODES: readonly string[] = ['forbidden', 'env_scope_denied', 'insufficient_scope'];

/** What a failed write means for the form. The code decides, never the message text. */
export function readServerProblem(error: unknown): ServerProblem {
  if (error instanceof ApiError) {
    if (error.code === 'conflict') return { kind: 'conflict', field: error.field === 'key' ? 'key' : 'name' };
    if (FORBIDDEN_CODES.includes(error.code) || error.status === 403) return { kind: 'forbidden' };
    if (error.mayHaveBeenApplied || error.status >= 500 || error.status === 408) return { kind: 'unknown' };
    return { kind: 'other' };
  }
  // a network error, a timeout, a thrown parse error: no definite answer from the server
  return { kind: 'unknown' };
}

type Translate = (key: 'saveFailedTitle' | 'saveFailedText' | 'forbiddenText' | 'maybeSavedTitle' | 'maybeSavedText') => string;

/** The banner for a problem that is not a field error: a refusal, no right, or an outcome nobody knows. */
export function failureText(problem: ServerProblem, t: Translate): { title: string; text: string } {
  if (problem.kind === 'unknown') return { title: t('maybeSavedTitle'), text: t('maybeSavedText') };
  return { title: t('saveFailedTitle'), text: problem.kind === 'forbidden' ? t('forbiddenText') : t('saveFailedText') };
}
