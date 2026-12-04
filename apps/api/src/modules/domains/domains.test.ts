// Rules of the domains module without a database: the routes, the form of a domain and what it covers, the challenge, the look-up
// (SSRF: which addresses are ever dialled), the cooldown and the state after a look, the limits of unconfirmed domains.
// The HTTP way on a real database is domains.integration.ts.
import 'reflect-metadata';
import type { Dialer, DnsQuery, DnsTransport, HttpCheckResult } from '@dozor/checkers/cloud';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/index.ts';
import { checkRoutes, routesOfModule } from '../../app/route.ts';
import { expectedValue, FILE_PATH, instructionsOf, newChallenge, TXT_PREFIX } from './challenge.ts';
import { Domain } from './descriptors.ts';
import { checkUnverifiedDomainLimits, UNVERIFIED_DOMAIN_LIMITS } from './limits.ts';
import { apiModule } from './module.ts';
import { covers, DOMAIN_RULES, type DomainRules, isHostVerified, parseDomain } from './name.ts';
import { afterLook, cooldownLeft, VERIFY_POLICY, type VerifyPolicy } from './policy.ts';
import { fileOutcome, ProbeDomainVerifier, txtMatches } from './verifier.ts';
import { domainView } from './view.ts';

const CHALLENGE = 'A'.repeat(43);
const T0 = new Date(Date.UTC(2026, 11, 5, 12, 0, 0));
const at = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
const ACCEPT_UNICODE: DomainRules = { unicode: 'accept', coverage: { dns: 'subdomains', file: 'exact' } };

describe('routes', () => {
  it('every route passes the start-up checks; changes need the managing action, reading the company-level view', () => {
    const routes = routesOfModule(apiModule.module);
    expect(() => checkRoutes(routes)).not.toThrow();
    const byId = Object.fromEntries(routes.map((r) => [r.endpoint.id, r]));
    expect(Object.keys(byId).sort()).toEqual(['domains.create', 'domains.delete', 'domains.list', 'domains.verify']);
    expect(byId['domains.list']?.action).toBe('view');
    for (const id of ['domains.create', 'domains.verify', 'domains.delete']) {
      expect(byId[id]?.action).toBe('org.settings');
      expect(byId[id]?.endpoint.minRole).toBe('admin');
      expect(byId[id]?.endpoint.audited).toBe(true);
    }
    // Only people: no API token, agent or public way reaches a domain.
    for (const route of routes) expect(route.endpoint.auth.map((a) => a.kind).sort()).toEqual(['bearer', 'session']);
  });
});

