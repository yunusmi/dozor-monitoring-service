import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useSession } from '../auth/Session';
import { normalizeCompanies, normalizeHealth, normalizeOpenFlags, normalizeSignups } from './normalize';
import { AdminApiError, PAGE_SIZE, type AdminApiErrorCode, type FlagTarget, type HealthSnapshot, type OpenFlags, type PlatformTotals, type RegionFilter } from './types';

export const HEALTH_REFRESH_MS = 30_000;

export function errorCode(error: unknown): AdminApiErrorCode {
  return error instanceof AdminApiError ? error.code : 'unavailable';
}

/** A key the server did not accept ends the session; the operator is asked for a key again. */
function useEndSessionOnRejection(result: { readonly isError: boolean; readonly error: unknown }): void {
  const { signOut } = useSession();
  const rejected = result.isError && errorCode(result.error) === 'unauthenticated';
  useEffect(() => {
    if (rejected) signOut('rejected');
  }, [rejected, signOut]);
}

/** The signed-in credential for a query function; a query never runs without one (`enabled`), this is the second line. */
function need(credential: string | null): string {
  if (credential === null) throw new AdminApiError('unauthenticated');
  return credential;
}

/**
 * The cursor of the next page, or undefined when there is none. A cursor the panel has already asked with is not followed again: a
 * server that answers the same cursor forever would otherwise make "more" loop over the same rows.
 */
export function nextCursor(last: { readonly nextCursor: string | null }, asked: readonly (string | null)[]): string | undefined {
  if (last.nextCursor === null || asked.includes(last.nextCursor)) return undefined;
  return last.nextCursor;
}

export function useHealth(): UseQueryResult<HealthSnapshot> {
  const { api, credential } = useSession();
  const query = useQuery({
    queryKey: ['admin', 'health'],
    enabled: credential !== null,
    refetchInterval: HEALTH_REFRESH_MS,
    queryFn: async ({ signal }) => normalizeHealth(await api.health({ credential: need(credential), signal })),
  });
  useEndSessionOnRejection(query);
  return query;
}

/** Companies of a region, page by page (GET /companies; `next_cursor`). */
export function useCompanies(region: RegionFilter) {
  const { api, credential } = useSession();
  const query = useInfiniteQuery({
    queryKey: ['admin', 'companies', region],
    enabled: credential !== null,
    initialPageParam: null as string | null,
    queryFn: async ({ signal, pageParam }) =>
      normalizeCompanies(await api.companies({ credential: need(credential), signal }, { region, cursor: pageParam, limit: PAGE_SIZE })),
    getNextPageParam: (last, _pages, _param, asked) => nextCursor(last, asked),
  });
  useEndSessionOnRejection(query);
  return query;
}

/**
 * The platform totals (load per region, deliveries): the server gives them only with a page of companies, so the smallest page is
 * asked for. They do not depend on the region filter.
 */
export function useTotals(): UseQueryResult<PlatformTotals> {
  const { api, credential } = useSession();
  const query = useQuery({
    queryKey: ['admin', 'totals'],
    enabled: credential !== null,
    // The page is read in full (a malformed one is an error), though only the totals are shown.
    queryFn: async ({ signal }) => normalizeCompanies(await api.companies({ credential: need(credential), signal }, { region: 'all', limit: 1 })).totals,
  });
  useEndSessionOnRejection(query);
  return query;
}

export function useSignups() {
  const { api, credential } = useSession();
  const query = useInfiniteQuery({
    queryKey: ['admin', 'signups'],
    enabled: credential !== null,
    initialPageParam: null as string | null,
    queryFn: async ({ signal, pageParam }) => normalizeSignups(await api.signups({ credential: need(credential), signal }, { cursor: pageParam, limit: PAGE_SIZE })),
    getNextPageParam: (last, _pages, _param, asked) => nextCursor(last, asked),
  });
  useEndSessionOnRejection(query);
  return query;
}

export function useOpenFlags(): UseQueryResult<OpenFlags> {
  const { api, credential } = useSession();
  const query = useQuery({
    queryKey: ['admin', 'flags'],
    enabled: credential !== null,
    queryFn: async ({ signal }) => normalizeOpenFlags(await api.abuseFlags({ credential: need(credential), signal })),
  });
  useEndSessionOnRejection(query);
  return query;
}

export type FlagAction = 'set' | 'clear';
export interface FlagChange {
  readonly action: FlagAction;
  readonly target: FlagTarget;
}

/**
 * Opens or clears a stored abuse flag. The server audits it; the panel only asks after the operator confirmed. Whatever the outcome
 * (a failure may still have been applied), the lists that show flags are read again.
 */
export function useFlagChange() {
  const { api, credential } = useSession();
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: async ({ action, target }: FlagChange): Promise<void> => {
      const request = { credential: need(credential) };
      if (action === 'set') await api.setFlag(request, target);
      else await api.clearFlag(request, target);
    },
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['admin', 'flags'] }),
        client.invalidateQueries({ queryKey: ['admin', 'companies'] }),
      ]);
    },
  });
  useEndSessionOnRejection(mutation);
  return mutation;
}
