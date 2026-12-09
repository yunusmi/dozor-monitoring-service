import { useQuery } from '@tanstack/react-query';
import { queryKey } from '../../app/public';
import type { IncidentRecord } from './contract';
import { POLL_MS, type IncidentsSource } from './source';
import { retryOnce, useIncidentScope } from './useIncidents';

// The data around an incident on A2 (source.ts, items 13 and 14). Each has its own key under the resource a live event of that kind
// refreshes (`services`, `checks`), and is re-read while the incident is open (the same fallback as the incident itself).

const open = (incident: Pick<IncidentRecord, 'status'>): boolean => incident.status !== 'resolved';

/** The dependency graph of the incident's environment; off when the incident has no service. */
export function useIncidentGraph(source: IncidentsSource, incident: Pick<IncidentRecord, 'env_id' | 'root_service_id' | 'status'>) {
  const scope = useIncidentScope();
  return useQuery({
    queryKey: queryKey(scope, 'services', 'incident-graph', incident.env_id),
    queryFn: ({ signal }) => source.graph(incident.env_id, signal),
    enabled: incident.root_service_id !== null,
    refetchInterval: open(incident) ? POLL_MS : false,
    retry: retryOnce,
  });
}

/** The time a resolved incident's window ends at; a time that does not parse is not sent (the window then ends now). */
export function windowEnd(resolvedAt: string | null): string | null {
  if (resolvedAt === null) return null;
  const at = Date.parse(resolvedAt);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

/** The newest raw results of the failing check in the incident's environment; off when the incident has no check. */
export function useLastResults(source: IncidentsSource, incident: Pick<IncidentRecord, 'env_id' | 'root_check_id' | 'status' | 'resolved_at'>) {
  const scope = useIncidentScope();
  const checkId = incident.root_check_id;
  const to = windowEnd(incident.resolved_at);
  return useQuery({
    queryKey: queryKey(scope, 'checks', 'incident-last-error', checkId ?? 'none', incident.env_id, to ?? 'now'),
    queryFn: ({ signal }) => source.results({ checkId: checkId ?? '', envId: incident.env_id, to, signal }),
    enabled: checkId !== null,
    refetchInterval: open(incident) ? POLL_MS : false,
    retry: retryOnce,
  });
}