describe('the form of a domain', () => {
  it('accepts public names, stores them lower case without the final dot', () => {
    expect(parseDomain('Example.COM', DOMAIN_RULES)).toEqual({ ok: true, domain: 'example.com' });
    expect(parseDomain('api.example.co.uk.', DOMAIN_RULES)).toEqual({ ok: true, domain: 'api.example.co.uk' });
    expect(parseDomain('a-b.example.com', DOMAIN_RULES)).toEqual({ ok: true, domain: 'a-b.example.com' });
  });

  it.each([
    ['', 'domain_invalid'],
    ['localhost', 'domain_invalid'],
    ['com', 'domain_invalid'],
    ['127.0.0.1', 'domain_invalid'],
    ['2130706433', 'domain_invalid'],
    ['0x7f.1', 'domain_invalid'],
    ['1.2.3.4.5', 'domain_invalid'],
    ['[::1]', 'domain_invalid'],
    ['::1', 'domain_invalid'],
    ['example.com:443', 'domain_invalid'],
    ['example.com/path', 'domain_invalid'],
    ['user@example.com', 'domain_invalid'],
    ['*.example.com', 'domain_invalid'],
    ['exa mple.com', 'domain_invalid'],
    [' example.com', 'domain_invalid'],
    ['example.com\n', 'domain_invalid'],
    ['exam​ple.com', 'domain_invalid'],
    ['-bad.example.com', 'domain_invalid'],
    ['bad-.example.com', 'domain_invalid'],
    ['under_score.example.com', 'domain_invalid'],
    ['a..example.com', 'domain_invalid'],
    ['example.com..', 'domain_invalid'],
    ['%65xample.com', 'domain_invalid'],
    [`${'a'.repeat(64)}.com`, 'domain_invalid'],
    [`${'a.'.repeat(126)}com`, 'domain_invalid'],
    ['service.internal', 'domain_special_use'],
    ['printer.local', 'domain_special_use'],
    ['db.localhost', 'domain_special_use'],
    ['router.home.arpa', 'domain_special_use'],
    ['x.onion', 'domain_special_use'],
    ['my.test', 'domain_special_use'],
    ['corp.lan', 'domain_special_use'],
    ['пример.рф', 'domain_unicode'],
    ['xn--e1afmkfd.xn--p1ai', 'domain_unicode'],
    ['ｅｘａｍｐｌｅ.com', 'domain_unicode'],
  ])('refuses %j (%s)', (input, reason) => {
    expect(parseDomain(input, DOMAIN_RULES)).toEqual({ ok: false, reason });
  });

  it('a name of exactly 253 characters is accepted, 254 is not', () => {
    const name253 = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
    expect(name253).toHaveLength(253);
    expect(parseDomain(name253, DOMAIN_RULES)).toEqual({ ok: true, domain: name253 });
    expect(parseDomain(`a${name253}`, DOMAIN_RULES)).toEqual({ ok: false, reason: 'domain_invalid' });
  });

  it('refuses what is not a string, and an input longer than a name without reading it', () => {
    for (const value of [undefined, null, 42, {}, ['example.com']]) expect(parseDomain(value, DOMAIN_RULES)).toEqual({ ok: false, reason: 'domain_invalid' });
    expect(parseDomain(`${'a'.repeat(10_000)}.com`, DOMAIN_RULES)).toEqual({ ok: false, reason: 'domain_invalid' });
  });

  it('with unicode accepted (Q-67), an IDN becomes punycode; special-use and IP spellings stay refused', () => {
    expect(parseDomain('пример.рф', ACCEPT_UNICODE)).toEqual({ ok: true, domain: 'xn--e1afmkfd.xn--p1ai' });
    expect(parseDomain('xn--e1afmkfd.xn--p1ai', ACCEPT_UNICODE)).toEqual({ ok: true, domain: 'xn--e1afmkfd.xn--p1ai' });
    expect(parseDomain('ｅｘａｍｐｌｅ.com', ACCEPT_UNICODE)).toEqual({ ok: true, domain: 'example.com' });
    expect(parseDomain('１２７.０.０.１', ACCEPT_UNICODE)).toEqual({ ok: false, reason: 'domain_invalid' });
    expect(parseDomain('db.ｌｏｃａｌ', ACCEPT_UNICODE)).toEqual({ ok: false, reason: 'domain_special_use' });
  });
});

describe('what a confirmed domain covers', () => {
  const dns = { domain: 'example.com', method: 'dns' } as const;
  const file = { domain: 'example.com', method: 'file' } as const;

  it('itself always; subdomains by the rule of its method; never a look-alike', () => {
    expect(covers(dns, 'example.com', DOMAIN_RULES)).toBe(true);
    expect(covers(dns, 'EXAMPLE.com.', DOMAIN_RULES)).toBe(true);
    expect(covers(dns, 'api.example.com', DOMAIN_RULES)).toBe(true);
    expect(covers(dns, 'a.b.example.com', DOMAIN_RULES)).toBe(true);
    expect(covers(file, 'example.com', DOMAIN_RULES)).toBe(true);
    expect(covers(file, 'api.example.com', DOMAIN_RULES)).toBe(false);
    for (const host of ['badexample.com', 'example.com.evil.net', 'example.co', 'com', '', '93.184.216.34']) {
      expect(covers(dns, host, DOMAIN_RULES)).toBe(false);
    }
    expect(covers(dns, 42 as unknown as string, DOMAIN_RULES)).toBe(false);
    expect(covers(dns, 'api.example.com', { ...DOMAIN_RULES, coverage: { dns: 'exact', file: 'exact' } })).toBe(false);
  });

  it('isHostVerified: one of the list is enough, an empty list none', () => {
    expect(isHostVerified([], 'example.com', DOMAIN_RULES)).toBe(false);
    expect(isHostVerified([file, { domain: 'other.org', method: 'dns' }], 'x.other.org', DOMAIN_RULES)).toBe(true);
  });
});

