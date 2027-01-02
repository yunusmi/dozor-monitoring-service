// A fake operator API for tests (data of the Q4/Q5 mockups in the shapes of `@dozor/contracts/admin`). It checks the credential FORMAT
// only and knows no registry. It is NOT wired into the app (main.tsx uses http.ts in every build); keep it out of runtime imports.
import { isOperatorCredential } from '../auth/credential';
import { AdminApiError, type AdminApi, type AdminRequest, type FlagTarget, type PageQuery, type RegionFilter, type SignupFlag } from './types';

export const FAKE_ORG = {
  company: '0b6f2c1e-1111-4a8e-9a51-000000000001',
  kinetic: '0b6f2c1e-1111-4a8e-9a51-000000000002',
  potok: '0b6f2c1e-1111-4a8e-9a51-000000000003',
  nomad: '0b6f2c1e-1111-4a8e-9a51-000000000004',
  romashka: '0b6f2c1e-1111-4a8e-9a51-000000000005',
  scanner: '0b6f2c1e-1111-4a8e-9a51-000000000006',
} as const;

const AT = '2026-12-24T09:00:00.000Z';

export const FAKE_HEALTH: unknown = {
  state: 'degraded',
  components: [
    { name: 'api', state: 'ok', code: null },
    { name: 'postgres', state: 'ok', code: null },
    { name: 'agents', state: 'degraded', code: 'agents_offline' },
    { name: 'scheduler', state: 'ok', code: null },
    { name: 'queue_notify', state: 'degraded', code: 'outbox_late' },
    { name: 'backups', state: 'unknown', code: 'timeout' },
  ],
  unmonitored: ['workers', 'notifier', 'redis', 'rabbitmq', 'disk'],
  checked_at: AT,
};

const row = (id: string, name: string, slug: string, region: 'ru' | 'eu', members: number, checks: number, incidents: number, state: string, flags: SignupFlag[] = []) => ({
  id,
  name,
  slug,
  region,
  created_at: '2026-01-10T10:00:00.000Z',
  deleting: false,
  members,
  checks,
  incidents,
  alerts: incidents * 3,
  last_seen_at: AT,
  last_audit_at: AT,
  state,
  flags,
});

export const FAKE_TOTALS = {
  companies: 1284,
  companies_new: 86,
  new_days: 30,
  companies_deleting: 3,
  active_by_sessions: 812,
  active_by_changes: 790,
  active_days: 7,
  deliveries: [
    { channel: 'push', status: 'sent', deliveries: 2391 },
    { channel: 'telegram', status: 'sent', deliveries: 1333 },
    { channel: 'email', status: 'sent', deliveries: 180 },
    { channel: 'email', status: 'failed', deliveries: 16 },
  ],
  deliveries_hours: 24,
  load: [
    { region: 'ru', checks: 2100, runs_per_minute: 23780 },
    { region: 'eu', checks: 1500, runs_per_minute: 17220 },
  ],
};

export const FAKE_COMPANIES: unknown = {
  totals: FAKE_TOTALS,
  companies: [
    row(FAKE_ORG.company, 'CompanyApp', 'companyapp', 'ru', 6, 41, 4, 'active'),
    row(FAKE_ORG.kinetic, 'Kinetic Labs', 'kinetic', 'eu', 24, 480, 19, 'active'),
    row(FAKE_ORG.potok, 'Сервис-Поток', 'servpotok', 'ru', 9, 96, 7, 'noisy_alerts'),
    row(FAKE_ORG.nomad, 'nomad-dev', 'nomad', 'eu', 1, 20, 0, 'inactive'),
    row(FAKE_ORG.romashka, 'Ромашка Ритейл', 'romashka', 'ru', 14, 88, 2, 'active'),
    row(FAKE_ORG.scanner, 'scan-bot-4471', 'scan4471', 'eu', 1, 200, 0, 'active', ['port_scan', 'check_burst']),
  ],
  next_cursor: null,
  window_days: 30,
};

