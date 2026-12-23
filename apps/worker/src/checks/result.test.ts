import { SSL_ISSUES, type SslCertificate, type SslIssue } from '@dozor/checkers/cloud';
import type { CheckRun } from '@dozor/checkers/node';
import { CertificateReading, MAX_CERT_SAN } from '@dozor/contracts/checks';
import { describe, expect, it } from 'vitest';
import { boundedJson, MAX_SAN_BYTES, personErrorText, runnerResult, sanList, toRunResult } from './result.ts';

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

  describe('T-426: a denial in words for {{check.error}} (Q-59: an expired token must not go unnoticed)', () => {
    const denied = (kind: 'k8s' | 'node' | 'kafka', code: 'auth_failed' | 'forbidden', params: Record<string, string> = {}) =>
      toRunResult({
        family: 'infra',
        kind,
        result: { outcome: 'fail', level: 'failed', latencyMs: 30, error: { code, params }, conditions: [], payload: null, state: null } as unknown as CheckRun<unknown>,
      });

    it('the stored error stays the code (the agent stores the same, the web and the API read it as data)', () => {
      expect(denied('k8s', 'auth_failed')).toMatchObject({ outcome: 'fail', error: 'auth_failed', payload: { code: 'auth_failed', subject: 'target' } });
      expect(denied('node', 'forbidden')).toMatchObject({ outcome: 'fail', error: 'forbidden' });
    });

    it('a 401/403 kind names the status and the token, in the reader\'s language', () => {
      const error = (kind: 'k8s' | 'node', code: 'auth_failed' | 'forbidden') => denied(kind, code)?.error ?? null;
      expect(personErrorText(error('k8s', 'auth_failed'), 'k8s', 'ru')).toBe('доступ запрещён (401): проверьте или обновите токен');
      expect(personErrorText(error('k8s', 'forbidden'), 'k8s', 'ru')).toBe('доступ запрещён (403): у токена нет прав');
      expect(personErrorText(error('node', 'auth_failed'), 'node', 'en')).toBe('access denied (401): check or renew the token');
      expect(personErrorText(error('node', 'forbidden'), 'node', 'en')).toBe('access denied (403): the token has no permission');
    });

    it('a kind with a login names the credentials; the params stay as data', () => {
      const error = denied('kafka', 'auth_failed', { host: 'kafka-1:9092' })?.error ?? null;
      expect(error).toBe('auth_failed (host=kafka-1:9092)');
      expect(personErrorText(error, 'kafka', 'ru')).toBe('доступ запрещён: проверьте или обновите учётные данные (host=kafka-1:9092)');
      for (const kind of ['postgres', 'redis', 'rabbitmq', 'kafka']) {
        expect(personErrorText('auth_failed', kind, 'en')).toBe('access denied: check or renew the credentials');
        expect(personErrorText('forbidden', kind, 'en')).toBe('access denied: the account has no permission');
      }
      const pg = toRunResult({ family: 'data', kind: 'postgres', subjects, result: { ok: false, latency_ms: 3, error: { code: 'auth_failed', params: {} }, payload: null } });
      expect(personErrorText(pg?.error ?? null, 'postgres', 'ru')).toBe('доступ запрещён: проверьте или обновите учётные данные');
    });

    it('the locale is read as the notifier reads it: anything but en is Russian', () => {
      for (const locale of [null, undefined, '', 'de', 'EN', 'ru']) expect(personErrorText('forbidden', 'k8s', locale)).toBe('доступ запрещён (403): у токена нет прав');
      // an unknown kind, or none, has the words of the 401/403 kinds
      expect(personErrorText('auth_failed', null, 'en')).toBe('access denied (401): check or renew the token');
      expect(personErrorText('auth_failed', 'constructor', 'en')).toBe('access denied (401): check or renew the token');
    });

    it('anything else is returned as it is', () => {
      for (const error of [null, '', 'auth_failed ()', 'auth_failed (', 'auth_failed (x', 'auth_failedx', 'forbidden_x', ' forbidden', 'forbidden ', 'FORBIDDEN', 'scheme_forbidden', 'HTTP 403', 'lag: critical (forbidden)', 'timeout 5000 ms']) {
        expect(personErrorText(error, 'k8s', 'ru')).toBe(error);
      }
      const long = `auth_failed (${'x'.repeat(1000)})`;
      expect(personErrorText(long, 'k8s', 'ru')).toBe(long);
      // exactly MAX_ERROR (1000) is read; the words are longer than the code, so the text is cut at 1000
      const atLimit = `auth_failed (${'x'.repeat(986)})`;
      expect(atLimit).toHaveLength(1000);
      const text = personErrorText(atLimit, 'k8s', 'ru');
      expect(text?.startsWith('доступ запрещён (401): проверьте или обновите токен (xxx')).toBe(true);
      expect(text).toHaveLength(1000);
    });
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
    const ssl = (chain: readonly SslCertificate[], issues: readonly SslIssue[] = []) =>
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
          issues,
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

    const jsonBytes = (names: unknown): number => Buffer.byteLength(JSON.stringify(names), 'utf8');

    it(`the names take at most MAX_SAN_BYTES (${String(MAX_SAN_BYTES)}) bytes as JSON: the worst case of 50 x 256 characters outside ASCII`, () => {
      // as many whole characters as fit in 256 UTF-16 units after a digit (an emoji is two units: never cut in half)
      const longest = (i: number, char: string): string => `${String(i % 10)}${char.repeat(Math.floor(255 / char.length))}`;
      for (const char of ['\u20ac', '\u4e2d', '"', '\\', '\uD83D\uDE00']) {
        const worst = Array.from({ length: MAX_CERT_SAN }, (_, i) => longest(i, char));
        const stored = leafNames(worst) as string[];
        expect(jsonBytes(stored)).toBeLessThanOrEqual(MAX_SAN_BYTES);
        expect(stored.length).toBeGreaterThan(0);
        expect(stored.length).toBeLessThan(MAX_CERT_SAN);
        // the first names that fit, whole and in order: the list ends at the first one that would pass the budget
        expect(stored).toEqual(worst.slice(0, stored.length));
        expect(SanOfContract.safeParse(stored).success).toBe(true);
      }
    });

    it('the budget is the exact JSON size of the list: a list of exactly MAX_SAN_BYTES bytes is kept whole, one byte more is not', () => {
      // 16 names of 254 ASCII characters: 16 x 256 (quotes) + 15 commas + 2 brackets = 4113; trim the last name to land on 4096 exactly
      const names = Array.from({ length: 16 }, (_, i) => `${String(i % 10)}${'a'.repeat(253)}`);
      const fit = [...names.slice(0, 15), names[15]?.slice(0, 254 - 17) ?? ''];
      expect(jsonBytes(fit)).toBe(MAX_SAN_BYTES);
      expect(leafNames(fit)).toEqual(fit);
      const over = [...fit.slice(0, 15), `${fit[15] ?? ''}b`];
      expect(jsonBytes(over)).toBe(MAX_SAN_BYTES + 1);
      expect(leafNames(over)).toEqual(fit.slice(0, 15));
    });

    it('the budget ends the list: a shorter name after the one that did not fit is not taken instead', () => {
      const big = '\u20ac'.repeat(256);
      const stored = leafNames([...Array.from({ length: 10 }, () => big), 'short.example']) as string[];
      expect(stored.every((n) => n === big)).toBe(true);
      expect(stored).not.toContain('short.example');
      expect(jsonBytes(stored)).toBeLessThanOrEqual(MAX_SAN_BYTES);
    });

    it('worst case of the whole payload: 10 certificates with the longest names, 50 names outside ASCII and every issue, under the 40 000 bytes of a stored payload', () => {
      // pinned: MAX_PAYLOAD_BYTES of apps/worker/src/results/writer.ts (a larger payload is stored as null, expiry and all)
      const STORED_PAYLOAD_LIMIT = 40_000;
      const long = '\u20ac'.repeat(256);
      const chain = Array.from({ length: 10 }, (_, i) => cert(i === 0 ? Array.from({ length: 100 }, () => long) : [long], { subject: long, issuer: long }));
      const issues: SslIssue[] = Array.from({ length: 10 }, (_, i) => SSL_ISSUES.map((kind) => ({ kind, certificate: i, code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }))).flat();
      const payload = ssl(chain, issues)?.payload as { details: { chain: Record<string, unknown>[] } };
      const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      expect(bytes).toBeLessThanOrEqual(STORED_PAYLOAD_LIMIT);
      expect(payload.details.chain).toHaveLength(10);
      expect(payload.details.chain[0]?.['valid_to']).toBe(new Date(VALID_TO).toISOString());
      expect(jsonBytes(payload.details.chain[0]?.['alt_names'])).toBeLessThanOrEqual(MAX_SAN_BYTES);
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