describe('the challenge', () => {
  it('is 32 random bytes in base64url, different every time', () => {
    const a = newChallenge();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newChallenge()).not.toBe(a);
    expect(newChallenge(() => Buffer.alloc(32, 0xff))).toBe('_'.repeat(42) + '8');
  });

  it('refuses a random source that gives the wrong length', () => {
    expect(() => newChallenge(() => Buffer.alloc(16))).toThrow(RangeError);
  });

  it('instructions: the TXT record below the domain, or the https file of the domain itself', () => {
    expect(instructionsOf('example.com', 'dns', CHALLENGE)).toEqual({ method: 'dns', target: `${TXT_PREFIX}.example.com`, content: `dozor-verification=${CHALLENGE}` });
    expect(instructionsOf('example.com', 'file', CHALLENGE)).toEqual({ method: 'file', target: `https://example.com${FILE_PATH}`, content: `dozor-verification=${CHALLENGE}` });
  });

  it('the view matches the contract', () => {
    const view = domainView({ id: '0190a5b0-0000-7000-8000-000000000001', domain: 'example.com', method: 'dns', challenge: CHALLENGE, verifiedAt: null, lastCheckedAt: null, createdAt: T0 });
    expect(Domain.safeParse(view).success).toBe(true);
    expect(view).toMatchObject({ verified: false, verified_at: null, last_checked_at: null });
  });
});

interface Recorded {
  readonly queries: DnsQuery[];
  readonly dials: { address: string; port: number }[];
}

function fakeNet(answers: Readonly<Record<string, readonly string[] | string>>): { dns: DnsTransport; dialer: Dialer; seen: Recorded } {
  const seen: Recorded = { queries: [], dials: [] };
  const dns: DnsTransport = {
    query: (query) => {
      seen.queries.push(query);
      const answer = answers[`${query.type} ${query.name}`];
      if (answer === undefined) return Promise.reject(Object.assign(new Error('no data'), { code: 'ENODATA' }));
      if (typeof answer === 'string') return Promise.reject(Object.assign(new Error('dns failure'), { code: answer }));
      return Promise.resolve(answer);
    },
  };
  const dialer: Dialer = {
    dial: (target) => {
      seen.dials.push({ address: target.address, port: target.port });
      return Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
    },
  };
  return { dns, dialer, seen };
}

function verifierWith(answers: Readonly<Record<string, readonly string[] | string>>, denyCidrs: readonly string[] = []) {
  const net = fakeNet(answers);
  return { verifier: new ProbeDomainVerifier({ timeoutMs: 2_000, denyCidrs, dns: net.dns, dialer: net.dialer, trust: { kind: 'system' } }), seen: net.seen };
}

