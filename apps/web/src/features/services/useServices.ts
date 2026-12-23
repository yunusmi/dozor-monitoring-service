import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { ApiError, isAbort, isApiError, queryKey, useSession } from '../../app/public';
import { collectHistory, type HistoryBatch } from './logic';
import type { CheckRow, ServiceRow, ServicesSource } from './source';

/** A refusal (4xx) is final; only a flaky network or a 5xx is worth one more try. An abort is not a failure. */
export const retryOnce = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

/** No right: the codes the API refuses with for a role or a scope (env_scope_denied: an environment outside the member's scope), or any 403. */
export const FORBIDDEN_CODES: readonly string[] = ['forbidden', 'env_scope_denied', 'insufficient_scope'];
export const isForbidden = (error: unknown): boolean => isApiError(error) && (error.status === 403 || FORBIDDEN_CODES.includes(error.code));

/** The scope of services: `['dozor', org, env | 'all', 'services', ...]`. A list of one environment carries its id, so a switch of the environment refetches. */
export function useServicesScope(envId: string | null) {
  const { company } = useSession();
  const orgId = company?.id ?? '';
  return useMemo(() => ({ orgId, envId }), [orgId, envId]);
}

export function useServiceList(source: ServicesSource, envId: string | null, enabled = true) {
  const scope = useServicesScope(envId);
  return useQuery({
    queryKey: queryKey(scope, 'services', 'list'),
    queryFn: ({ signal }): Promise<readonly ServiceRow[]> => source.list(envId, signal),
    enabled,
    retry: retryOnce,
  });
}

/** Every service the member may see, in no environment filter (names for dependencies and the uniqueness check). */
export function useAllServices(source: ServicesSource, enabled = true) {
  const scope = useServicesScope(null);
  return useQuery({
    queryKey: queryKey(scope, 'services', 'list'),
    queryFn: ({ signal }): Promise<readonly ServiceRow[]> => source.list(null, signal),
    enabled,
    retry: retryOnce,
  });
}

export function useService(source: ServicesSource, id: string, envId: string | null) {
  const scope = useServicesScope(envId);
  return useQuery({
    queryKey: queryKey(scope, 'services', 'one', id),
    queryFn: ({ signal }): Promise<ServiceRow> => source.get(id, signal),
    retry: retryOnce,
  });
}

export function useCheckList(source: ServicesSource, id: string, envId: string | null, enabled: boolean) {
  const scope = useServicesScope(envId);
  return useQuery({
    queryKey: queryKey(scope, 'checks', 'list', id),
    queryFn: ({ signal }): Promise<readonly CheckRow[]> => source.checks(id, envId, signal),
    enabled,
    retry: retryOnce,
  });
}

const FIRST_PAGE: string | null = null;

/**
 * The query resource of the history: its own, not `services`. Server events invalidate `services` on every `check.result` (app/api/
 * invalidation.ts), and a refetch of an infinite query reads every loaded batch again (up to `HISTORY_BATCH.maxRequests` each) from an
 * endpoint that is costly until T-349 adds its indexes. No event names this resource: the history is read again when it is older
 * than `HISTORY_STALE_MS` and the tab is opened or the window regains focus, by the retry of an error, and after a change made here
 * (`useRefreshServices`, a deploy marked in K5, a check saved or deleted in K1), which is rare.
 */
export const HISTORY_RESOURCE = 'service-history';
export const HISTORY_STALE_MS = 60_000;

/** K6: the history in batches (see `collectHistory`); "show more" is `fetchNextPage`, the window and the day cells come with the first batch. */
export function useHistory(source: ServicesSource, id: string, envId: string | null, enabled: boolean) {
  const scope = useServicesScope(envId);
  return useInfiniteQuery({
    queryKey: queryKey(scope, HISTORY_RESOURCE, id),
    staleTime: HISTORY_STALE_MS,
    queryFn: ({ signal, pageParam }): Promise<HistoryBatch> => collectHistory((cursor, s) => source.history(id, envId, cursor, s), pageParam, signal),
    initialPageParam: FIRST_PAGE,
    getNextPageParam: (last: HistoryBatch): string | undefined => last.next ?? undefined,
    enabled,
    retry: retryOnce,
  });
}

const REFRESHED: readonly unknown[] = ['services', 'checks', HISTORY_RESOURCE];

/**
 * Refreshes every services query of the company (all environments), its checks and the history of its services: a change to one
 * service or check shows in every list that holds it and in the timeline of K6.
 */
export function useRefreshServices(): () => Promise<void> {
  const client = useQueryClient();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  return useCallback(
    () => client.invalidateQueries({ predicate: (q) => q.queryKey[0] === 'dozor' && q.queryKey[1] === orgId && REFRESHED.includes(q.queryKey[3]) }),
    [client, orgId],
  );
}

const isServiceList = (key: readonly unknown[], orgId: string): boolean => key[0] === 'dozor' && key[1] === orgId && key[3] === 'services' && key[4] === 'list';

/**
 * The lists of services of the company (every environment) after a delete of one service: `drop` takes it out of what is cached at
 * once, so a list shown before the next read never offers a link to it; `reread` reads the lists again. Neither touches the screen
 * of the service itself, which would answer 404 under its open dialog.
 */
export function useServiceLists(): { drop: (id: string) => Promise<void>; reread: () => Promise<void> } {
  const client = useQueryClient();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  return useMemo(
    () => ({
      drop: async (id: string): Promise<void> => {
        const predicate = (q: { queryKey: readonly unknown[] }): boolean => isServiceList(q.queryKey, orgId);
        // a read already under way, started before the delete, would put the service back when it lands
        await client.cancelQueries({ predicate });
        client.setQueriesData<readonly ServiceRow[]>({ predicate }, (rows) => rows?.filter((r) => r.id !== id));
      },
      reread: () => client.invalidateQueries({ predicate: (q) => isServiceList(q.queryKey, orgId) }),
    }),
    [client, orgId],
  );
}

export type ServerProblem =
  | { kind: 'conflict'; field: 'name' }
  | { kind: 'forbidden' }
  /** The outcome is not known (no answer, 5xx, 408, an unreadable 2xx): the change may already be saved. Never say "not accepted". */
  | { kind: 'unknown' }
  | { kind: 'other' };

const UNKNOWN_CODES: readonly string[] = ['idempotency_conflict', 'idempotency_in_progress'];

/** What a failed write means for the form. The code decides, never the message text. */
export function readServerProblem(error: unknown): ServerProblem {
  if (error instanceof ApiError) {
    // a conflict is a field error only when the server names the field: the API names it by its dotted path (`body.name`, T-167),
    // the bare `name` is read too
    if (error.code === 'conflict') return error.field === 'body.name' || error.field === 'name' ? { kind: 'conflict', field: 'name' } : { kind: 'other' };
    // the same key was used for another body, or the first attempt is still running: an earlier attempt may already be saved
    if (UNKNOWN_CODES.includes(error.code)) return { kind: 'unknown' };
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
