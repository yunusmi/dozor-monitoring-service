import type { DayState, OverviewService, OverviewSnapshot, OverviewSource } from './source';

export interface FakeOverview extends OverviewSource {
  readonly calls: { envId: string | null }[];
  /** What a pushed event does: tells the subscribers that the data may have changed. */
  emit(): void;
  set(next: OverviewSnapshot): void;
}

export interface FakeOverviewOptions {
  delayMs?: number;
  fail?: () => Error | null;
}

/** Stand-in for the missing API (tests, demo mode). */
export function createFakeOverviewSource(initial: OverviewSnapshot, options: FakeOverviewOptions = {}): FakeOverview {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const calls: { envId: string | null }[] = [];
  return {
    calls,
    emit: () => { for (const l of [...listeners]) l(); },
    set: (next) => { snapshot = next; },
    async load(request) {
      calls.push(request);
      if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
      const failure = options.fail?.() ?? null;
      if (failure !== null) throw failure;
      return snapshot;
    },
    subscribe(onChange) {
      listeners.add(onChange);
      return () => { listeners.delete(onChange); };
    },
  };
}

function bars(down: readonly number[] = [], degraded: readonly number[] = []): DayState[] {
  return Array.from({ length: 90 }, (_, i) => (down.includes(i) ? 'down' : degraded.includes(i) ? 'degraded' : 'up'));
}

type Spec = Omit<OverviewService, 'days' | 'regions' | 'agents'> & { days?: readonly DayState[]; regions?: readonly string[]; agents?: readonly string[] };
const svc = ({ agents = [], regions = [], ...s }: Spec): OverviewService => ({ days: bars(), regions, agents: agents.map((name) => ({ id: `agent-${name}`, name })), ...s });
const ALL_REGIONS = ['fra', 'hel', 'msk'];

/** The rows of the mockup A1 ("где" is built from agents and regions now: the API has no free-text place). */
export const SAMPLE_OVERVIEW: OverviewSnapshot = {
  asOf: '2026-12-03T03:25:00Z',
  truncated: false,
  services: [
    svc({ id: 's-pay', name: 'payments-api', regions: ALL_REGIONS, checkKinds: ['http', 'ssl'], state: 'critical', days: bars([89], [60]), p95Ms: null, uptimePct: 99.71 }),
    svc({ id: 's-pg', name: 'postgres-main', agents: ['acme-dc-1'], checkKinds: ['postgres', 'tcp'], state: 'critical', days: bars([89]), p95Ms: null, uptimePct: 99.8 }),
    svc({ id: 's-web', name: 'checkout-web', regions: ['fra'], checkKinds: ['http', 'ssl', 'dns'], state: 'warning', days: bars([], [89]), p95Ms: 640, uptimePct: 99.93 }),
    svc({ id: 's-ord', name: 'orders-service', regions: ['fra', 'hel'], checkKinds: ['http', 'k8s'], state: 'ok', p95Ms: 88, uptimePct: 100 }),
    svc({ id: 's-redis', name: 'redis-cache', agents: ['acme-dc-1'], checkKinds: ['redis'], state: 'ok', days: bars([], [40]), p95Ms: 2, uptimePct: 99.99 }),
    svc({ id: 's-rmq', name: 'rabbitmq', agents: ['acme-dc-1'], checkKinds: ['rabbitmq'], state: 'ok', p95Ms: 6, uptimePct: 100 }),
    svc({ id: 's-kafka', name: 'events-kafka', agents: ['acme-dc-2'], checkKinds: ['kafka'], state: 'ok', days: bars([], [41, 42]), p95Ms: null, uptimePct: 99.98 }),
    svc({ id: 's-bill', name: 'billing-nightly', checkKinds: ['heartbeat'], state: 'ok', p95Ms: null, uptimePct: 100 }),
    svc({ id: 's-auth', name: 'auth.acme.test', regions: ALL_REGIONS, checkKinds: ['ssl', 'dns'], state: 'ok', p95Ms: 120, uptimePct: 100 }),
  ],
  incidents: [
    {
      id: 'inc-142',
      number: 142,
      title: 'payments-api: /health отвечает 503',
      serviceId: 's-pay',
      startedAt: '2026-12-03T03:12:02Z',
      status: 'acknowledged',
      ackedAt: '2026-12-03T03:13:42Z',
      ackedByName: 'Аня К.',
      cause: { incidentId: 'inc-141', serviceId: 's-pg', name: 'postgres-main' },
    },
  ],
  kpis: { servicesTotal: 30, servicesOk: 28, openIncidents: 1, checksTotal: 142, mttaSeconds: 100, sslExpiring: 2, uptime30dPct: 99.94, sloTargetPct: 99.9 },
};

export const EMPTY_OVERVIEW: OverviewSnapshot = {
  asOf: '2026-12-03T03:25:00Z',
  truncated: false,
  services: [],
  incidents: [],
  kpis: { servicesTotal: 0, servicesOk: 0, openIncidents: 0, checksTotal: 0, mttaSeconds: null, sslExpiring: 0, uptime30dPct: null, sloTargetPct: null },
};

