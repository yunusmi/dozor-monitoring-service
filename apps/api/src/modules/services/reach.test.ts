// The pure part of reach.ts (T-213): which checks a change moved onto unconfirmed hosts, how the company is counted, and the refusal.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/index.ts';
import type { StoredCheck } from '../checks/store.ts';
import type { VerifiedDomain } from '../domains/name.ts';
import { countUnconfirmed, hostsByCheck, judgeMoved, newlyUnconfirmed, REACH_OPTIONS } from './reach.ts';
import type { StoredService } from './store.ts';

const at = new Date(0);
const check = (id: string, over: Partial<StoredCheck> = {}): StoredCheck => ({
  id,
  serviceId: 's1',
  kind: 'http',
  config: {},
  intervalS: 300,
  timeoutMs: 5000,
  severity: 'critical',
  runFrom: ['fra'],
  envIds: null,
  flapN: 2,
  flapM: 3,
  minLocations: 1,
  heartbeatTokenEnc: null,
  createdAt: at,
  updatedAt: at,
  ...over,
});
const service = (id: string, envs: [string, string | null, boolean][]): StoredService => ({
  id,
  name: id,
  type: 'http',
  ownerTeam: null,
  managedBy: null,
  createdAt: at,
  envs: envs.map(([envId, baseUrl, enabled]) => ({ envId, baseUrl, addressVia: 'cloud' as const, enabled })),
  deps: [],
});
const example: VerifiedDomain = { domain: 'example.com', method: 'dns' };
const same = (list: readonly VerifiedDomain[]) => ({ now: list, before: list });

