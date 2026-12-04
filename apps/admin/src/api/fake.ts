// A fake operator API for development and tests (data of the Q4/Q5 mockups). It answers like the assumed real one (types.ts) and checks
// the credential FORMAT only (dz_op_ + 43 base64url, as operator.ts); it knows no registry. It is wired by main.tsx in dev builds only.
import { isOperatorCredential } from '../auth/credential';
import { AdminApiError, type AdminApi, type AdminRequest, type RegionFilter } from './types';

export const FAKE_HEALTH: unknown = {
  state: 'degraded',
  components: [
    { name: 'api', state: 'ok' },
    { name: 'workers_checks', state: 'ok' },
    { name: 'notifier', state: 'ok' },
    { name: 'scheduler', state: 'ok' },
    { name: 'postgres', state: 'ok' },
    { name: 'timescale', state: 'ok' },
    { name: 'redis', state: 'ok' },
    { name: 'agents', state: 'degraded', code: 'agent_offline' },
    { name: 'queue_webhooks', state: 'degraded', code: 'queue_failures' },
    { name: 'backups', state: 'unknown', code: 'timeout' },
  ],
};

export const FAKE_COMPANIES: unknown = {
  totals: { companies: 1284, activeCompanies7d: 812, alerts24h: 3920, checksPerMinute: 41000 },
  companies: [
    { id: 'c1', name: 'PadelApp', slug: 'padelapp', members: 6, region: 'ru', checks: 41, incidents30d: 4, state: 'active', flags: [] },
    { id: 'c2', name: 'Kinetic Labs', slug: 'kinetic', members: 24, region: 'eu', checks: 480, incidents30d: 19, state: 'active', flags: [] },
    { id: 'c3', name: 'Сервис-Поток', slug: 'servpotok', members: 9, region: 'ru', checks: 96, incidents30d: 7, state: 'noisy_alerts', flags: [] },
    { id: 'c4', name: 'nomad-dev', slug: 'nomad', members: 1, region: 'eu', checks: 20, incidents30d: 0, state: 'inactive_30d', flags: [] },
    { id: 'c5', name: 'Ромашка Ритейл', slug: 'romashka', members: 14, region: 'ru', checks: 88, incidents30d: 2, state: 'active', flags: [] },
    { id: 'c6', name: 'scan-bot-4471', slug: 'scan4471', members: 1, region: 'eu', checks: 200, incidents30d: 0, state: 'active', flags: ['port_scan', 'check_burst'] },
  ],
};

export interface FakeApiOptions {
  readonly health?: unknown;
  readonly companies?: unknown;
}

function authorize(request: AdminRequest): void {
  if (!isOperatorCredential(request.credential)) throw new AdminApiError('unauthenticated');
}

function get(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

export function createFakeAdminApi(options: FakeApiOptions = {}): AdminApi {
  const health = 'health' in options ? options.health : FAKE_HEALTH;
  const companies = 'companies' in options ? options.companies : FAKE_COMPANIES;
  return {
    health(request) {
      authorize(request);
      return Promise.resolve(health);
    },
    companies(request, query: { readonly region: RegionFilter }) {
      authorize(request);
      const rows = get(companies, 'companies');
      if (query.region === 'all' || !Array.isArray(rows)) return Promise.resolve(companies);
      const inRegion: unknown[] = rows.filter((row: unknown) => get(row, 'region') === query.region);
      return Promise.resolve({ totals: get(companies, 'totals'), companies: inRegion });
    },
  };
}