interface DemoEnv { readonly id: string; readonly key: string }

const DAY_MS = 86_400_000;
const STATES: readonly string[] = ['ok', 'warning', 'critical', 'no_data', 'maintenance'];
/** The check kind a service of this type has when the fake lists no checks for it (the services fake details only gateway and auth). */
const KIND_OF_TYPE: Readonly<Record<string, string>> = { http: 'http', postgres: 'postgres', redis: 'redis', rabbitmq: 'rabbitmq', kafka: 'kafka', server: 'tcp', cron: 'heartbeat' };

/**
 * The overview of the demo, read from the demo's own fakes the way the API builds it from the data: the services with their checks
 * (features/services) and the open incidents (features/incidents). So the banner opens the incident of the list, a row opens its service,
 * and the badge of the menu, the KPI and the list agree. The 90-day bars are drawn from the incidents of the last days.
 */
export function createDemoOverviewSource(envs: readonly DemoEnv[], orgId: string): OverviewSource {
  return {
    async load({ envId }, signal) {
      const [{ loadDemoServices }, { loadDemoIncidents }] = await Promise.all([import('../services/useSource'), import('../incidents/useSource')]);
      const [services, incidents] = await Promise.all([loadDemoServices(envs), loadDemoIncidents()]);
      const now = Date.now();
      const rows = await services.list(envId, signal);
      const page = await incidents.list({ view: 'all', envId, assignee: null, from: null, cursor: null, signal });
      const open = page.items.filter((i) => i.status !== 'resolved');
      const members = await incidents.members(orgId, signal);
      const sslChecks = new Set<string>();
      let checksTotal = 0;
      const list = await Promise.all(rows.map(async (s, index): Promise<OverviewService> => {
        const checks = await services.checks(s.id, envId, signal);
        checksTotal += Math.max(checks.length, s.summary?.checks ?? 0);
        for (const c of checks) if (c.kind === 'ssl') sslChecks.add(c.id);
        const places = [...new Set(checks.flatMap((c) => c.runFrom))].sort();
        const p95 = checks.map((c) => c.stats?.p95Ms ?? null).filter((v): v is number => v !== null);
        const days: DayState[] = Array.from({ length: 90 }, (_, d) => {
          const day = now - (89 - d) * DAY_MS;
          const hit = page.items.find((i) => i.root_service_id === s.id && Math.abs(Date.parse(i.started_at) - day) < DAY_MS / 2);
          if (hit !== undefined) return hit.severity === 'critical' ? 'down' : 'degraded';
          // a quiet history: now and then a degraded day, most services none
          return (d * 11 + index * 37) % 97 === 0 ? 'degraded' : 'up';
        });
        const state = s.summary?.state ?? 'no_data';
        return {
          id: s.id,
          name: s.name,
          state: STATES.includes(state) ? (state as OverviewService['state']) : 'no_data',
          checkKinds: checks.length > 0 ? [...new Set(checks.map((c) => c.kind))] : [KIND_OF_TYPE[s.type] ?? s.type],
          regions: places.filter((p) => !p.startsWith('agent:')),
          agents: places.filter((p) => p.startsWith('agent:')).map((p) => ({ id: p.slice('agent:'.length), name: p.slice('agent:'.length) })),
          days,
          p95Ms: p95.length === 0 ? null : Math.max(...p95),
          uptimePct: Math.round((100 - days.filter((x) => x === 'down').length * 0.09 - days.filter((x) => x === 'degraded').length * 0.02) * 100) / 100,
        };
      }));
      const acked = page.items.filter((i) => i.acked_at !== null);
      const mtta = acked.length === 0 ? null : Math.round(acked.reduce((sum, i) => sum + (Date.parse(i.acked_at ?? i.started_at) - Date.parse(i.started_at)) / 1000, 0) / acked.length);
      const uptimes = list.map((s) => s.uptimePct).filter((v): v is number => v !== null);
      return {
        asOf: new Date(now).toISOString(),
        truncated: false,
        services: list,
        incidents: open.map((i) => ({
          id: i.id,
          number: i.number,
          title: i.title,
          serviceId: i.root_service_id,
          startedAt: i.started_at,
          status: i.status,
          ackedAt: i.acked_at,
          ackedByName: members.find((m) => m.user_id === i.acked_by)?.name ?? null,
          cause: null,
        })),
        kpis: {
          servicesTotal: list.length,
          servicesOk: list.filter((s) => s.state === 'ok').length,
          openIncidents: open.length,
          checksTotal,
          mttaSeconds: mtta,
          sslExpiring: open.filter((i) => i.root_check_id !== null && sslChecks.has(i.root_check_id)).length,
          uptime30dPct: uptimes.length === 0 ? null : Math.round((uptimes.reduce((a, b) => a + b, 0) / uptimes.length) * 100) / 100,
          sloTargetPct: 99.9,
        },
      };
    },
    subscribe() {
      return () => undefined;
    },
  };
}
