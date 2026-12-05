import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, isAbort, queryKey, useSession } from '../../app/public';
import type { IncidentDetailRecord, IncidentRecord } from './contract';
import { POLL_MS, type IncidentsSource, type ListView } from './source';

/** `['dozor', org, env | 'all', 'incidents', ...]`: the app's WebSocket handler invalidates exactly this prefix on incident.* events. */
export function useIncidentScope() {
  const { company, environment } = useSession();
  const orgId = company?.id ?? '';
  const envId = environment?.id ?? null;
  return useMemo(() => ({ orgId, envId }), [orgId, envId]);
}

/** A refusal (4xx) is final, an abort is not a failure; a flaky network or a 5xx gets one more try. */
export function retryOnce(count: number, error: unknown): boolean {
  if (isAbort(error)) return false;
  if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) return false;
  return count < 1;
}

/** An incident may be on two pages (moved while paging): keep the copy that is further along, then the one acknowledged later. */
export function preferred(a: IncidentRecord, b: IncidentRecord): boolean {
  const rank = (i: IncidentRecord): number => (i.status === 'resolved' ? 2 : i.status === 'acknowledged' ? 1 : 0);
  if (rank(a) !== rank(b)) return rank(a) > rank(b);
  return (Date.parse(a.acked_at ?? '') || 0) > (Date.parse(b.acked_at ?? '') || 0);
}

export interface ListFilters {
  readonly view: ListView;
  readonly mineOnly: boolean;
  /** ISO time of the start of the period (a stable value: midnight UTC), or null. */
  readonly from: string | null;
}

export function useIncidentList(source: IncidentsSource, filters: ListFilters) {
  const scope = useIncidentScope();
  const { snapshot } = useSession();
  const userId = snapshot.user.id;
  const assignee = filters.mineOnly ? userId : null;
  const from = filters.view === 'open' ? null : filters.from;
  const result = useInfiniteQuery({
    queryKey: queryKey(scope, 'incidents', 'list', filters.view, assignee ?? 'any', from ?? 'any'),
    queryFn: ({ signal, pageParam }) => source.list({ view: filters.view, envId: scope.envId, assignee, from, cursor: pageParam, signal }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    // a fallback when no live event arrives (source.ts, item 9)
    refetchInterval: filters.view === 'resolved' ? false : POLL_MS,
    retry: retryOnce,
  });
  const items = useMemo<readonly IncidentRecord[]>(() => {
    const seen = new Map<string, number>();
    const out: IncidentRecord[] = [];
    for (const page of result.data?.pages ?? []) for (const item of page.items) {
      const at = seen.get(item.id);
      if (at === undefined) { seen.set(item.id, out.length); out.push(item); }
      else if (preferred(item, out[at] as IncidentRecord)) out[at] = item;
    }
    return out;
  }, [result.data]);
  const partial = result.data?.pages.some((p) => p.partial) ?? false;
  return { result, items, partial };
}

export function useIncidentDetail(source: IncidentsSource, id: string, enabled: boolean) {
  const scope = useIncidentScope();
  return useQuery({
    queryKey: queryKey(scope, 'incidents', 'one', id),
    queryFn: ({ signal }) => source.get({ id, eventsCursor: null, signal }),
    enabled,
    // an open incident is re-read; a resolved one only on an event or a focus (source.ts, item 9)
    refetchInterval: (query) => (query.state.data !== undefined && query.state.data.status === 'resolved' ? false : POLL_MS),
    retry: retryOnce,
  });
}

/** Whether the incident has a postmortem. 404 is the answer "none" (false), not an error; a failure leaves the link out (source.ts, item 12). */
export function useHasPostmortem(source: IncidentsSource, id: string, enabled: boolean): boolean {
  const scope = useIncidentScope();
  const result = useQuery({
    queryKey: queryKey(scope, 'incidents', 'postmortem', id),
    queryFn: ({ signal }) => source.hasPostmortem(id, signal),
    enabled,
    retry: retryOnce,
  });
  return result.data === true;
}

/** The pages of events after the first (source.ts, item 6), kept apart from the polled first page. */
export function useMoreEvents(source: IncidentsSource, detail: IncidentDetailRecord | undefined) {
  const [more, setMore] = useState<{ id: string; events: IncidentDetailRecord['events']; cursor: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const detailId = detail?.id;
  useEffect(() => {
    // another incident: forget what was loaded for the previous one
    setMore((current) => (current !== null && current.id !== detailId ? null : current));
  }, [detailId]);
  const scoped = more !== null && more.id === detailId ? more : null;
  const events = useMemo(() => {
    if (detail === undefined) return [];
    const seen = new Set(detail.events.map((e) => e.id));
    return [...detail.events, ...(scoped?.events ?? []).filter((e) => !seen.has(e.id))];
  }, [detail, scoped]);
  const cursor = scoped === null ? (detail?.events_next_cursor ?? null) : scoped.cursor;
  const loadMore = useCallback(async () => {
    if (detail === undefined || cursor === null || loading) return;
    setLoading(true);
    setFailed(false);
    try {
      const page = await source.get({ id: detail.id, eventsCursor: cursor, signal: new AbortController().signal });
      setMore((current) => ({ id: detail.id, events: [...(current !== null && current.id === detail.id ? current.events : []), ...page.events], cursor: page.events_next_cursor }));
    } catch (error) {
      if (!isAbort(error)) setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [detail, cursor, loading, source]);
  return { events, hasMore: cursor !== null, loadMore, loading, failed };
}

export function useRefreshIncidents(): () => Promise<void> {
  const client = useQueryClient();
  const scope = useIncidentScope();
  return useCallback(() => client.invalidateQueries({ queryKey: queryKey(scope, 'incidents') }), [client, scope]);
}

export type ServerProblem =
  | { kind: 'forbidden' }
  /** 409: the incident moved on (somebody else acknowledged or resolved it). */
  | { kind: 'stale' }
  | { kind: 'missing' }
  /** The outcome is not known (no answer, 5xx, 408, an unreadable 2xx): the change may already be saved. Never say "not accepted". */
  | { kind: 'unknown' }
  | { kind: 'other' };

const FORBIDDEN_CODES: readonly string[] = ['forbidden', 'env_scope_denied', 'insufficient_scope'];

/** What a failed write means for the screen. The code and the status decide, never the message text. */
export function readServerProblem(error: unknown): ServerProblem {
  if (error instanceof ApiError) {
    if (FORBIDDEN_CODES.includes(error.code) || error.status === 403) return { kind: 'forbidden' };
    if (error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'invalid_response' || error.code === 'idempotency_in_progress') return { kind: 'unknown' };
    if (error.status === 409) return { kind: 'stale' };
    if (error.status === 404) return { kind: 'missing' };
    return { kind: 'other' };
  }
  const flagged = typeof error === 'object' && error !== null && 'mayHaveBeenApplied' in error && error.mayHaveBeenApplied === true;
  // a network error, a timeout, a thrown parse error: no definite answer from the server
  return flagged || !isAbort(error) ? { kind: 'unknown' } : { kind: 'other' };
}

