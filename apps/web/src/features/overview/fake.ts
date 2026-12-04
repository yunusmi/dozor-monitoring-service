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

const svc = (s: Omit<OverviewService, 'days'> & { days?: readonly DayState[] }): OverviewService => ({ days: bars(), ...s });

/** The rows of the mockup A1. */
export const SAMPLE_OVERVIEW: OverviewSnapshot = {
  asOf: '2026-12-03T03:25:00Z',
  services: [
    svc({ id: 's-pay', name: 'payments-api', where: 'k8s · prod · 3 региона', checkKinds: ['HTTP', 'SSL'], state: 'critical', days: bars([89], [60]), p95Ms: null, uptimePct: 99.71 }),
    svc({ id: 's-pg', name: 'postgres-main', where: 'агент acme-dc-1', checkKinds: ['Postgres', 'TCP'], state: 'critical', days: bars([89]), p95Ms: null, uptimePct: 99.8 }),
    svc({ id: 's-web', name: 'checkout-web', where: 'Vercel', checkKinds: ['HTTP', 'SSL', 'DNS'], state: 'warning', days: bars([], [89]), p95Ms: 640, uptimePct: 99.93 }),
    svc({ id: 's-ord', name: 'orders-service', where: 'k8s · prod', checkKinds: ['HTTP', 'K8s'], state: 'ok', p95Ms: 88, uptimePct: 100 }),
    svc({ id: 's-redis', name: 'redis-cache', where: 'агент acme-dc-1', checkKinds: ['Redis'], state: 'ok', days: bars([], [40]), p95Ms: 2, uptimePct: 99.99 }),
    svc({ id: 's-rmq', name: 'rabbitmq', where: 'агент acme-dc-1', checkKinds: ['AMQP', 'очереди'], state: 'ok', p95Ms: 6, uptimePct: 100 }),
    svc({ id: 's-kafka', name: 'events-kafka', where: 'агент acme-dc-2', checkKinds: ['Kafka', 'lag'], state: 'ok', days: bars([], [41, 42]), p95Ms: null, uptimePct: 99.98 }),
    svc({ id: 's-bill', name: 'billing-nightly', where: 'cron heartbeat · 02:00', checkKinds: ['Heartbeat'], state: 'ok', p95Ms: null, uptimePct: 100 }),
    svc({ id: 's-auth', name: 'auth.acme.io', where: 'SSL · истекает через 9 дн', checkKinds: ['SSL', 'DNS'], state: 'ok', p95Ms: 120, uptimePct: 100 }),
  ],
  incidents: [
    { id: 'inc-142', number: 142, title: 'payments-api: /health отвечает 503', startedAt: '2026-12-03T03:12:02Z', status: 'acknowledged', ackedByName: 'Аня К.', cause: 'postgres-main' },
  ],
  kpis: { servicesTotal: 30, servicesOk: 28, checksTotal: 142, mttaSeconds: 100, sslExpiring: 2, uptime30dPct: 99.94, sloTargetPct: 99.9 },
};

export const EMPTY_OVERVIEW: OverviewSnapshot = {
  asOf: '2026-12-03T03:25:00Z',
  services: [],
  incidents: [],
  kpis: { servicesTotal: 0, servicesOk: 0, checksTotal: 0, mttaSeconds: null, sslExpiring: 0, uptime30dPct: null, sloTargetPct: null },
};
