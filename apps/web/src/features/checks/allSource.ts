import { createHttpServicesSource, readStats, type CheckStats } from '../services/source';
import { isApiError, type useApi } from '../../app/public';
import { latestOf, type Latest } from './cert';
import { parseRawResults, parseStoredChecks, type StoredCheck } from './contract';

/**
 * G1 "All checks". The contract (packages/contracts checks) has no endpoint that lists every check of the company, so the list is
 * COMPOSED from what exists: `GET /services?env=` (all pages, the services source), then `GET /services/{id}/checks?env=` per service.
 * Limits, one place to change:
 *  - at most MAX_SERVICES services are read (the first by name); the screen says so when there are more, never silently;
 *  - at most CONCURRENCY requests at a time;
 *  - a service deleted between the two reads (404) has no checks to show and is skipped; any other failure fails the whole list
 *    (a half list would hide checks), and the screen offers a retry.
 * The rows may carry `stats` (assumption 3 of features/services/source.ts, NOT served by the API: a GAP); a row without them is "no
 * data". K4 on an SSL row reads the recent results of the check (`loadSslReadings`, cert.ts): the decisive one and the certificate the
 * API serves on its points (T-350). A `cert` on the check row itself (assumption 4 there) is not served and not read here.
 */
export const MAX_SERVICES = 200;
export const CONCURRENCY = 6;

export interface ServiceRef {
  readonly id: string;
  readonly name: string;
  /** The address of the service in the environment of the list, or null. */
  readonly baseUrl: string | null;
  /** Every environment the service lives in (the rights rule of Q-51 needs all of them). */
  readonly envIds: readonly string[];
}

export interface ListedCheck extends StoredCheck {
  readonly stats: CheckStats | null;
}

/**
 * K4: what the recent results of one check in one environment say (cert.ts `latestOf`: the decisive result and the newest served
 * certificate; null fields: none says anything). Shared by G1 and the check form.
 */
export interface LatestResultSource {
  /** `locations`: the check's run_from now; a result of a location it no longer runs from says nothing. */
  latest(checkId: string, envId: string, signal: AbortSignal, locations: readonly string[]): Promise<Latest>;
}

export interface AllChecksSource extends LatestResultSource {
  /** The services that live in the environment. */
  services(envId: string, signal: AbortSignal): Promise<readonly ServiceRef[]>;
  /** The checks of one service in the environment. */
  checks(serviceId: string, envId: string, signal: AbortSignal): Promise<readonly ListedCheck[]>;
}

export interface AllChecksItem {
  readonly service: ServiceRef;
  readonly check: ListedCheck;
}

export interface AllChecks {
  readonly items: readonly AllChecksItem[];
  /** More services than MAX_SERVICES: only the first were read. */
  readonly truncated: boolean;
}

/** A check that runs only in other environments does not belong to this list (fails closed: the server should not send it at all). */
export const runsIn = (check: Pick<StoredCheck, 'envIds'>, envId: string): boolean => check.envIds === null || check.envIds.includes(envId);

/** Every check of the services of one environment, within the limits above. */
export async function loadAllChecks(source: AllChecksSource, envId: string, signal: AbortSignal, max = MAX_SERVICES): Promise<AllChecks> {
  const services = [...(await source.services(envId, signal))].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const read = services.slice(0, max);
  const results: (readonly ListedCheck[])[] = new Array<readonly ListedCheck[]>(read.length).fill([]);
  let next = 0;
  // after the first failure no new request is started and the ones in flight are aborted: the list has failed anyway
  let failed = false;
  const inner = new AbortController();
  const follow = (): void => { inner.abort(signal.reason); };
  if (signal.aborted) follow();
  else signal.addEventListener('abort', follow, { once: true });
  const worker = async (): Promise<void> => {
    while (!failed && next < read.length) {
      const index = next;
      next += 1;
      const service = read[index];
      if (service === undefined) return;
      try {
        results[index] = await source.checks(service.id, envId, inner.signal);
      } catch (error) {
        // deleted between the two reads: nothing to show for it
        if (isApiError(error, 'not_found')) results[index] = [];
        else {
          if (!failed) {
            failed = true;
            inner.abort();
          }
          throw error;
        }
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, read.length) }, () => worker()));
  } finally {
    signal.removeEventListener('abort', follow);
  }
  const items = read.flatMap((service, i) => (results[i] ?? []).filter((check) => runsIn(check, envId)).map((check) => ({ service, check })));
  return { items, truncated: services.length > read.length };
}