describe('the look-up: DNS TXT', () => {
  const txtName = `TXT ${TXT_PREFIX}.example.com`;

  it('asks for the TXT record below the domain, through the resolvers of the machine, and finds the exact value', async () => {
    const { verifier, seen } = verifierWith({ [txtName]: ['v=spf1 -all', `  ${expectedValue(CHALLENGE)} `] });
    expect(await verifier.verify({ domain: 'example.com', method: 'dns', challenge: CHALLENGE })).toBe('verified');
    expect(seen.queries).toHaveLength(1);
    expect(seen.queries[0]).toMatchObject({ name: `${TXT_PREFIX}.example.com`, type: 'TXT', server: null });
    expect(seen.dials).toEqual([]);
  });

  it('another value, another challenge, a prefix of it: not found', async () => {
    for (const records of [[], ['something'], [expectedValue('B'.repeat(43))], [`${expectedValue(CHALLENGE)}x`], [CHALLENGE]]) {
      const { verifier } = verifierWith({ [txtName]: records });
      expect(await verifier.verify({ domain: 'example.com', method: 'dns', challenge: CHALLENGE })).toBe('not_found');
    }
  });

  it('a name without the record is not found; a failing resolver is unreachable', async () => {
    expect(await verifierWith({ [txtName]: 'ENOTFOUND' }).verifier.verify({ domain: 'example.com', method: 'dns', challenge: CHALLENGE })).toBe('not_found');
    expect(await verifierWith({}).verifier.verify({ domain: 'example.com', method: 'dns', challenge: CHALLENGE })).toBe('not_found');
    for (const code of ['ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED']) {
      expect(await verifierWith({ [txtName]: code }).verifier.verify({ domain: 'example.com', method: 'dns', challenge: CHALLENGE })).toBe('unreachable');
    }
  });

  it('txtMatches looks at a bounded number of records of a bounded length', () => {
    const filler = Array.from({ length: 64 }, (_, i) => `r${String(i)}`);
    expect(txtMatches([...filler.slice(0, 63), expectedValue(CHALLENGE)], CHALLENGE)).toBe(true);
    expect(txtMatches([...filler, expectedValue(CHALLENGE)], CHALLENGE)).toBe(false);
    expect(txtMatches([`${expectedValue(CHALLENGE)}${' '.repeat(5000)}`], CHALLENGE)).toBe(false);
    expect(txtMatches([42, null, expectedValue(CHALLENGE)], CHALLENGE)).toBe(true);
    expect(txtMatches('not a list' as unknown as string[], CHALLENGE)).toBe(false);
  });
});

describe('the look-up: the file (SSRF)', () => {
  const file = { domain: 'example.com', method: 'file', challenge: CHALLENGE } as const;

  it.each([
    ['A', '10.0.0.5'],
    ['A', '127.0.0.1'],
    ['A', '169.254.169.254'],
    ['A', '192.168.1.1'],
    ['A', '100.64.0.1'],
    ['A', '0.0.0.0'],
    ['AAAA', '::1'],
    ['AAAA', 'fd00::1'],
    ['AAAA', 'fe80::1'],
    ['AAAA', '::ffff:10.0.0.1'],
  ])('a name that resolves to %s %s is never dialled and looks like a name that does not exist', async (type, address) => {
    const { verifier, seen } = verifierWith({ [`${type} example.com`]: [address] });
    expect(await verifier.verify(file)).toBe('unreachable');
    expect(seen.dials).toEqual([]);
  });

  it('a public address is dialled on port 443 only; a refused connection is unreachable', async () => {
    const { verifier, seen } = verifierWith({ 'A example.com': ['93.184.216.34'] });
    expect(await verifier.verify(file)).toBe('unreachable');
    expect(seen.dials).toEqual([{ address: '93.184.216.34', port: 443 }]);
  });

  it('a name with one public and one private address is refused whole: nothing is dialled', async () => {
    for (const answer of [['10.1.1.1', '93.184.216.34'], ['93.184.216.34', '127.0.0.1']]) {
      const { verifier, seen } = verifierWith({ 'A example.com': answer });
      expect(await verifier.verify(file)).toBe('unreachable');
      expect(seen.dials).toEqual([]);
    }
  });

  it('a public address of Dozor itself (denyCidrs) is never dialled', async () => {
    const { verifier, seen } = verifierWith({ 'A example.com': ['93.184.216.34'] }, ['93.184.216.0/24']);
    expect(await verifier.verify(file)).toBe('unreachable');
    expect(seen.dials).toEqual([]);
  });

  it('a time-out outside the bounds is refused when the verifier is made', () => {
    const { dns, dialer } = fakeNet({});
    for (const timeoutMs of [0, 99, 30_001, Number.NaN, 1.5]) {
      expect(() => new ProbeDomainVerifier({ timeoutMs, denyCidrs: [], dns, dialer, trust: { kind: 'system' } })).toThrow(RangeError);
    }
  });

  const response = (status: number, preview: string, ok = status === 200, state: 'complete' | 'truncated' = 'complete'): HttpCheckResult => ({
    kind: 'response',
    ok,
    error: null,
    conditions: [],
    status,
    latencyMs: 10,
    phases: { dns: 1, tcp: 1, tls: 1, ttfb: 1 },
    hops: [],
    tlsVersion: 'TLSv1.3',
    body: { state, wireBytes: preview.length, preview },
  });

  it('fileOutcome: 200 with exactly the value (a final line break allowed) is verified; anything else is not', () => {
    expect(fileOutcome(response(200, `${expectedValue(CHALLENGE)}\n`), CHALLENGE)).toBe('verified');
    expect(fileOutcome(response(200, expectedValue(CHALLENGE)), CHALLENGE)).toBe('verified');
    expect(fileOutcome(response(200, `${expectedValue(CHALLENGE)} trailing`), CHALLENGE)).toBe('not_found');
    expect(fileOutcome(response(200, `<html>${expectedValue(CHALLENGE)}</html>`), CHALLENGE)).toBe('not_found');
    expect(fileOutcome(response(200, expectedValue(CHALLENGE), true, 'truncated'), CHALLENGE)).toBe('not_found');
    expect(fileOutcome(response(301, ''), CHALLENGE)).toBe('not_found');
    expect(fileOutcome(response(404, expectedValue(CHALLENGE)), CHALLENGE)).toBe('not_found');
    expect(fileOutcome(response(200, expectedValue(CHALLENGE), false), CHALLENGE)).toBe('not_found');
    expect(fileOutcome({ kind: 'cancelled' }, CHALLENGE)).toBe('unreachable');
  });
});

