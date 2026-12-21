import { CreateSloRequest, Slo, SloBudget, SloSeries, UpdateSloRequest } from '@dozor/contracts/slo';
import { toClient } from '@dozor/contracts/common';
import { isRecord, listServiceRefs, mapLimit, num, readPages, REQUEST_CONCURRENCY, str, time, whole, type Api, type ServiceRef } from './shared';

/**
 * API of N1 = `packages/contracts/src/slo`: GET/POST /slos, PATCH /slos/{id}, GET /slos/{id}/budget, GET /slos/{id}/series (paths are relative to the api base).
 *  - The list screen reads `GET /slos/{id}/budget` for every row, six requests at a time; a budget that fails is shown as "no reading", not as full.
 *    `status: no_data` (no event in the window) has null `used_min` / `left_pct` and is shown as "no data", never as a full budget.
 *    `used_min` is the failed share of the window's events times `observed_min`, and `left_pct` the budget left on that basis (core
 *    errorBudget, judged on observed time); `observed_min` is the time with an event at HOUR precision (an hour with an event counts
 *    whole, whatever the interval of the check). The list uses `left_pct` directly; the detail sums observed time x failed share per
 *    bucket of the series, so list and detail agree approximately (equal when the events are even over the observed hours).
 *  - `GET /slos/{id}/series` -> `{now, buckets[{start, end, down_ms, observed_ms}], windows[{window_ms, bad, total, burn_rate}]}` (T-153):
 *    `buckets` cover [now - window_days, now) without holes (hourly up to 7 days, else by UTC day; the part before the first whole hour
 *    has no observed time); `windows` are the counts of the look-back windows of the burn rules (1 h, 6 h, 3 d). `observed_ms` is at
 *    hour precision like `observed_min`; `down_ms` is the observed time of a bucket times the failed share of its events.
 *  - Choosing checks for an SLI needs `GET /services` and `GET /services/{id}/checks` (both in the contract); a check is named by its service and kind.
 *  - minRole 'engineer' of the writes is the contract's; the screen also needs an unrestricted environment scope (rbac `slo.manage`, reach company).
 *  - A target is a percent with up to 3 decimals, 100 is refused (Q-37). A latency threshold is 1..10 000 ms (the contract caps it, T-153).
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
  readonly budget: SloBudgetRow | null;
}

/** The budget of a list row. `noData`: no event in the window, so `usedMin` and `leftPct` are null; a burn rate is null without events. */
export interface SloBudgetRow {
  readonly noData: boolean;
  readonly budgetMin: number;
  readonly usedMin: number | null;
  readonly leftPct: number | null;
  readonly burn1h: number | null;
  readonly burn6h: number | null;
  /** Minutes of the window with an event of the SLI. */
  readonly observedMin: number;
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
const CLIENT_SERIES = toClient(SloSeries);

/** A budget of the contract; one whose numbers contradict its status is no reading (null), never a guess. */
function readBudget(raw: unknown): SloBudgetRow | null {
  const parsed = CLIENT_BUDGET.safeParse(raw);
  if (!parsed.success) return null;
  const b = parsed.data;
  const nonNeg = (v: number | null): boolean => v === null || (Number.isFinite(v) && v >= 0);
  if (!nonNeg(b.budget_min) || !nonNeg(b.used_min) || !nonNeg(b.left_pct) || !nonNeg(b.burn_rate_1h) || !nonNeg(b.burn_rate_6h) || whole(b.observed_min) === null) return null;
  // a status of a newer server is not drawn blindly
  if (b.status !== 'ok' && b.status !== 'no_data') return null;
  const noData = b.status === 'no_data';
  if (!noData && (b.used_min === null || b.left_pct === null)) return null;
  return { noData, budgetMin: b.budget_min, usedMin: noData ? null : b.used_min, leftPct: noData ? null : b.left_pct, burn1h: b.burn_rate_1h, burn6h: b.burn_rate_6h, observedMin: b.observed_min };
}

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
  return {
    id: s.id,
    name: s.name,
    serviceIds: [...s.service_ids],
    sli: { kind, checkIds: (checkIds as unknown[]).filter((c): c is string => typeof c === 'string'), route: str(sli['route']), thresholdMs: kind === 'latency' ? threshold : null },
    target: s.target,
    windowDays: s.window_days,
    budget: budget === undefined ? null : readBudget(budget),
  };
}

/** Reads the series of the contract; a bucket or window that does not read makes the whole answer unreadable (a hole would draw a lie). */
export function parseSeries(raw: unknown): SloSeries {
  const parsed = CLIENT_SERIES.safeParse(raw);
  if (!parsed.success) throw new TypeError('slo series: unreadable');
  const nowMs = time(parsed.data.now);
  if (nowMs === null) throw new TypeError('slo series: now');
  const buckets = parsed.data.buckets.map((b): SeriesBucket => {
    const startMs = time(b.start);
    const endMs = time(b.end);
    const downMs = num(b.down_ms);
    const observedMs = num(b.observed_ms);
    if (startMs === null || endMs === null || downMs === null || observedMs === null) throw new TypeError('slo series: bucket fields');
    return { startMs, endMs, downMs, observedMs };
  });
  const windows = parsed.data.windows.map((w): BurnWindow => {
    const windowMs = num(w.window_ms);
    const bad = whole(w.bad);
    const total = whole(w.total);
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

/** The longest list `GET /services/{id}/checks` answers (contract `checksList`: `list(Check, 1000)`). */
export const MAX_SERVICE_CHECKS = 1000;

/**
 * `GET /services/{id}/checks` answers a plain array, not a page: it takes no `limit`/`cursor` (its query is only `{ env }`, and a strict
 * one, so a page query is a 400). An answer that is not an array is an error; a row that does not read is dropped.
 */
export function readServiceChecks(raw: unknown, service: ServiceRef): CheckOption[] {
  if (!Array.isArray(raw)) throw new TypeError('checks of a service: the answer is not a list');
  const out: CheckOption[] = [];
  for (const row of (raw as unknown[]).slice(0, MAX_SERVICE_CHECKS)) {
    const check = readCheck(row, service);
    if (check !== null) out.push(check);
  }
  return out;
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
      // every check of every environment: no `env`, and no page query (the endpoint is not paginated)
      const lists = await mapLimit(services, REQUEST_CONCURRENCY, (s) => api.request({ path: `/services/${encodeURIComponent(s.id)}/checks`, signal, parse: (raw) => readServiceChecks(raw, s) }));
      return lists.flat();
    },
    create: (input, idempotencyKey) => api.request({ method: 'POST', path: '/slos', idempotencyKey, body: toBody(input), parse: one }),
    update: (id, input) => api.request({ method: 'PATCH', path: `/slos/${encodeURIComponent(id)}`, body: toBody(input), parse: one }),
  };
}
