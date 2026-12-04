import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useSession } from '../auth/Session';
import { normalizeCompanies, normalizeHealth } from './normalize';
import { AdminApiError, type AdminApiErrorCode, type CompaniesOverview, type HealthSnapshot, type RegionFilter } from './types';

export const HEALTH_REFRESH_MS = 30_000;

export function errorCode(error: unknown): AdminApiErrorCode {
  return error instanceof AdminApiError ? error.code : 'unavailable';
}

/** A key the server did not accept ends the session; the operator is asked for a key again. */
function useEndSessionOnRejection(query: UseQueryResult): void {
  const { signOut } = useSession();
  const rejected = query.isError && errorCode(query.error) === 'unauthenticated';
  useEffect(() => {
    if (rejected) signOut('rejected');
  }, [rejected, signOut]);
}

export function useHealth(): UseQueryResult<HealthSnapshot> {
  const { api, credential } = useSession();
  const query = useQuery({
    queryKey: ['admin', 'health'],
    enabled: credential !== null,
    refetchInterval: HEALTH_REFRESH_MS,
    queryFn: async ({ signal }) => {
      if (credential === null) throw new AdminApiError('unauthenticated');
      return normalizeHealth(await api.health({ credential, signal }));
    },
  });
  useEndSessionOnRejection(query);
  return query;
}

export function useCompanies(region: RegionFilter): UseQueryResult<CompaniesOverview> {
  const { api, credential } = useSession();
  const query = useQuery({
    queryKey: ['admin', 'companies', region],
    enabled: credential !== null,
    queryFn: async ({ signal }) => {
      if (credential === null) throw new AdminApiError('unauthenticated');
      return normalizeCompanies(await api.companies({ credential, signal }, { region }));
    },
  });
  useEndSessionOnRejection(query);
  return query;
}
