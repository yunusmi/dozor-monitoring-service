import type { AnalyticsRecords, AnalyticsSource } from './source';

export interface FakeAnalytics extends AnalyticsSource {
  readonly calls: { fromMs: number; toMs: number }[];
}

export interface FakeOptions {
  delayMs?: number;
  fail?: () => Error | null;
  records?: AnalyticsRecords;
}

const DAY = 86_400_000;
export const FAKE_NOW = Date.parse('2026-12-03T12:00:00Z');

/** Deterministic demo records (no random): 60 days of incidents, a noisy check, two people on call. */
export function sampleRecords(nowMs: number = FAKE_NOW): AnalyticsRecords {
  const incidents: AnalyticsRecords['incidents'][number][] = [];
  const alerts: AnalyticsRecords['alerts'][number][] = [];
  const pages: NonNullable<AnalyticsRecords['pages']>[number][] = [];
  for (let d = 0; d < 60; d++) {
    const day = nowMs - d * DAY;
    // the current half of the history is busier than the earlier one
    const n = d < 30 ? (d % 4 === 0 ? 2 : d % 3 === 0 ? 1 : 0) : d % 3 === 0 ? 1 : 0;
    for (let k = 0; k < n; k++) {
      const started = day - k * 3_600_000 - 2 * 3_600_000;
      const ackedBy = (d + k) % 3 === 0 ? 'u-mike' : 'u-anna';
      incidents.push({
        id: `inc-${String(d)}-${String(k)}`,
        checkId: k === 0 ? 'chk-gw' : 'chk-pg',
        severity: (d + k) % 3 === 0 ? 'critical' : 'warning',
        startedAtMs: started,
        ackedAtMs: started + (4 + ((d * 7) % 9)) * 60_000,
        ackedBy,
        resolvedAtMs: started + (20 + ((d * 11) % 40)) * 60_000,
        maintenance: false,
      });
      pages.push({ userId: ackedBy, atMs: started });
    }
    for (let a = 0; a < (d < 30 && d % 5 === 0 ? 3 : 0); a++) alerts.push({ checkId: 'chk-mailer', atMs: day - a * 120_000, suppressed: a > 0 });
    for (let a = 0; a < n; a++) alerts.push({ checkId: a === 0 ? 'chk-gw' : 'chk-pg', atMs: day - a * 3_600_000 - 2 * 3_600_000, suppressed: false });
  }
  return {
    incidents, alerts, pages,
    checkNames: new Map([['chk-gw', 'gateway · /push-api/health'], ['chk-pg', 'postgresql · connect'], ['chk-mailer', 'mailer · smtp']]),
    userNames: new Map([['u-anna', 'Аня Ковалёва'], ['u-mike', 'Михаил Орлов']]),
    previousAvailable: true,
  };
}

/** Stand-in for the missing API (tests, demo mode). */
export function createFakeAnalyticsSource(options: FakeOptions = {}): FakeAnalytics {
  const calls: { fromMs: number; toMs: number }[] = [];
  return {
    calls,
    async load(range) {
      calls.push({ ...range });
      if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
      const failure = options.fail?.() ?? null;
      if (failure !== null) throw failure;
      return options.records ?? sampleRecords();
    },
  };
}
