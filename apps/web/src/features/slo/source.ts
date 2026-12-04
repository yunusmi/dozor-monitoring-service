import { CreateSloRequest, Slo, SloBudget, UpdateSloRequest } from '@dozor/contracts/slo';
import { toClient } from '@dozor/contracts/common';
import { isRecord, listServiceRefs, mapLimit, num, readPages, REQUEST_CONCURRENCY, str, time, whole, type Api, type ServiceRef } from './shared';

/**
 * API of N1 = `packages/contracts/src/slo`: GET/POST /slos, PATCH /slos/{id}, GET /slos/{id}/budget (paths are relative to the api base).
 * ASSUMPTIONS, one place to change:
 *  - The list screen reads `GET /slos/{id}/budget` for every row (left_pct, burn rates), six requests at a time; a budget that fails is shown as "no reading", not as full.
 *    NOT in the contract: the answer MAY carry `observed_min` (minutes of the window that had data). The list SLI and verdict are computed from it, as the detail page
 *    does from the series; without it the list shows no SLI (it never guesses a fully observed window) and judges the budget by the whole window.
 *    FOLLOW-UP (T-149, backend): add `observed_min` to `SloBudget` in `packages/contracts/src/slo` and fill it (minutes of the window that had data);
 *    until then `observedMin` stays null for a strict answer and the list shows no SLI.
 *  - NOT in the contract (gap, to raise with the backend): `GET /slos/{id}/series` -> `{now, buckets[{start, end, down_ms, observed_ms}], windows[{window_ms, bad, total}]}`.
 *    `buckets` cover [now - window_days, now) without holes (daily, hourly for the last day: the server chooses; aggregates are
 *    kept 400 days, Q-62) and `uptime_daily` is in UTC, so the day buckets start at 00:00 UTC. `windows` are the counts of the look-back
 *    windows of the burn rules (1 h, 6 h, 3 d). Without them the chart, the forecast and the burn alerts are not drawn ("no series").
 *  - Choosing checks for an SLI needs `GET /services` and `GET /services/{id}/checks` (both in the contract); a check is named by its service and kind.
 *  - minRole 'engineer' of the writes is the contract's; the screen also needs an unrestricted environment scope (rbac `slo.manage`, reach company).
 *  - A target is a percent with up to 3 decimals, 100 is refused (Q-37).
 */
export type SliKind = 'availability' | 'latency';

export interface SloRow {
  readonly id: string;
  readonly name: string;
  readonly serviceIds: readonly string[];
  readonly sli: { readonly kind: SliKind; readonly checkIds: readonly string[]; readonly route: string | null; readonly thresholdMs: number | null };
  /** Percent as the server stores it (numeric(5,3)). */
  readonly target: number;
  readonly windowDays: number;
  /** null: the budget could not be read. */
  readonly budget: { readonly budgetMin: number; readonly usedMin: number; readonly leftPct: number; readonly burn1h: number; readonly burn6h: number; readonly observedMin: number | null } | null;
}

export interface SeriesBucket {
  readonly startMs: number;
  readonly endMs: number;
  readonly downMs: number;
  readonly observedMs: number;
}

export interface BurnWindow {
  readonly windowMs: number;
  readonly bad: number;
  readonly total: number;
}

export interface SloSeries {
  readonly nowMs: number;
  readonly buckets: readonly SeriesBucket[];
  readonly windows: readonly BurnWindow[];
}

export interface CheckOption {
  readonly id: string;
  readonly serviceId: string;
  readonly serviceName: string;
  readonly kind: string;
}

export interface SloInput {
  readonly name: string;
  readonly kind: SliKind;
  readonly checkIds: readonly string[];
  readonly serviceIds: readonly string[];
  readonly thresholdMs: number | null;
  /** The route of the SLI (set when the SLO has one); an edit must send it back, or the server drops it. */
  readonly route: string | null;
  readonly target: number;
  readonly windowDays: number;
}

export interface SloSource {
  list(signal: AbortSignal): Promise<readonly SloRow[]>;
  series(id: string, signal: AbortSignal): Promise<SloSeries>;
  checks(signal: AbortSignal): Promise<readonly CheckOption[]>;
  create(input: SloInput, idempotencyKey: string): Promise<SloRow>;
  update(id: string, input: SloInput): Promise<SloRow>;
}

const CLIENT_SLO = toClient(Slo);
const CLIENT_BUDGET = toClient(SloBudget);

const nonNeg = (v: unknown): number | null => { const n = num(v); return n !== null && n >= 0 ? n : null; };

