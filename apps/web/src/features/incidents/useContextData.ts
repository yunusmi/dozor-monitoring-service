import { useQuery } from '@tanstack/react-query';
import { isApiError, queryKey, useSession } from '../../app/public';
import { denialText } from '../checks/model';
import { lastFailure } from './chain';
import { useClock } from './clock';
import type { CheckKindValue, IncidentRecord, ResultPoint, ServiceGraphData } from './contract';
import { POLL_MS, type IncidentsSource } from './source';
import { cleanForDisplay } from './text';
import { retryOnce, useIncidentScope } from './useIncidents';

// The data around an incident on A2 (source.ts, items 13-15).
//  - Each query has its OWN resource name (not `services`/`checks`): `check.result` arrives many times a second and would re-read the
//    graph and 100 results each time. The graph is kept a few minutes; the results of an open incident are re-read on the incident's own
//    fallback period; the window of a resolved incident is fixed, so its results are read once.
//  - A 403 is an answer, not a failure: it is kept as DENIED and never goes stale (no retry, no polling, no re-read on the next mount).
//  - A member limited to some environments gets 403 env_scope_denied from the company-wide graph and members: those are not asked at all.

/** The part of a query result the cards read: data, a failure, and a way to ask again. */
export interface Loaded<T> {
  readonly data: T | undefined;
  readonly isError: boolean;
  readonly refetch: () => unknown;
}

/** The server refused (403): the data is not for this member. Final; shown as a placeholder without a retry. */
export const DENIED = 'denied';
export type Denied = typeof DENIED;

export const isForbidden = (error: unknown): boolean => isApiError(error) && error.status === 403;

/** Reads, keeping a 403 as DENIED; any other failure is thrown on. */
export async function orDenied<T>(read: () => Promise<T>): Promise<T | Denied> {
  try {
    return await read();
  } catch (error) {
    if (isForbidden(error)) return DENIED;
    throw error;
  }
}

/** The signed-in member sees only some environments (the session says so); no company means nothing is asked anyway. */
export function useLimitedScope(): boolean {
  const { company } = useSession();
  return company !== null && company.unrestrictedScope !== true;
}

/** A staleTime that keeps DENIED for good and anything else for `ms`. */
export const staleUnlessDenied = (ms: number) => (query: { readonly state: { readonly data: unknown } }): number =>
  (query.state.data === DENIED ? Number.POSITIVE_INFINITY : ms);

const noop = (): undefined => undefined;
/** What a card gets for data a limited member is never asked for. */
const deniedHere: Loaded<Denied> = { data: DENIED, isError: false, refetch: noop };

/** How long the graph of an environment is kept: it changes when somebody edits the dependencies, rarely during an incident. */
export const GRAPH_STALE_MS = 5 * 60_000;

/** The dependency graph of the incident's environment; off when the incident has no service, and for a limited member (DENIED). */
export function useIncidentGraph(source: IncidentsSource, incident: Pick<IncidentRecord, 'env_id' | 'root_service_id'>): Loaded<ServiceGraphData | Denied> {
  const scope = useIncidentScope();
  const limited = useLimitedScope();
  const query = useQuery({
    queryKey: queryKey(scope, 'incident-graph', incident.env_id),
    queryFn: ({ signal }) => orDenied(() => source.graph(incident.env_id, signal)),
    enabled: incident.root_service_id !== null && !limited,
    staleTime: staleUnlessDenied(GRAPH_STALE_MS),
    retry: retryOnce,
  });
  if (limited) return deniedHere;
  return { data: query.data, isError: query.isError, refetch: query.refetch };
}

/** The longest window of raw results the server keeps and serves in one request. */
export const RESULTS_SPAN_MS = 30 * 86_400_000;

export interface ResultsWindow {
  /** null: not sent (the server's default window ending at `to`). */
  readonly from: string | null;
  /** null: not sent (now). */
  readonly to: string | null;
}

/**
 * Without `to` the server ends the window at ITS now, later than the client's (the request takes time, the clocks differ): an open
 * window is kept this much shorter than 30 days, so the span the server sees never exceeds what it serves (it refuses that with 400).
 */
export const OPEN_WINDOW_MARGIN_MS = 60 * 60_000;

/**
 * The window of the last error: from the start of the incident (at most 30 days back) up to its resolution, or up to `now` while open
 * (then at most 30 days less OPEN_WINDOW_MARGIN_MS back). A time that does not parse is not sent. `from` is never at or after the end
 * (the server refuses that window).
 */
