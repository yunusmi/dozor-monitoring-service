import type { SslCertificate } from '@dozor/checkers/cloud';
import type { CheckRun } from '@dozor/checkers/node';
import { CertificateReading, MAX_CERT_SAN } from '@dozor/contracts/checks';
import { describe, expect, it } from 'vitest';
import { boundedJson, runnerResult, sanList, toRunResult } from './result.ts';

const VALID_TO = Date.parse('2027-01-09T12:00:00.000Z');
const subjects = { auth_failed: 'target', network_denied: 'policy', dial_failed: 'target' } as const;

describe('toRunResult', () => {
  it('data checkers: a code about the target fails, a code about the policy is no_data, an unknown code fails', () => {
    const data = (code: string) =>
      toRunResult({ family: 'data', kind: 'postgres', subjects, result: { ok: false, latency_ms: 12.4, error: { code, params: { host: 'db.example.com' } }, payload: null } });
    expect(data('auth_failed')).toMatchObject({ outcome: 'fail', latencyMs: 12, error: 'auth_failed (host=db.example.com)' });
    expect(data('network_denied')).toMatchObject({ outcome: 'no_data', payload: { subject: 'policy', judges_target: false } });
    expect(data('something_new')).toMatchObject({ outcome: 'fail', payload: { subject: 'target' } });
  });

  it('a run the checker reports as aborted is not a result', () => {
    expect(toRunResult({ family: 'data', kind: 'redis', subjects, result: { ok: false, latency_ms: 0, error: { code: 'aborted', params: {} }, payload: null } })).toBeNull();
  });

  it('the reason a name was not given goes with a failed dial', () => {
    const result = toRunResult(
      { family: 'data', kind: 'redis', subjects, result: { ok: false, latency_ms: 1, error: { code: 'dial_failed', params: {} }, payload: null } },
      'not_found',
    );
    expect(result).toMatchObject({ outcome: 'fail', error: 'dial_failed (dial_reason=not_found)', payload: { dial_reason: 'not_found' } });
  });

  it('infra checkers: conditions that are not ok become the error text', () => {
    const run: CheckRun<unknown> = {
      outcome: 'fail',
      level: 'critical',
      latencyMs: 40,
      error: null,
      conditions: [
        { name: 'lag', level: 'critical', reason: 'over_threshold', params: { lag: 9000 } },
        { name: 'brokers', level: 'ok', reason: null, params: {} },
      ],
      payload: null,
      state: null,
    } as unknown as CheckRun<unknown>;
    expect(toRunResult({ family: 'infra', kind: 'kafka', result: run })).toMatchObject({ outcome: 'fail', error: 'lag: critical (over_threshold)', payload: { level: 'critical' } });
  });

  it('a code of the runner is no_data and names its subject', () => {
    expect(runnerResult('k8s', 'secret_missing', { field: 'token' })).toMatchObject({
      outcome: 'no_data',
      error: 'secret_missing (field=token)',
      payload: { subject: 'configuration', judges_target: false, kind: 'k8s' },
    });
  });

  describe('K4: the names of the server certificate (chain[0].alt_names, the API serves them as san)', () => {
    const cert = (altNames: unknown, over: Partial<SslCertificate> = {}): SslCertificate => ({
      subject: 'CN=example.com',
      issuer: "CN=R11, O=Let's Encrypt",
      altNames: altNames as readonly string[],
      validFromMs: VALID_TO - 90 * 86_400_000,
      validToMs: VALID_TO,
      daysLeft: 30,
      level: 'ok',
      fingerprint256: 'AA:BB',
      selfSigned: false,
      ...over,
    });
    const ssl = (chain: readonly SslCertificate[]) =>
      toRunResult({
        family: 'cloud',
        kind: 'ssl',
        result: {
          kind: 'certificate',
          ok: true,
          error: null,
          level: 'ok',
          daysLeft: 30,
          hostMatches: true,
          trusted: true,
          tlsVersion: 'TLSv1.3',
          issues: [],
          chain,
          latencyMs: 12,
          phases: { dns: 1, tcp: 2, tls: 3, ttfb: null },
        },
      });
    const chainOf = (chain: readonly SslCertificate[]) => {
      const payload = ssl(chain)?.payload as { details: { chain: Record<string, unknown>[] } };
      return payload.details.chain;
    };
    const leafNames = (altNames: unknown) => chainOf([cert(altNames)])[0]?.['alt_names'];
    const SanOfContract = CertificateReading.shape.san;

    it('stores the names of the server certificate as read, in order, a list the contract accepts as san', () => {
      const names = ['example.com', '*.example.com', '203.0.113.7', 'email:ops@example.com'];
      const stored = leafNames(names);
      expect(stored).toEqual(names);
      expect(SanOfContract.safeParse(stored).success).toBe(true);
      expect(chainOf([cert(names)])[0]).toMatchObject({ subject: 'CN=example.com', valid_to: new Date(VALID_TO).toISOString(), days_left: 30, self_signed: false });
    });

    it('only the server certificate carries them: an issuer of the chain has no alt_names key', () => {
      const chain = chainOf([cert(['a.example']), cert(['ca.example'], { subject: 'CN=R11' })]);
      expect(chain[0]?.['alt_names']).toEqual(['a.example']);
      expect(chain[1]).not.toHaveProperty('alt_names');
    });

    it('a certificate without names stores an empty list; a list that is not one leaves the key out (san not stored)', () => {
      expect(leafNames([])).toEqual([]);
      expect(chainOf([cert(undefined)])[0]).not.toHaveProperty('alt_names');
      expect(chainOf([cert('a.example')])[0]).not.toHaveProperty('alt_names');
      expect(chainOf([cert(null)])[0]).not.toHaveProperty('alt_names');
      expect(chainOf([cert({ 0: 'a.example', length: 1 })])[0]).not.toHaveProperty('alt_names');
    });

    it('drops a name that cannot be read as it is, never cuts or repairs it, and keeps the others', () => {
      const exact = 'n'.repeat(256);
      const stored = leafNames([
        'ok.example',
        7,
        null,
        { name: 'x' },
        '',
        '   ',
        'a'.repeat(257),
        exact,
        'tab\there.example',
        'nul\u0000.example',
        'del\u007f.example',
        'line\nbreak.example',
        'lone\uD800.example',
        'pair😀.example',
        'last.example',
      ]);
      expect(stored).toEqual(['ok.example', exact, 'pair😀.example', 'last.example']);
      expect(SanOfContract.safeParse(stored).success).toBe(true);
    });

    it(`keeps at most MAX_CERT_SAN (${String(MAX_CERT_SAN)}) names, the first ones`, () => {
      const many = Array.from({ length: 100 }, (_, i) => `n${String(i)}.example`);
      const stored = leafNames(many) as string[];
      expect(stored).toHaveLength(MAX_CERT_SAN);
      expect(stored).toEqual(many.slice(0, MAX_CERT_SAN));
      expect(leafNames(many.slice(0, MAX_CERT_SAN))).toEqual(many.slice(0, MAX_CERT_SAN));
      expect(SanOfContract.safeParse(stored).success).toBe(true);
    });

    it('a dropped name does not count toward the bound; a long run of malformed items costs a bounded scan', () => {
      const names = ['', ...Array.from({ length: 60 }, (_, i) => `n${String(i)}.example`)];
      expect(leafNames(names)).toEqual(names.slice(1, MAX_CERT_SAN + 1));
      const junk = [...Array.from({ length: 10_000 }, () => 7), 'late.example'];
      expect(leafNames(junk)).toEqual([]);
    });

    it('sanList on its own: not a list is null', () => {
      expect(sanList(undefined)).toBeNull();
      expect(sanList('a.example')).toBeNull();
      expect(sanList(['a.example'])).toEqual(['a.example']);
    });
  });

  it('a payload is bounded: depth, list length, text length, no __proto__', () => {
    const deep = { a: { b: { c: { d: { e: { f: 1 } } } } } };
    expect(boundedJson(deep)).toEqual({ a: { b: { c: { d: { e: null } } } } });
    expect((boundedJson(Array.from({ length: 80 }, (_, i) => i)) as unknown[]).length).toBe(50);
    expect((boundedJson('x'.repeat(5000)) as string).length).toBe(2000);
    expect(boundedJson(JSON.parse('{"__proto__":{"x":1},"y":2}'))).toEqual({ y: 2 });
  });
});
