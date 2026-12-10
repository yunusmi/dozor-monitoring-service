import type { Dialer, DnsQuery, DnsTransport, HttpCheckResult } from '@dozor/checkers/cloud';
import { describe, expect, it } from 'vitest';
import { DomainProofProbe, expectedValue, fileOutcome, MAX_TXT_RECORDS, productionProofSettings, TXT_PREFIX, txtOutcome } from './probe.ts';

const CHALLENGE = 'A'.repeat(43);
const TXT_NAME = `TXT ${TXT_PREFIX}.example.com`;

interface Seen {
  readonly queries: DnsQuery[];
  readonly dials: { address: string; port: number }[];
}

/** Records, a c-ares code to fail with, or the special words HANG (until aborted) and THROW_PLAIN (an error without a code). */
type Answer = readonly string[] | string;

function fakeNet(answers: Readonly<Record<string, Answer>>): { dns: DnsTransport; dialer: Dialer; seen: Seen } {
  const seen: Seen = { queries: [], dials: [] };
  const dns: DnsTransport = {
    query: (query) => {
      seen.queries.push(query);
      const answer = answers[`${query.type} ${query.name}`];
      if (answer === undefined) return Promise.reject(Object.assign(new Error('no data'), { code: 'ENODATA' }));
      if (answer === 'HANG') {
        // Ends only when the look is aborted, and then with a code that would otherwise mean "no record".
        return new Promise((_, reject) => query.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ENOTFOUND' }))));
      }
      if (answer === 'THROW_PLAIN') return Promise.reject(new Error('no code at all'));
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

function probeWith(answers: Readonly<Record<string, Answer>>, options: { timeoutMs?: number; denyCidrs?: readonly string[] } = {}) {
  const net = fakeNet(answers);
  const probe = new DomainProofProbe({ timeoutMs: options.timeoutMs ?? 2_000, denyCidrs: options.denyCidrs ?? [], dns: net.dns, dialer: net.dialer, trust: { kind: 'system' } });
  return { probe, seen: net.seen };
}

const dnsLook = { domain: 'example.com', method: 'dns', challenge: CHALLENGE } as const;
const fileLook = { domain: 'example.com', method: 'file', challenge: CHALLENGE } as const;

describe('DNS proof', () => {
  it('asks for the TXT record below the domain through the resolvers of the machine and finds the exact value', async () => {
    const { probe, seen } = probeWith({ [TXT_NAME]: ['v=spf1 -all', ` ${expectedValue(CHALLENGE)}  `] });
    expect(await probe.look(dnsLook)).toBe('verified');
    expect(seen.queries).toHaveLength(1);
    expect(seen.queries[0]).toMatchObject({ name: `${TXT_PREFIX}.example.com`, type: 'TXT', server: null });
    expect(seen.dials).toEqual([]);
  });

  it('an answer without the value is definitely gone', async () => {
    for (const records of [[], ['other'], [expectedValue('B'.repeat(43))], [`${expectedValue(CHALLENGE)}x`], [CHALLENGE]]) {
      expect(await probeWith({ [TXT_NAME]: records }).probe.look(dnsLook)).toBe('not_found');
    }
  });

  it('NXDOMAIN and NODATA are definitely gone', async () => {
    expect(await probeWith({ [TXT_NAME]: 'ENOTFOUND' }).probe.look(dnsLook)).toBe('not_found');
    expect(await probeWith({}).probe.look(dnsLook)).toBe('not_found');
  });

  it('SERVFAIL, time-out, refused, any other code and an error without a code are no answer (never gone)', async () => {
    for (const code of ['ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED', 'EREFUSED', 'EBADRESP', 'ECANCELLED', 'THROW_PLAIN']) {
      expect(await probeWith({ [TXT_NAME]: code }).probe.look(dnsLook)).toBe('unreachable');
    }
  });

  it('a look that times out is no answer even when the transport then says ENOTFOUND', async () => {
    expect(await probeWith({ [TXT_NAME]: 'HANG' }, { timeoutMs: 100 }).probe.look(dnsLook)).toBe('unreachable');
  });

  it('a look aborted by the sweep is no answer', async () => {
    const controller = new AbortController();
    const pending = probeWith({ [TXT_NAME]: 'HANG' }).probe.look(dnsLook, controller.signal);
    controller.abort();
    expect(await pending).toBe('unreachable');
  });

  it('a malformed transport answer is no answer; records are bounded in number and length', () => {
    expect(txtOutcome('not a list', CHALLENGE)).toBe('unreachable');
    expect(txtOutcome(undefined, CHALLENGE)).toBe('unreachable');
    const filler = Array.from({ length: MAX_TXT_RECORDS }, (_, i) => `r${String(i)}`);
    expect(txtOutcome([...filler.slice(0, MAX_TXT_RECORDS - 1), expectedValue(CHALLENGE)], CHALLENGE)).toBe('verified');
    expect(txtOutcome([...filler, expectedValue(CHALLENGE)], CHALLENGE)).toBe('not_found');
    expect(txtOutcome([`${expectedValue(CHALLENGE)}${' '.repeat(5000)}`], CHALLENGE)).toBe('not_found');
    expect(txtOutcome([42, null, expectedValue(CHALLENGE)], CHALLENGE)).toBe('verified');
  });

  it('an unknown method is no answer', async () => {
    const { probe, seen } = probeWith({});
    expect(await probe.look({ domain: 'example.com', method: 'ftp' as unknown as 'dns', challenge: CHALLENGE })).toBe('unreachable');
    expect(seen.queries).toEqual([]);
  });

  it('refuses a time-out outside 100..30000', () => {
    for (const timeoutMs of [99, 30_001, 1.5, Number.NaN]) expect(() => probeWith({}, { timeoutMs })).toThrow(RangeError);
  });
});

function response(status: number, preview: string, state: 'complete' | 'truncated' | 'undecodable' = 'complete'): HttpCheckResult {
  return {
    kind: 'response',
    ok: status === 200,
    error: null,
    conditions: [],
    status,
    latencyMs: 1,
    phases: { dns: 1, tcp: 1, tls: 1, ttfb: 1 },
    hops: [],
    tlsVersion: 'TLSv1.3',
    body: { state, wireBytes: preview.length, preview },
  };
}

describe('file proof', () => {
  it('200 with exactly the value (a final line break allowed) is there', () => {
    expect(fileOutcome(response(200, `${expectedValue(CHALLENGE)}\n`), CHALLENGE)).toBe('verified');
  });

  it('another body, a cut body, a 404, 403, 410 or a redirect: definitely gone', () => {
    expect(fileOutcome(response(200, 'other'), CHALLENGE)).toBe('not_found');
    expect(fileOutcome(response(200, expectedValue(CHALLENGE), 'truncated'), CHALLENGE)).toBe('not_found');
    expect(fileOutcome(response(200, expectedValue(CHALLENGE), 'undecodable'), CHALLENGE)).toBe('not_found');
    for (const status of [404, 403, 410, 301, 302, 400]) expect(fileOutcome(response(status, expectedValue(CHALLENGE)), CHALLENGE)).toBe('not_found');
  });

  it('a server failure, 408, 429 or no answer at all is no answer (never gone)', () => {
    for (const status of [500, 502, 503, 504, 408, 429]) expect(fileOutcome(response(status, ''), CHALLENGE)).toBe('unreachable');
    expect(fileOutcome({ kind: 'cancelled' }, CHALLENGE)).toBe('unreachable');
    expect(fileOutcome(response(Number.NaN, expectedValue(CHALLENGE)), CHALLENGE)).toBe('unreachable');
  });

  it('a name that resolves to a private address is never dialled and is no answer', async () => {
    for (const [type, address] of [['A', '10.0.0.5'], ['A', '127.0.0.1'], ['A', '169.254.169.254'], ['AAAA', '::1']] as const) {
      const { probe, seen } = probeWith({ [`${type} example.com`]: [address] });
      expect(await probe.look(fileLook)).toBe('unreachable');
      expect(seen.dials).toEqual([]);
    }
  });

  it('a host that no longer exists (NXDOMAIN, or NODATA for A and AAAA) is definitely gone, without a connection', async () => {
    for (const answers of [{ 'A example.com': 'ENOTFOUND' }, {}, { 'A example.com': [], 'AAAA example.com': 'ENODATA' }, { 'A example.com': 'ENODATA', 'AAAA example.com': 'ENOTFOUND' }]) {
      const { probe, seen } = probeWith(answers);
      expect(await probe.look(fileLook)).toBe('not_found');
      expect(seen.dials).toEqual([]);
      expect(seen.queries.some((query) => query.type === 'TXT')).toBe(false);
    }
  });

  it('a host lookup that fails otherwise, or answers half, or any address at all is no answer', async () => {
    for (const answers of [
      { 'A example.com': 'ESERVFAIL' },
      { 'A example.com': 'ETIMEOUT' },
      { 'A example.com': 'EREFUSED' },
      { 'A example.com': 'THROW_PLAIN' },
      { 'A example.com': 'ENODATA', 'AAAA example.com': 'ESERVFAIL' },
      { 'A example.com': 'ENODATA', 'AAAA example.com': ['fd00::1'] },
      { 'A example.com': ['10.0.0.5'] },
    ]) {
      expect(await probeWith(answers).probe.look(fileLook)).toBe('unreachable');
    }
  });

  it('an aborted file look is no answer even for a host that does not exist', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await probeWith({ 'A example.com': 'ENOTFOUND' }).probe.look(fileLook, controller.signal)).toBe('unreachable');
  });

  it('a public address is dialled on port 443 only; a refused connection is no answer; denyCidrs are never dialled', async () => {
    const open = probeWith({ 'A example.com': ['93.184.216.34'] });
    expect(await open.probe.look(fileLook)).toBe('unreachable');
    expect(open.seen.dials).toEqual([{ address: '93.184.216.34', port: 443 }]);
    const denied = probeWith({ 'A example.com': ['93.184.216.34'] }, { denyCidrs: ['93.184.216.0/24'] });
    expect(await denied.probe.look(fileLook)).toBe('unreachable');
    expect(denied.seen.dials).toEqual([]);
  });
});

describe('the probe of the running worker (T-355)', () => {
  const RESOLVERS = [{ address: '9.9.9.9', port: 53 }, { address: '8.8.8.8', port: 5353 }];

  it('asks the TXT proof of the public resolvers, never the resolver of the machine', async () => {
    const net = fakeNet({ [TXT_NAME]: [expectedValue(CHALLENGE)] });
    const probe = new DomainProofProbe(productionProofSettings({ denyCidrs: [], resolvers: RESOLVERS, direct: net.dns, dialer: net.dialer }));
    expect(await probe.look({ domain: 'example.com', method: 'dns', challenge: CHALLENGE })).toBe('verified');
    expect(net.seen.queries.map((q) => q.server)).toEqual([RESOLVERS[0]]);
  });

  it('the file of a host of Dozor own addresses is never fetched; the host look-up goes to the public resolvers too', async () => {
    const own = fakeNet({ 'A own.example.com': ['93.184.216.7'] });
    const probe = new DomainProofProbe(productionProofSettings({ denyCidrs: ['93.184.216.0/24'], resolvers: RESOLVERS, direct: own.dns, dialer: own.dialer }));
    expect(await probe.look({ domain: 'own.example.com', method: 'file', challenge: CHALLENGE })).toBe('unreachable');
    expect(own.seen.dials).toEqual([]);
    expect(own.seen.queries.length).toBeGreaterThan(0);
    expect(own.seen.queries.every((q) => q.server !== null)).toBe(true);
    // the same host outside the deny list is dialled
    const open = fakeNet({ 'A own.example.com': ['93.184.216.7'] });
    await new DomainProofProbe(productionProofSettings({ denyCidrs: [], resolvers: RESOLVERS, direct: open.dns, dialer: open.dialer })).look({ domain: 'own.example.com', method: 'file', challenge: CHALLENGE });
    expect(open.seen.dials.map((d) => d.address)).toEqual(['93.184.216.7']);
  });

  it('defaults: 5 s, the system CAs', () => {
    const settings = productionProofSettings({ denyCidrs: ['93.184.216.0/24'], resolvers: RESOLVERS });
    expect(settings).toMatchObject({ timeoutMs: 5_000, denyCidrs: ['93.184.216.0/24'], trust: { kind: 'system' } });
    expect(() => productionProofSettings({ denyCidrs: [], resolvers: [] })).toThrow(RangeError);
  });
});