describe('cooldown and the state after a look', () => {
  const policy: VerifyPolicy = { ...VERIFY_POLICY, cooldownSeconds: 30, onProofGone: 'revoke' };

  it('never looked at: now; exactly at the end of the cooldown: now; a moment before: the seconds left', () => {
    expect(cooldownLeft({ lastCheckedAt: null }, T0, policy)).toBe(0);
    expect(cooldownLeft({ lastCheckedAt: T0 }, at(30), policy)).toBe(0);
    expect(cooldownLeft({ lastCheckedAt: T0 }, at(29.999), policy)).toBe(1);
    expect(cooldownLeft({ lastCheckedAt: T0 }, at(0), policy)).toBe(30);
    expect(cooldownLeft({ lastCheckedAt: T0 }, at(10), policy)).toBe(20);
  });

  it('a last look in the future waits the whole cooldown, never longer', () => {
    expect(cooldownLeft({ lastCheckedAt: at(3600) }, T0, policy)).toBe(30);
  });

  it('invalid times and policies fail, never let the look through', () => {
    expect(() => cooldownLeft({ lastCheckedAt: new Date(Number.NaN) }, T0, policy)).toThrow();
    expect(() => cooldownLeft({ lastCheckedAt: T0 }, new Date(Number.NaN), policy)).toThrow();
    expect(() => cooldownLeft({ lastCheckedAt: T0 }, T0, { ...policy, cooldownSeconds: Number.NaN })).toThrow();
    expect(() => cooldownLeft({ lastCheckedAt: T0 }, T0, { ...policy, cooldownSeconds: -1 })).toThrow();
    expect(() => afterLook({ verifiedAt: null }, 'verified', T0, { ...policy, onProofGone: 'maybe' as 'keep' })).toThrow();
    expect(() => afterLook({ verifiedAt: null }, 'perhaps' as 'verified', T0, policy)).toThrow();
  });

  it('verified keeps the first confirmation; not found revokes or keeps by the policy; unreachable never changes it', () => {
    expect(afterLook({ verifiedAt: null }, 'verified', T0, policy)).toEqual({ verifiedAt: T0, lastCheckedAt: T0 });
    expect(afterLook({ verifiedAt: T0 }, 'verified', at(60), policy)).toEqual({ verifiedAt: T0, lastCheckedAt: at(60) });
    expect(afterLook({ verifiedAt: T0 }, 'not_found', at(60), policy)).toEqual({ verifiedAt: null, lastCheckedAt: at(60) });
    expect(afterLook({ verifiedAt: T0 }, 'not_found', at(60), { ...policy, onProofGone: 'keep' })).toEqual({ verifiedAt: T0, lastCheckedAt: at(60) });
    expect(afterLook({ verifiedAt: T0 }, 'unreachable', at(60), policy)).toEqual({ verifiedAt: T0, lastCheckedAt: at(60) });
    expect(afterLook({ verifiedAt: null }, 'unreachable', at(60), policy)).toEqual({ verifiedAt: null, lastCheckedAt: at(60) });
  });

  it('the placeholders are the ones reported (open questions)', () => {
    expect(VERIFY_POLICY).toEqual({ cooldownSeconds: 30, onProofGone: 'revoke', probesAtOnce: 2, probesAtOncePerCompany: 1, probesPerMinutePerCompany: 10 });
    expect(UNVERIFIED_DOMAIN_LIMITS).toEqual({ minIntervalSeconds: 300, maxChecksPerCompany: 20 });
    expect(DOMAIN_RULES).toEqual({ unicode: 'refuse', coverage: { dns: 'subdomains', file: 'exact' } });
  });
});

