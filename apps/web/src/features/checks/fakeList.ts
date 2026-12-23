import { ApiError } from '../../app/public';
import type { AllChecksSource, ListedCheck, ServiceRef } from './allSource';
import type { LatestResult, SeenCert } from './cert';
import { FAKE_SERVICE } from './fake';

export type FakeListCall = 'services' | 'checks' | 'latest';

export interface FakeListOptions {
  /** Called before every call; return an Error to fail it. */
  fail?: (call: FakeListCall, serviceId?: string) => Error | null;
  services?: readonly ServiceRef[];
  checks?: Readonly<Record<string, readonly ListedCheck[]>>;
  /** K4: the decisive recent result of a check (default: none in the window). */
  latest?: (checkId: string, envId: string) => LatestResult | null;
  /** K4: the newest certificate the API served on the recent results of a check (default: none). */
  cert?: (checkId: string, envId: string) => SeenCert | null;
}

export interface FakeAllChecks extends AllChecksSource {
  readonly calls: { services: string[]; checks: { serviceId: string; envId: string }[]; latest: { checkId: string; envId: string; locations: readonly string[] }[] };
}

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ENVS = FAKE_SERVICE.envs.map((e) => e.envId);
const up = (n: number, down: readonly number[] = []): ('up' | 'down')[] => Array.from({ length: n }, (_, i) => (down.includes(i) ? 'down' : 'up'));

/** The services of the mockup G1 (PadelApp production). `gateway` is the service of the form's fake. */
export const SAMPLE_SERVICES: readonly ServiceRef[] = [
  { id: uuid(0xa02), name: 'auth', baseUrl: 'https://auth.padelapp.club', envIds: ENVS },
  { id: FAKE_SERVICE.id, name: FAKE_SERVICE.name, baseUrl: 'https://gateway.padelapp.club', envIds: ENVS },
  { id: uuid(0xa03), name: 'postgresql', baseUrl: null, envIds: ENVS },
  { id: uuid(0xa04), name: 'main', baseUrl: null, envIds: ENVS },
];

const base = (id: number, serviceId: string, kind: string, config: Record<string, unknown>, extra: Partial<ListedCheck> = {}): ListedCheck => ({
  id: uuid(id),
  serviceId,
  kind,
  config,
  severity: 'critical',
  intervalS: 30,
  timeoutMs: 5000,
  runFrom: ['fra', 'hel', 'msk'],
  envIds: null,
  minLocations: 2,
  stats: { p95Ms: 90, recent: up(24) },
  ...extra,
});

/** The SSL check of the sample (auth.padelapp.club): its certificate ends in 9 days. */
export const SAMPLE_SSL_CHECK = uuid(0xc12);

/**
 * K4 of the sample as the API serves it (T-350): the newest result of the SSL check warns, and its point carries the certificate
 * (issuer, expiry, the days the API counted, names, protocol). For the demo mode; tests pass their own.
 */
export function sampleSsl(now: Date = new Date()): Pick<FakeListOptions, 'latest' | 'cert'> {
  const at = new Date(now.getTime() - 3_600_000).toISOString();
  const validTo = new Date(now.getTime() + 9.5 * 86_400_000).toISOString();
  return {
    latest: (checkId) => (checkId === SAMPLE_SSL_CHECK ? { time: at, location: 'fra', outcome: 'fail', error: 'checks.ssl.warning', cert: null } : null),
    cert: (checkId) =>
      checkId === SAMPLE_SSL_CHECK ? { issuer: "Let's Encrypt R11", validTo, daysLeft: 9, san: ['auth.padelapp.club'], tls: 'TLSv1.3', at } : null,
  };
}

export function sampleListedChecks(): Record<string, ListedCheck[]> {
  return {
    [uuid(0xa02)]: [
      base(0xc11, uuid(0xa02), 'http', { method: 'GET', path: '/api', expect: { status: 200 } }),
      base(0xc12, uuid(0xa02), 'ssl', { host: 'auth.padelapp.club', port: 443, warn_days: 14, crit_days: 3 }, { intervalS: 21_600, runFrom: ['fra'], minLocations: 1, stats: null }),
    ],
    [FAKE_SERVICE.id]: [
      base(0xc01, FAKE_SERVICE.id, 'http', { method: 'GET', path: '/push-api/health', expect: { status: 200 } }, { stats: { p95Ms: 503, recent: up(24, [23]) } }),
    ],
    [uuid(0xa03)]: [
      base(0xc21, uuid(0xa03), 'postgres', { host: 'rc1a-pg.mdb.yandexcloud.net', port: 6432, db: 'padel', user: 'monitor_ro', password: { secret: 'pg-monitor-password' }, ssl: true, reject_unauthorized: false }, { runFrom: [`agent:${uuid(0xb01)}`], minLocations: 1 }),
    ],
    [uuid(0xa04)]: [
      base(0xc31, uuid(0xa04), 'node', { url: 'http://10.0.0.5:9100', disk: [80, 95], mem: [85, 95], cpu: [90, null] }, { intervalS: 60, runFrom: [`agent:${uuid(0xb01)}`], minLocations: 1, stats: null }),
    ],
  };
}

/** Stand-in for the API of G1 (tests, demo mode). */
export function createFakeAllChecksSource(options: FakeListOptions = {}): FakeAllChecks {
  const calls: FakeAllChecks['calls'] = { services: [], checks: [], latest: [] };
  const services = options.services ?? SAMPLE_SERVICES;
  const checks = options.checks ?? sampleListedChecks();
  return {
    calls,
    latest(checkId, envId, _signal, locations) {
      calls.latest.push({ checkId, envId, locations });
      const failure = options.fail?.('latest', checkId) ?? null;
      if (failure !== null) return Promise.reject(failure);
      return Promise.resolve({ result: options.latest?.(checkId, envId) ?? null, cert: options.cert?.(checkId, envId) ?? null });
    },
    services(envId) {
      calls.services.push(envId);
      const failure = options.fail?.('services') ?? null;
      return failure === null ? Promise.resolve(services) : Promise.reject(failure);
    },
    checks(serviceId, envId) {
      calls.checks.push({ serviceId, envId });
      const failure = options.fail?.('checks', serviceId) ?? null;
      if (failure !== null) return Promise.reject(failure);
      const found = checks[serviceId];
      return found === undefined ? Promise.reject(new ApiError({ code: 'not_found', status: 404, message: 'gone' })) : Promise.resolve(found);
    },
  };
}
