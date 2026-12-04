import { ApiError } from '../../app/public';
import type { DeployMark, DeployRow, MetricPoint, MetricsRange, MetricsSnapshot, ServiceOpsSource } from './source';
import { FAKE_SNAPSHOT } from '../../app/session/fake';

export interface FakeServiceOps extends ServiceOpsSource {
  readonly calls: string[];
  readonly marked: DeployMark[];
}

export interface FakeOptions {
  delayMs?: number;
  fail?: (action: string) => Error | null;
  metrics?: MetricsSnapshot;
  serviceName?: string;
}

export const FAKE_NOW = Date.parse('2026-12-03T12:00:00Z');
const H = 3_600_000;
const STEP: Record<MetricsRange, number> = { '1h': 60_000, '24h': 30 * 60_000, '7d': 3 * H };
const SPAN: Record<MetricsRange, number> = { '1h': H, '24h': 24 * H, '7d': 7 * 24 * H };

/** Deterministic points like the mockup: 48 of them for 24 h, a spike of p95 and failed probes at the three points after the deploy. */
export function sampleMetrics(range: MetricsRange = '24h'): MetricsSnapshot {
  const n = SPAN[range] / STEP[range];
  const points: MetricPoint[] = [];
  for (let i = 0; i < n; i++) {
    const spike = i >= Math.floor(n * 0.75) && i <= Math.floor(n * 0.75) + 2;
    const p50 = 40 + ((i * 7) % 6) * 6;
    const p95 = spike ? 2300 + (i % 3) * 100 : 150 + ((i * 11) % 10) * 8;
    const p99 = spike ? 3200 : p95 + 120 + ((i * 5) % 8) * 10;
    points.push({ atMs: FAKE_NOW - SPAN[range] + (i + 1) * STEP[range], p50, p95, p99, rps: 380 + ((i * 13) % 50), errPct: spike ? 2.1 : 0.2 + ((i * 3) % 4) / 10 });
  }
  return {
    source: { kind: 'checks', metrics: ['latency_p50', 'latency_p95', 'latency_p99', 'failed_probes_pct'] },
    points,
    summary: { rps: 412, rpsPrev: 381, p95: 180, errPct: 0.4, errPctAfterDeploy: 2.1, sqlP95: 24 },
    routes: [
      { route: 'http push-api.example.com/send', rps: 38, p95: 1400, errPct: 1.8 },
      { route: 'http api.example.com/v1/bookings', rps: 96, p95: 310, errPct: 0.1 },
      { route: 'http api.example.com/v1/payments', rps: 12, p95: 640, errPct: 0.3 },
      { route: 'http notifications-api.example.com/list', rps: 71, p95: 140, errPct: 0 },
      { route: 'tcp db.example.com:5432', rps: 120, p95: 88, errPct: 0 },
      { route: 'tcp redis.example.com:6379', rps: 54, p95: 72, errPct: 0 },
    ],
  };
}

/** The ids come from the demo session (app/session/fake.ts), the one source: its first company's production and staging. */
function demoEnv(key: string): string {
  const env = FAKE_SNAPSHOT.companies[0]?.environments.find((e) => e.key === key);
  if (env === undefined) throw new Error(`the demo session has no ${key} environment`);
  return env.id;
}
export const ENV_PROD = demoEnv('production');
export const ENV_STAGING = demoEnv('staging');

export const SAMPLE_DEPLOYS: readonly DeployRow[] = [
  { id: 'd-5', envId: ENV_PROD, version: '1.4.2', deployedBy: 'GitLab CI · Аня К.', source: 'ci', atMs: FAKE_NOW - 2 * H, message: 'push: батчинг отправки в FCM', firstIncident: { title: 'INC-147 · /push-api/health → 503', afterS: 120 * 60 } },
  { id: 'd-4', envId: ENV_PROD, version: '1.4.1', deployedBy: 'GitLab CI', source: 'ci', atMs: FAKE_NOW - 26 * H, message: 'fix: таймаут notifications-api', firstIncident: null },
  { id: 'd-3', envId: ENV_PROD, version: '1.4.0', deployedBy: 'GitLab CI', source: 'ci', atMs: FAKE_NOW - 6 * 24 * H, message: 'новый роутинг /api/v1', firstIncident: { title: 'INC-144', afterS: 240 } },
  { id: 'd-2', envId: ENV_PROD, version: '1.3.9', deployedBy: 'Михаил О.', source: 'manual', atMs: FAKE_NOW - 9 * 24 * H, message: 'обновление зависимостей', firstIncident: null },
  { id: 'd-1', envId: ENV_STAGING, version: '1.5.0-rc1', deployedBy: 'GitLab CI', source: 'ci', atMs: FAKE_NOW - 3 * H, message: null, firstIncident: undefined },
];

/** Stand-in for the missing API (tests, demo mode). */
export function createFakeServiceOpsSource(initial: readonly DeployRow[] = SAMPLE_DEPLOYS, options: FakeOptions = {}): FakeServiceOps {
  let rows = [...initial];
  const calls: string[] = [];
  const marked: DeployMark[] = [];
  let next = 1;
  const enter = async (action: string): Promise<void> => {
    calls.push(action);
    if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
    const failure = options.fail?.(action) ?? null;
    if (failure !== null) throw failure;
  };
  return {
    calls,
    marked,
    async service(id) {
      await enter('service');
      if (id === 'missing') throw new ApiError({ code: 'not_found', status: 404, message: 'x' });
      return { id, name: options.serviceName ?? 'gateway' };
    },
    async deploys(_serviceId, envId) {
      await enter('deploys');
      return rows.filter((r) => envId === null || r.envId === envId).sort((a, b) => b.atMs - a.atMs);
    },
    async metrics(_serviceId, _envId, range) {
      await enter('metrics');
      return options.metrics ?? sampleMetrics(range);
    },
    async mark(input) {
      await enter('mark');
      marked.push(input);
      const row: DeployRow = { id: `d-new-${String(next++)}`, envId: input.envId, version: input.version, deployedBy: input.deployedBy ?? 'demo', source: 'manual', atMs: FAKE_NOW, message: null, firstIncident: undefined };
      rows = [...rows, row];
      return row;
    },
  };
}