describe('limits of checks of unconfirmed domains (BUSINESS_LOGIC 12, Q-06)', () => {
  const verified = [{ domain: 'example.com', method: 'dns' }] as const;

  const errorOf = (fn: () => void): ApiError | null => {
    try {
      fn();
      return null;
    } catch (error) {
      if (error instanceof ApiError) return error;
      throw error;
    }
  };

  it('a covered host is never limited, also with a short interval and many other checks', () => {
    expect(errorOf(() => checkUnverifiedDomainLimits(verified, { host: 'api.example.com', intervalSeconds: 30, existingUnverifiedChecks: 500 }))).toBeNull();
  });

  it('an unconfirmed host: exactly 300 s and 19 others pass; 299 s is refused on the interval; the 21st is refused', () => {
    expect(errorOf(() => checkUnverifiedDomainLimits(verified, { host: 'other.org', intervalSeconds: 300, existingUnverifiedChecks: 19 }))).toBeNull();
    const short = errorOf(() => checkUnverifiedDomainLimits(verified, { host: 'other.org', intervalSeconds: 299, existingUnverifiedChecks: 0 }));
    expect(short).toMatchObject({ code: 'domain_not_verified', field: 'body.interval_s' });
    expect(short?.message).not.toContain('other.org');
    expect(errorOf(() => checkUnverifiedDomainLimits(verified, { host: 'other.org', intervalSeconds: 300, existingUnverifiedChecks: 20 }))).toMatchObject({ code: 'limit_reached' });
  });

  it('a look-alike, an IP address and a file-confirmed parent do not free a host', () => {
    for (const host of ['badexample.com', '93.184.216.34']) {
      expect(errorOf(() => checkUnverifiedDomainLimits(verified, { host, intervalSeconds: 30, existingUnverifiedChecks: 0 }))?.code).toBe('domain_not_verified');
    }
    expect(errorOf(() => checkUnverifiedDomainLimits([{ domain: 'example.com', method: 'file' }], { host: 'api.example.com', intervalSeconds: 30, existingUnverifiedChecks: 0 }))?.code).toBe('domain_not_verified');
  });

  it('malformed numbers are refused, never compared (NaN, negative, fractional, infinite)', () => {
    for (const target of [
      { host: 'other.org', intervalSeconds: Number.NaN, existingUnverifiedChecks: 0 },
      { host: 'other.org', intervalSeconds: 300, existingUnverifiedChecks: Number.NaN },
      { host: 'other.org', intervalSeconds: 300, existingUnverifiedChecks: -1 },
      { host: 'other.org', intervalSeconds: 300, existingUnverifiedChecks: 1.5 },
      { host: 'other.org', intervalSeconds: Number.POSITIVE_INFINITY, existingUnverifiedChecks: 0 },
      { host: 'api.example.com', intervalSeconds: Number.NaN, existingUnverifiedChecks: 0 },
    ]) {
      expect(errorOf(() => checkUnverifiedDomainLimits(verified, target))?.code).toBe('validation_failed');
    }
  });
});