export function resultsWindow(startedAt: string, resolvedAt: string | null, now: number): ResultsWindow {
  const resolved = resolvedAt === null ? Number.NaN : Date.parse(resolvedAt);
  const to = Number.isNaN(resolved) ? null : new Date(resolved).toISOString();
  const end = Number.isNaN(resolved) ? now : resolved;
  const span = to === null ? RESULTS_SPAN_MS - OPEN_WINDOW_MARGIN_MS : RESULTS_SPAN_MS;
  const started = Date.parse(startedAt);
  const from = Number.isNaN(started) ? end - span : Math.max(started, end - span);
  return { from: Number.isFinite(from) && from < end ? new Date(from).toISOString() : null, to };
}

/**
 * How the results of an incident are kept: while open they go stale and are re-read on the incident's fallback period; a resolved
 * incident's window is fixed, so they never go stale. DENIED (a 403) is never polled.
 */
export function resultsRefresh(open: boolean): { readonly staleTime: number; readonly poll: (data: unknown) => number | false } {
  return {
    // DENIED is kept for good by staleUnlessDenied where this is used
    staleTime: open ? POLL_MS : Number.POSITIVE_INFINITY,
    poll: (data) => (open && data !== DENIED ? POLL_MS : false),
  };
}

/** The newest raw results of the failing check in the incident's window; off when the incident has no check. */
export function useLastResults(
  source: IncidentsSource,
  incident: Pick<IncidentRecord, 'env_id' | 'root_check_id' | 'status' | 'started_at' | 'resolved_at'>,
): Loaded<readonly ResultPoint[] | Denied> {
  const scope = useIncidentScope();
  const clock = useClock();
  const checkId = incident.root_check_id;
  const open = incident.status !== 'resolved';
  const refresh = resultsRefresh(open);
  // the end is part of the key; while open it is "now", taken when the request is made
  const fixedEnd = open ? null : resultsWindow(incident.started_at, incident.resolved_at, clock.now()).to;
  const query = useQuery({
    queryKey: queryKey(scope, 'incident-last-error', checkId ?? 'none', incident.env_id, incident.started_at, fixedEnd ?? 'now'),
    queryFn: ({ signal }) => {
      const window = resultsWindow(incident.started_at, open ? null : incident.resolved_at, clock.now());
      return orDenied(() => source.results({ checkId: checkId ?? '', envId: incident.env_id, from: window.from, to: window.to, signal }));
    },
    enabled: checkId !== null,
    staleTime: staleUnlessDenied(refresh.staleTime),
    refetchInterval: (q) => refresh.poll(q.state.data),
    retry: retryOnce,
  });
  return { data: query.data, isError: query.isError, refetch: query.refetch };
}

/** The error text of a result as the last-error card shows it: no control characters, at most 1000 characters, trimmed; '' for none. */
export function shownError(point: Pick<ResultPoint, 'error'>): string {
  return point.error === null ? '' : cleanForDisplay(point.error, 1000).trim();
}

/**
 * T-432: is the last failure of these results a denial (`auth_failed`, `forbidden`, with or without params)? Only then its words need
 * the check's kind. Whether a text is a denial does not depend on the kind (only its words do), so any kind answers it.
 */
export function lastErrorIsDenial(results: readonly ResultPoint[] | Denied | undefined): boolean {
  if (results === undefined || results === DENIED) return false;
  const point = lastFailure(results);
  return point !== null && denialText(shownError(point), 'http') !== null;
}

/**
 * T-432: the kind of the incident's check, read ONLY while the last error is a denial (no request otherwise). A check's kind never
 * changes, so it is read once and kept. null (the card shows the raw error): not needed, not loaded yet, a 403, a failure, a kind this
 * client does not know, or a source that cannot read it.
 */
export function useRootCheckKind(
  source: IncidentsSource,
  incident: Pick<IncidentRecord, 'root_check_id'>,
  results: Loaded<readonly ResultPoint[] | Denied>,
): CheckKindValue | null {
  const scope = useIncidentScope();
  const checkId = incident.root_check_id;
  const needed = checkId !== null && source.checkKind !== undefined && lastErrorIsDenial(results.data);
  const query = useQuery({
    queryKey: queryKey(scope, 'incident-check-kind', checkId ?? 'none'),
    queryFn: ({ signal }) => orDenied(() => (source.checkKind === undefined || checkId === null ? Promise.resolve(null) : source.checkKind(checkId, signal))),
    enabled: needed,
    staleTime: Number.POSITIVE_INFINITY,
    retry: retryOnce,
  });
  return needed && query.data !== undefined && query.data !== DENIED ? query.data : null;
}