export const FAKE_SIGNUPS: unknown = {
  items: [
    {
      org_id: FAKE_ORG.scanner,
      created_at: AT,
      address_known: true,
      companies_from_address: 4,
      checks_in_first_window: 200,
      refused_targets: null,
      flags: ['many_companies_same_address', 'check_burst'],
    },
    {
      org_id: FAKE_ORG.company,
      created_at: '2026-12-23T12:00:00.000Z',
      address_known: false,
      companies_from_address: null,
      checks_in_first_window: 5,
      refused_targets: null,
      flags: [],
    },
  ],
  next_cursor: null,
  thresholds: { companies_per_address: 3, checks_in_first_window: 100, refused_targets: 20, first_window_hours: 1, lookback_days: 30 },
};

export interface FakeApiOptions {
  readonly health?: unknown;
  readonly companies?: unknown;
  readonly signups?: unknown;
  /** The open flags at the start (org/flag pairs); default: the two of the scanner. */
  readonly openFlags?: readonly FlagTarget[];
}

function authorize(request: AdminRequest): void {
  if (!isOperatorCredential(request.credential)) throw new AdminApiError('unauthenticated');
}

function get(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

/** The fake with its open flags kept in memory, so PUT and DELETE change what the next read shows. */
export function createFakeAdminApi(options: FakeApiOptions = {}): AdminApi {
  const health = 'health' in options ? options.health : FAKE_HEALTH;
  const companies = 'companies' in options ? options.companies : FAKE_COMPANIES;
  const signups = 'signups' in options ? options.signups : FAKE_SIGNUPS;
  const open = new Map<string, FlagTarget>();
  for (const target of options.openFlags ?? [{ org: FAKE_ORG.scanner, flag: 'port_scan' }, { org: FAKE_ORG.scanner, flag: 'check_burst' }]) {
    open.set(`${target.org}/${target.flag}`, target);
  }
  return {
    limits(request, org) {
      authorize(request);
      const rows = get(companies, 'companies');
      const match: unknown = Array.isArray(rows) ? rows.find((item: unknown) => get(item, 'id') === org) : undefined;
      if (!match) throw new AdminApiError('not_found');
      return Promise.resolve({ org_id: org, checks_total: get(match, 'checks'), max_unverified_checks: 20, min_interval_seconds: 300, unverified_checks: null });
    },
    regions(request) {
      authorize(request);
      return Promise.resolve({ items: FAKE_TOTALS.load.map((row) => ({ ...row, probes: null })), checked_at: '2026-12-24T09:00:00.000Z' });
    },
    health(request) {
      authorize(request);
      return Promise.resolve(health);
    },
    companies(request, query: PageQuery & { readonly region: RegionFilter }) {
      authorize(request);
      const rows = get(companies, 'companies');
      if (query.region === 'all' || !Array.isArray(rows)) return Promise.resolve(companies);
      const inRegion: unknown[] = rows.filter((item: unknown) => get(item, 'region') === query.region);
      const answer = typeof companies === 'object' && companies !== null ? companies : {};
      return Promise.resolve({ ...answer, companies: inRegion });
    },
    audit(request) {
      authorize(request);
      return Promise.resolve({ items: [], next_cursor: null });
    },
    signups(request) {
      authorize(request);
      return Promise.resolve(signups);
    },
    abuseFlags(request) {
      authorize(request);
      const items = [...open.values()].map((target) => ({ org_id: target.org, flag: target.flag, created_at: AT, cleared_at: null, cleared_by: null }));
      return Promise.resolve({ items, truncated: false });
    },
    setFlag(request, target) {
      authorize(request);
      open.set(`${target.org}/${target.flag}`, target);
      return Promise.resolve({ org_id: target.org, flag: target.flag, created_at: AT, cleared_at: null, cleared_by: null });
    },
    clearFlag(request, target) {
      authorize(request);
      if (!open.delete(`${target.org}/${target.flag}`)) return Promise.reject(new AdminApiError('not_found'));
      return Promise.resolve();
    },
  };
}
