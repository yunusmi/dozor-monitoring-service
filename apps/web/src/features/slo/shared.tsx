import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import type { UseQueryResult } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ErrorScreen, isAbort, isApiError, type useApi } from '../../app/public';
import './charts.css';

// Helpers shared by the screens of T-081 (SLO, analytics, deploys + metrics, maintenance): reading pages of the API, the state of
// a query (loading, forbidden, error with a retry) and the demo switch. Nothing here knows a screen.

export type Api = ReturnType<typeof useApi>;

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
export const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export const whole = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
export function time(v: unknown): number | null {
  const s = str(v);
  if (s === null) return null;
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : ms;
}

const MAX_PAGES = 20;
const PAGE_LIMIT = 100;

/**
 * Reads a cursor list of the API (`{items, next_cursor}`, packages/contracts/common/pagination). A row that does not read is
 * dropped; an answer that is not a page is an error. At most MAX_PAGES pages: a longer list is cut (the server paginates) and `onCapped` is told.
 */
export async function readPages<T>(api: Api, path: string, signal: AbortSignal, item: (raw: unknown) => T | null, query: Readonly<Record<string, string | number>> = {}, onCapped?: () => void): Promise<T[]> {
  const rows: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const q: Record<string, string | number | undefined> = { ...query, limit: PAGE_LIMIT, cursor };
    const got = await api.request({
      path, query: q, signal,
      parse: (raw): { items: unknown[]; next: string | null } => {
        if (!isRecord(raw) || !Array.isArray(raw['items'])) throw new TypeError(`${path}: the answer is not a page`);
        const next = raw['next_cursor'];
        return { items: raw['items'] as unknown[], next: typeof next === 'string' && next !== '' ? next : null };
      },
    });
    for (const raw of got.items) {
      const row = item(raw);
      if (row !== null) rows.push(row);
    }
    if (got.next === null) break;
    if (page === MAX_PAGES - 1) onCapped?.();
    cursor = got.next;
  }
  return rows;
}

/**
 * Runs `fn` over `items` with at most `limit` calls in flight (a limit below 1 is read as 1); the results keep the order of the items.
 * The first failure rejects, and no new call is started after it (those already in flight finish, their results are dropped).
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  const width = Number.isNaN(limit) ? 1 : Math.max(1, Math.min(items.length, Math.floor(limit)));
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i] as T);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  return out;
}

/** At most this many per-row requests at a time (the budget of every SLO, the checks of every service). */
export const REQUEST_CONCURRENCY = 6;

export interface ServiceRef {
  readonly id: string;
  readonly name: string;
}

export function readServiceRef(raw: unknown): ServiceRef | null {
  if (!isRecord(raw)) return null;
  const id = str(raw['id']);
  const name = str(raw['name']);
  return id === null || name === null ? null : { id, name };
}

export const listServiceRefs = (api: Api, signal: AbortSignal): Promise<ServiceRef[]> => readPages(api, '/services', signal, readServiceRef);

/** The call may have reached the server although no answer came: say "may already be saved", refresh, keep the key for a retry. */
export function mayHaveBeenApplied(error: unknown): boolean {
  if (isApiError(error)) return error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'invalid_response';
  if (typeof error !== 'object' || error === null) return false;
  return ('mayHaveBeenApplied' in error && error.mayHaveBeenApplied === true) || ('name' in error && error.name === 'TimeoutError');
}

/** A refusal (4xx) is final; only a flaky network or a 5xx is worth one more try. */
export const retryOnce = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

/**
 * The source of a screen: HTTP in the app, the fake in demo mode (null for a moment while it loads). The caller passes `loadDemo` only
 * under `import.meta.env.DEV && import.meta.env.MODE === 'demo'`, so a production build drops the import of the fake.
 */
export function useDemoOrHttp<S>(makeHttp: () => S, loadDemo: (() => Promise<S>) | null, deps: readonly unknown[]): S | null {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const http = useMemo(makeHttp, deps);
  const [demo, setDemo] = useState<S | null>(null);
  useEffect(() => {
    if (loadDemo === null) return undefined;
    let alive = true;
    void loadDemo().then((s) => { if (alive) setDemo(s); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return loadDemo === null ? http : demo;
}

export interface StateTexts {
  readonly loading: string;
  readonly errorTitle: string;
  readonly errorText: string;
  readonly retry: string;
}

/** Loading, forbidden and error (with a retry) of a query. `null`: the data is there, draw it. */
export function QueryState({ query, texts }: { query: UseQueryResult<unknown, unknown>; texts: StateTexts }): ReactNode {
  if (query.isError && isApiError(query.error, 'forbidden')) return <ErrorScreen kind="forbidden" headingLevel={2} />;
  if (query.isError) {
    return (
      <Banner tone="notice" icon={<Warning size={20} />} title={texts.errorTitle} announce="assertive" action={<Button variant="ghost" onClick={() => { void query.refetch(); }}>{texts.retry}</Button>}>
        {texts.errorText}
      </Banner>
    );
  }
  if (query.isPending) return <p className="dv-quiet" role="status" aria-busy="true">{texts.loading}</p>;
  return null;
}

/** Percent of a 0..1 share with the digits the screen shows; never rounds up to 100 while something failed. */
export function floorPercent(ratio: number, digits = 2): number {
  const k = 10 ** digits;
  return Math.floor(ratio * 100 * k + 1e-9) / k;
}