/** An SSL check of G1 whose results are read: its id and where it runs from now. */
export interface SslCheckRef {
  readonly id: string;
  readonly runFrom: readonly string[];
}

/** At most this many SSL checks get their newest result read for G1; the screen says when there are more. */
export const MAX_SSL_READINGS = 100;

export interface SslReadings {
  /** By check id; a check whose read failed is absent (shown as "no data", never as valid). */
  readonly byId: ReadonlyMap<string, Latest>;
  /** How many reads failed (said on the screen). */
  readonly failed: number;
  /** More SSL checks than MAX_SSL_READINGS: only the first were read. */
  readonly truncated: boolean;
}

/**
 * The newest result of each SSL check of G1, CONCURRENCY at a time. One failed read is that check's "no data" and counted, not a
 * failure of the list (the list itself is already on screen); an abort of the caller stops it all.
 */
export async function loadSslReadings(source: LatestResultSource, checks: readonly SslCheckRef[], envId: string, signal: AbortSignal, max = MAX_SSL_READINGS): Promise<SslReadings> {
  const read = checks.slice(0, max);
  const byId = new Map<string, Latest>();
  let failed = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < read.length) {
      signal.throwIfAborted();
      const check = read[next];
      next += 1;
      if (check === undefined) return;
      try {
        byId.set(check.id, await source.latest(check.id, envId, signal, check.runFrom));
      } catch (error) {
        if (signal.aborted) throw error;
        failed += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, read.length) }, () => worker()));
  return { byId, failed, truncated: checks.length > read.length };
}

/**
 * How far back results are looked for: an SSL check runs at least once a day (interval at most 86 400 s), so a week holds several of
 * its rounds; the raw read takes the rows from an index, the window costs nothing.
 */
export const LATEST_WINDOW_MS = 7 * 86_400_000;
/**
 * How many recent points are read: enough that a run of `no_data` (an agent offline) does not hide what a location last saw (an SSL
 * check every 6 h from one location makes 28 points a week; from 3 locations every hour, 50 points are the last ~16 h). Older than
 * that, or than the window, the location says nothing.
 */
export const RECENT_POINTS = 50;

/**
 * `GET /checks/{id}/results?env=&limit=&from=`: raw points, newest first (contract `checks.results`), reduced to the decisive one and
 * the newest certificate the API served on them.
 */
export function createHttpLatestResultSource(api: ReturnType<typeof useApi>, now: () => number = Date.now): LatestResultSource {
  return {
    latest: (checkId, envId, signal, locations) =>
      api.request({
        path: `/checks/${encodeURIComponent(checkId)}/results`,
        query: { env: envId, limit: RECENT_POINTS, from: new Date(now() - LATEST_WINDOW_MS).toISOString() },
        signal,
        parse: (raw) => latestOf(parseRawResults(raw), locations),
      }),
  };
}

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The checks of a service with their `stats`; a row that does not match the contract fails the list. */
export function parseListedChecks(raw: unknown): ListedCheck[] {
  const checks = parseStoredChecks(raw);
  const rows: unknown[] = Array.isArray(raw) ? raw : [];
  return checks.map((check, i) => {
    const row = rows[i];
    return { ...check, stats: readStats(isRecord(row) ? row['stats'] : undefined) };
  });
}

export function createHttpAllChecksSource(api: ReturnType<typeof useApi>): AllChecksSource {
  const services = createHttpServicesSource(api);
  return {
    ...createHttpLatestResultSource(api),
    async services(envId, signal) {
      const rows = await services.list(envId, signal);
      // a service without an entry for the environment does not live there (fails closed)
      return rows.flatMap((r) => {
        const entry = r.envs.find((e) => e.env_id === envId);
        return entry === undefined ? [] : [{ id: r.id, name: r.name, baseUrl: entry.base_url, envIds: r.envs.map((e) => e.env_id) }];
      });
    },
    checks: (serviceId, envId, signal) => api.request({ path: `/services/${encodeURIComponent(serviceId)}/checks`, query: { env: envId }, signal, parse: parseListedChecks }),
  };
}
