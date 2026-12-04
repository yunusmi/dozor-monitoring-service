import { ApiError } from '../../app/public';
import type { BurnWindow, CheckOption, SeriesBucket, SloInput, SloRow, SloSeries, SloSource } from './source';

export interface FakeSlo extends SloSource {
  readonly calls: string[];
  readonly updated: SloInput[];
}

export interface FakeOptions {
  delayMs?: number;
  /** An error for the named action ("list", "series", "checks", "create", "update"); null = work. */
  fail?: (action: string) => Error | null;
  nowMs?: number;
  /** Per SLO id: the downtime per day in minutes, oldest first (shorter than the window: the rest is quiet), and the counts of the look-back windows. */
  profile?: Readonly<Record<string, { downMinutesPerDay: readonly number[]; windows: readonly BurnWindow[] }>>;
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
export const FAKE_NOW = Date.parse('2026-12-03T12:00:00Z');

function budgetOf(target: number, windowDays: number, usedMin: number): NonNullable<SloRow['budget']> {
  const budgetMin = (windowDays * 1440 * (100 - target)) / 100;
  const leftPct = Math.max(0, ((budgetMin - usedMin) / budgetMin) * 100);
  return { noData: false, budgetMin, usedMin, leftPct, burn1h: 0, burn6h: 0, observedMin: windowDays * 1440 };
}

/** Stand-in for the missing API (tests, demo mode). */
export function createFakeSloSource(initial: readonly SloRow[], options: FakeOptions = {}): FakeSlo {
  let rows = [...initial];
  const calls: string[] = [];
  const updated: SloInput[] = [];
  let next = 1;
  const now = options.nowMs ?? FAKE_NOW;
  const enter = async (action: string): Promise<void> => {
    calls.push(action);
    if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
    const failure = options.fail?.(action) ?? null;
    if (failure !== null) throw failure;
  };
  const toRow = (id: string, input: SloInput): SloRow => ({
    id,
    name: input.name,
    serviceIds: input.serviceIds,
    sli: { kind: input.kind, checkIds: input.checkIds, route: input.route, thresholdMs: input.thresholdMs },
    target: input.target,
    windowDays: input.windowDays,
    budget: budgetOf(input.target, input.windowDays, 0),
  });
  return {
    calls,
    updated,
    async list() {
      await enter('list');
      return rows;
    },
    async series(id): Promise<SloSeries> {
      await enter('series');
      const row = rows.find((r) => r.id === id);
      if (row === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'not found' });
      const profile = options.profile?.[id] ?? SAMPLE_PROFILES[id] ?? { downMinutesPerDay: [], windows: [] };
      const windowMs = row.windowDays * DAY;
      const start = now - windowMs;
      const buckets: SeriesBucket[] = [];
      for (let i = 0; i < row.windowDays; i++) {
        const down = profile.downMinutesPerDay[i - (row.windowDays - profile.downMinutesPerDay.length)] ?? 0;
        buckets.push({ startMs: start + i * DAY, endMs: start + (i + 1) * DAY, downMs: Math.min(down, 1440) * 60_000, observedMs: DAY });
      }
      return { nowMs: now, buckets, windows: profile.windows };
    },
    async checks(): Promise<readonly CheckOption[]> {
      await enter('checks');
      return SAMPLE_CHECKS;
    },
    async create(input) {
      await enter('create');
      if (rows.some((r) => r.name === input.name)) throw new ApiError({ code: 'conflict', status: 409, message: 'conflict' });
      const row = toRow(`slo-new-${String(next++)}`, input);
      rows = [...rows, row];
      return row;
    },
    async update(id, input) {
      await enter('update');
      updated.push(input);
      const row = toRow(id, input);
      rows = rows.map((r) => (r.id === id ? { ...row, budget: r.budget } : r));
      return row;
    },
  };
}

export const SAMPLE_CHECKS: readonly CheckOption[] = [
  { id: 'chk-gw-http', serviceId: 'svc-gateway', serviceName: 'gateway', kind: 'http' },
  { id: 'chk-push-http', serviceId: 'svc-push', serviceName: 'push-notifications', kind: 'http' },
  { id: 'chk-pg-tcp', serviceId: 'svc-pg', serviceName: 'postgresql', kind: 'tcp' },
];

const mk = (id: string, name: string, target: number, usedMin: number, windowDays = 30, kind: 'availability' | 'latency' = 'availability'): SloRow => ({
  id, name, serviceIds: ['svc-gateway'],
  sli: { kind, checkIds: ['chk-gw-http'], route: null, thresholdMs: kind === 'latency' ? 800 : null },
  target, windowDays, budget: budgetOf(target, windowDays, usedMin),
});

/** Demo rows (the mockup of N1). */
export const SAMPLE_SLOS: readonly SloRow[] = [
  mk('slo-push', 'Push-уведомления доходят', 99.5, 164),
  mk('slo-api', 'API gateway отвечает', 99.9, 12),
  mk('slo-pay', 'Оплата проходит', 99.95, 21),
  mk('slo-latency', 'Ответ быстрее 800 мс', 99, 40, 30, 'latency'),
  mk('slo-quiet', 'Админ-панель', 99, 0),
];

// push: a steady small loss and a bad last day; the others are quiet
const SAMPLE_PROFILES: Record<string, { downMinutesPerDay: readonly number[]; windows: readonly BurnWindow[] }> = {
  'slo-push': {
    downMinutesPerDay: [0, 0, 2, 0, 5, 0, 0, 0, 12, 0, 0, 3, 0, 0, 0, 0, 8, 0, 0, 0, 4, 0, 0, 20, 0, 0, 2, 0, 38, 70],
    windows: [{ windowMs: HOUR, bad: 30, total: 1000 }, { windowMs: 6 * HOUR, bad: 60, total: 6000 }, { windowMs: 72 * HOUR, bad: 400, total: 72000 }],
  },
  'slo-api': {
    downMinutesPerDay: [0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    windows: [{ windowMs: HOUR, bad: 0, total: 1000 }, { windowMs: 6 * HOUR, bad: 1, total: 6000 }, { windowMs: 72 * HOUR, bad: 2, total: 72000 }],
  },
};