function errorOf(run: () => void): ApiError | null {
  try {
    run();
    return null;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
}

describe('hostsByCheck', () => {
  it('the hosts of each check with the given service rows and live environments; a check without its service is left out', () => {
    const services = new Map([['s1', service('s1', [['prod', 'https://A.example.com', true], ['dev', 'https://b.other.org', true], ['old', 'https://c.other.org', true]])]]);
    const hosts = hostsByCheck([check('h'), check('own', { envIds: ['dev'] }), check('tcp', { kind: 'tcp', config: { host: 'db.other.org' } }), check('lost', { serviceId: 'gone' })], services, ['prod', 'dev']);
    expect(hosts.get('h')?.sort()).toEqual(['a.example.com', 'b.other.org']);
    expect(hosts.get('own')).toEqual(['b.other.org']);
    expect(hosts.get('tcp')).toEqual(['db.other.org']);
    expect(hosts.has('lost')).toBe(false);
  });
});

describe('newlyUnconfirmed', () => {
  it('a new host no confirmed domain covers is moved; a covered one is not', () => {
    expect(newlyUnconfirmed(['a.example.com', 'b.other.org'], ['a.example.com'], same([example]))).toBe('b.other.org');
    expect(newlyUnconfirmed(['a.example.com', 'z.example.com'], ['a.example.com'], same([example]))).toBeUndefined();
  });

  it('an unconfirmed host it already reached is not judged again; a host whose domain was deleted is', () => {
    expect(newlyUnconfirmed(['b.other.org'], ['b.other.org'], same([example]))).toBeUndefined();
    expect(newlyUnconfirmed(['a.example.com'], ['a.example.com'], { now: [], before: [example] })).toBe('a.example.com');
    // Another confirmed domain still covers it: nothing moved.
    expect(newlyUnconfirmed(['a.example.com'], ['a.example.com'], { now: [{ domain: 'a.example.com', method: 'file' }], before: [example] })).toBeUndefined();
  });

  it('the empty host (an address that does not parse) is never covered: new, it is moved', () => {
    expect(newlyUnconfirmed([''], [], same([example]))).toBe('');
    expect(newlyUnconfirmed([], ['b.other.org'], same([]))).toBeUndefined();
  });
});

describe('countUnconfirmed', () => {
  const services = new Map([['s1', service('s1', [['prod', 'https://a.example.com', true], ['dev', 'https://b.other.org', true]])]]);
  const company = [
    check('http-both'),
    check('http-prod', { envIds: ['prod'] }),
    check('tcp-other', { kind: 'tcp', config: { host: 'db.other.org' } }),
    check('agent-only', { kind: 'tcp', config: { host: 'db.other.org' }, runFrom: ['agent:x'] }),
    check('beat', { kind: 'heartbeat', runFrom: [] }),
    check('lost', { serviceId: 'gone' }),
  ];

  it('counts cloud checks with an unconfirmed host and the checks whose service is missing (fail closed)', () => {
    const count = countUnconfirmed(company, 100, services, ['prod', 'dev'], [example]);
    expect([...count.counted].sort()).toEqual(['http-both', 'lost', 'tcp-other']);
    expect(count).toMatchObject({ count: 3, over: false });
  });

  it('only the first `scan` rows are looked at; one more row and the company is over', () => {
    expect(countUnconfirmed(company, 6, services, ['prod', 'dev'], [example]).over).toBe(false);
    const cut = countUnconfirmed(company, 2, services, ['prod', 'dev'], [example]);
    expect(cut).toMatchObject({ count: 1, over: true });
  });
});

describe('judgeMoved', () => {
  const limits = REACH_OPTIONS.limits;
  const counted = (ids: string[], over = false) => ({ count: ids.length, counted: new Set(ids), over });
  const fill = (n: number) => Array.from({ length: n }, (_, i) => `c${String(i)}`);

  it('exactly the minimum interval passes; one second less is domain_not_verified on the interval of the checks module', () => {
    expect(errorOf(() => judgeMoved([{ check: check('m', { intervalS: limits.minIntervalSeconds }), host: 'b.other.org' }], counted(['m']), same([])))).toBeNull();
    const short = errorOf(() => judgeMoved([{ check: check('m', { intervalS: limits.minIntervalSeconds - 1 }), host: 'b.other.org' }], counted(['m']), same([])));
    expect(short).toMatchObject({ code: 'domain_not_verified', field: 'body.interval_s' });
  });

  it('the check itself is not among the others: at the cap including it passes, one more is limit_reached', () => {
    const cap = limits.maxChecksPerCompany;
    expect(errorOf(() => judgeMoved([{ check: check('m'), host: 'b.other.org' }], counted([...fill(cap - 1), 'm']), same([])))).toBeNull();
    expect(errorOf(() => judgeMoved([{ check: check('m'), host: 'b.other.org' }], counted([...fill(cap), 'm']), same([])))?.code).toBe('limit_reached');
    // A check that was not counted (not read) counts all the others.
    expect(errorOf(() => judgeMoved([{ check: check('m'), host: 'b.other.org' }], counted(fill(cap)), same([])))?.code).toBe('limit_reached');
  });

  it('over the scan the others are at least the cap (fail closed), even when few were counted', () => {
    expect(errorOf(() => judgeMoved([{ check: check('m'), host: 'b.other.org' }], counted(['m'], true), same([])))?.code).toBe('limit_reached');
  });

  it('every moved check is judged, the first refusal wins; nothing moved is never refused', () => {
    const moved = [
      { check: check('ok'), host: 'b.other.org' },
      { check: check('fast', { intervalS: 60 }), host: 'c.other.org' },
    ];
    expect(errorOf(() => judgeMoved(moved, counted(['ok', 'fast']), same([])))?.code).toBe('domain_not_verified');
    expect(errorOf(() => judgeMoved([], counted(fill(500), true), same([])))).toBeNull();
  });

  it('malformed numbers are never allowed', () => {
    for (const intervalS of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(errorOf(() => judgeMoved([{ check: check('m', { intervalS }), host: 'b.other.org' }], counted(['m']), same([])))?.code).toBe('validation_failed');
    }
  });
});