export function parseSlo(raw: unknown, budget: unknown = undefined): SloRow | null {
  const parsed = CLIENT_SLO.safeParse(raw);
  if (!parsed.success) return null;
  const s = parsed.data;
  // an SLI kind of a newer server is not drawn blindly: the row is dropped
  const sli: Record<string, unknown> = { ...s.sli };
  const kind = sli['kind'];
  const checkIds = sli['check_ids'];
  if ((kind !== 'availability' && kind !== 'latency') || !Array.isArray(checkIds)) return null;
  const threshold = whole(sli['threshold_ms']);
  if (kind === 'latency' && threshold === null) return null;
  const b = budget === undefined ? null : CLIENT_BUDGET.safeParse(budget);
  return {
    id: s.id,
    name: s.name,
    serviceIds: [...s.service_ids],
    sli: { kind, checkIds: (checkIds as unknown[]).filter((c): c is string => typeof c === 'string'), route: str(sli['route']), thresholdMs: kind === 'latency' ? threshold : null },
    target: s.target,
    windowDays: s.window_days,
    budget: b?.success === true ? { budgetMin: b.data.budget_min, usedMin: b.data.used_min, leftPct: b.data.left_pct, burn1h: b.data.burn_rate_1h, burn6h: b.data.burn_rate_6h, observedMin: isRecord(budget) ? nonNeg(budget['observed_min']) : null } : null,
  };
}

/** Reads the assumed series answer; a bucket or window that does not read makes the whole answer unreadable (a hole would draw a lie). */
export function parseSeries(raw: unknown): SloSeries {
  if (!isRecord(raw)) throw new TypeError('slo series: not an object');
  const nowMs = time(raw['now']);
  if (nowMs === null || !Array.isArray(raw['buckets']) || !Array.isArray(raw['windows'])) throw new TypeError('slo series: unreadable');
  const buckets = (raw['buckets'] as unknown[]).map((b): SeriesBucket => {
    if (!isRecord(b)) throw new TypeError('slo series: bucket');
    const startMs = time(b['start']);
    const endMs = time(b['end']);
    const downMs = num(b['down_ms']);
    const observedMs = num(b['observed_ms']);
    if (startMs === null || endMs === null || downMs === null || observedMs === null) throw new TypeError('slo series: bucket fields');
    return { startMs, endMs, downMs, observedMs };
  });
  const windows = (raw['windows'] as unknown[]).map((w): BurnWindow => {
    if (!isRecord(w)) throw new TypeError('slo series: window');
    const windowMs = num(w['window_ms']);
    const bad = whole(w['bad']);
    const total = whole(w['total']);
    if (windowMs === null || bad === null || total === null) throw new TypeError('slo series: window fields');
    return { windowMs, bad, total };
  });
  return { nowMs, buckets, windows };
}

/** Exposed for the tests: the body of a create and of an update. */
export function toBody(input: SloInput) {
  return {
    name: input.name,
    service_ids: [...input.serviceIds],
    sli: {
      kind: input.kind,
      check_ids: [...input.checkIds],
      ...(input.route === null ? {} : { route: input.route }),
      ...(input.kind === 'latency' ? { threshold_ms: input.thresholdMs } : {}),
    },
    target: input.target,
    window_days: input.windowDays,
  };
}

/** Exposed so a test can check what leaves the client against the contract. */
export const requestSchemas = { create: CreateSloRequest, update: UpdateSloRequest };

function readCheck(raw: unknown, service: ServiceRef): CheckOption | null {
  if (!isRecord(raw)) return null;
  const id = str(raw['id']);
  const kind = str(raw['kind']);
  return id === null || kind === null ? null : { id, serviceId: service.id, serviceName: service.name, kind };
}

export function createHttpSloSource(api: Api): SloSource {
  const one = (raw: unknown): SloRow => {
    const row = parseSlo(raw);
    if (row === null) throw new TypeError('slo: unreadable');
    return row;
  };
  return {
    async list(signal) {
      const slos = await readPages(api, '/slos', signal, (raw) => raw);
      const rows = await mapLimit(slos, REQUEST_CONCURRENCY, async (raw) => {
        const id = isRecord(raw) ? str(raw['id']) : null;
        if (id === null) return null;
        const budget = await api.request({ path: `/slos/${encodeURIComponent(id)}/budget`, signal, parse: (r) => r }).catch((error: unknown) => {
          // a closed screen is not a "no reading"; any other failure only blanks this row's budget
          if (signal.aborted) throw error;
          return undefined;
        });
        return parseSlo(raw, budget);
      });
      return rows.filter((r): r is SloRow => r !== null);
    },
    series: (id, signal) => api.request({ path: `/slos/${encodeURIComponent(id)}/series`, signal, parse: parseSeries }),
    async checks(signal) {
      const services = await listServiceRefs(api, signal);
      const lists = await mapLimit(services, REQUEST_CONCURRENCY, (s) => readPages(api, `/services/${encodeURIComponent(s.id)}/checks`, signal, (raw) => readCheck(raw, s)));
      return lists.flat();
    },
    create: (input, idempotencyKey) => api.request({ method: 'POST', path: '/slos', idempotencyKey, body: toBody(input), parse: one }),
    update: (id, input) => api.request({ method: 'PATCH', path: `/slos/${encodeURIComponent(id)}`, body: toBody(input), parse: one }),
  };
}
