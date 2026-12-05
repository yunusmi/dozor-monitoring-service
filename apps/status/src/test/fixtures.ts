// Public API answers for the tests (shapes of @dozor/contracts/public). NOW is fixed; days run back from it.
import type { PublicComponent, PublicIncident, PublicStatus } from '../lib/api';

export const NOW = new Date('2026-11-20T12:00:00Z');

export const ID = {
  payments: '0190a000-0000-7000-8000-000000000001',
  site: '0190a000-0000-7000-8000-000000000002',
  api: '0190a000-0000-7000-8000-000000000003',
  openIncident: '0190a000-0000-7000-8000-000000000010',
  pastIncident: '0190a000-0000-7000-8000-000000000011',
  maintenance: '0190a000-0000-7000-8000-000000000020',
  upcoming: '0190a000-0000-7000-8000-000000000021',
} as const;

function day(offset: number, now: Date): string {
  const date = new Date(now);
  date.setUTCDate(date.getUTCDate() - offset);
  return date.toISOString().slice(0, 10);
}

/** 90 days ending at `now`; `down` / `degraded` are offsets from today (0 = today). */
export function days(now: Date, down: number[] = [], degraded: number[] = []): PublicComponent['days'] {
  return Array.from({ length: 90 }, (_, i) => {
    const offset = 89 - i;
    const state = down.includes(offset) ? 'partial_outage' : degraded.includes(offset) ? 'degraded' : 'operational';
    return { date: day(offset, now), uptime: state === 'operational' ? 100 : state === 'degraded' ? 99.5 : 97.25, state } as const;
  });
}

export function components(now: Date, outage: boolean): PublicComponent[] {
  return [
    { id: ID.payments, name: 'Оплата картой', state: outage ? 'partial_outage' : 'operational', uptime_90d: 99.71, days: days(now, outage ? [0] : [], [29]) },
    { id: ID.site, name: 'Сайт и личный кабинет', state: outage ? 'degraded' : 'operational', uptime_90d: 99.93, days: days(now, [], outage ? [0] : []) },
    { id: ID.api, name: 'API', state: 'operational', uptime_90d: 100, days: days(now) },
  ];
}

export const OPEN_INCIDENT: PublicIncident = {
  id: ID.openIncident,
  title: 'Оплата картой',
  state: 'identified',
  started_at: '2026-11-20T03:11:00Z',
  resolved_at: null,
  updates: [
    { state: 'investigating', message: 'Разбираемся.', at: '2026-11-20T03:12:00Z' },
    { state: 'identified', message: 'Мы нашли причину: недоступна основная база платежей.', at: '2026-11-20T03:14:00Z' },
  ],
};

export const PAST_INCIDENT: PublicIncident = {
  id: ID.pastIncident,
  title: 'Уведомления',
  state: 'resolved',
  started_at: '2026-11-18T10:00:00Z',
  resolved_at: '2026-11-18T10:42:00Z',
  updates: [{ state: 'resolved', message: 'Задержки писем устранены.', at: '2026-11-18T10:42:00Z' }],
};

export function status(kind: 'operational' | 'outage' | 'maintenance', now: Date): PublicStatus {
  const ahead = (hours: number): string => new Date(now.getTime() + hours * 3_600_000).toISOString();
  if (kind === 'outage') return { state: 'partial_outage', incidents: [OPEN_INCIDENT], maintenance: [] };
  if (kind === 'maintenance')
    return {
      state: 'maintenance',
      incidents: [],
      maintenance: [
        { id: ID.maintenance, title: 'Обновление API-шлюза', starts_at: ahead(-1), ends_at: ahead(1), message: 'Возможны короткие паузы.' },
        { id: ID.upcoming, title: 'Перенос базы', starts_at: ahead(48), ends_at: ahead(50), message: '' },
      ],
    };
  return { state: 'operational', incidents: [], maintenance: [] };
}
