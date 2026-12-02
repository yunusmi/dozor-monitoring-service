// FAKE DATA of the demo mode (`vite --mode demo`, development only). Nothing here exists in a production build.
import type { DotStatus } from '@dozor/ui/status-dot';
import type { UptimeDay } from '@dozor/ui/uptime-bars';

export interface DemoService {
  readonly id: string;
  readonly name: string;
  readonly where: string;
  readonly status: DotStatus;
  /** p95 in ms, null when the service has no HTTP check. */
  readonly p95: number | null;
  /** Percent over 90 days. */
  readonly uptime: number;
  /** Index of the day (0 = 90 days ago) that was down, if any. */
  readonly downDay?: number;
}

export const DEMO_SERVICES: readonly DemoService[] = [
  { id: 'payments-api', name: 'payments-api', where: 'k8s · prod · 3 региона', status: 'problem', p95: null, uptime: 99.71, downDay: 89 },
  { id: 'postgres-main', name: 'postgres-main', where: 'agent acme-dc-1', status: 'problem', p95: null, uptime: 99.9, downDay: 89 },
  { id: 'checkout-web', name: 'checkout-web', where: 'Vercel', status: 'healthy', p95: 640, uptime: 100 },
  { id: 'orders-service', name: 'orders-service', where: 'k8s · prod', status: 'healthy', p95: 88, uptime: 100 },
  { id: 'redis-cache', name: 'redis-cache', where: 'agent acme-dc-1', status: 'healthy', p95: 2, uptime: 100 },
  { id: 'rabbitmq', name: 'rabbitmq', where: 'agent acme-dc-1', status: 'healthy', p95: 6, uptime: 99.98 },
  { id: 'events-kafka', name: 'events-kafka', where: 'agent acme-dc-2', status: 'degraded', p95: null, uptime: 99.4 },
];

export function uptimeDays(service: DemoService): UptimeDay[] {
  return Array.from({ length: 90 }, (_, i): UptimeDay => {
    if (service.downDay === i) return { state: 'down' };
    if (service.status === 'degraded' && (i === 60 || i === 61 || i === 75)) return { state: 'degraded' };
    return { state: 'up' };
  });
}

export const DEMO_INCIDENT = {
  id: 'INC-142',
  /** ISO times; the page formats them in the zone of the profile. */
  events: [
    { at: '2026-12-01T00:11:20Z', key: 'first', tone: 'key' as const },
    { at: '2026-12-01T00:12:01Z', key: 'grouped', tone: 'key' as const },
    { at: '2026-12-01T00:12:02Z', key: 'created', tone: 'plain' as const },
    { at: '2026-12-01T00:12:03Z', key: 'notified', tone: 'plain' as const },
    { at: '2026-12-01T00:13:44Z', key: 'acked', tone: 'done' as const },
    { at: '2026-12-01T00:14:30Z', key: 'status', tone: 'plain' as const },
  ],
  lastError: 'pg: connect ECONNREFUSED 10.0.4.12:5432\nagent: acme-dc-1 · 3/3 retries\ntimeout 5000 ms',
} as const;
