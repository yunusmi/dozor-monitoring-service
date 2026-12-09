import { describe, expect, it } from 'vitest';
import { CheckResult } from '@dozor/contracts/agent-protocol';
import { CertificateReading, MAX_CERT_SAN } from '@dozor/contracts/checks';
import { SSL_ISSUES, type SslCertificate, type SslIssue } from '@dozor/checkers/cloud';
import { POSTGRES_CODE_SUBJECTS } from '@dozor/checkers/postgres';
import { REDIS_CODE_SUBJECTS } from '@dozor/checkers/redis';
import { RABBIT_CODE_SUBJECTS } from '@dozor/checkers/rabbitmq';
import type { CodeSubjects } from '@dozor/checkers/data-shared';
import type { RawRun } from '../checks/runners.ts';
import { encodeAgentMessage } from '../protocol/messages.ts';
import { boundedJson, MAX_SAN_BYTES, sanList, toResultMessage, withoutDetails } from './map.ts';

const CHECK = '11111111-1111-4111-8111-111111111111';
const ENV = '22222222-2222-4222-8222-222222222222';
const AT = Date.parse('2026-12-02T10:00:00.000Z');
const phases = { dns: 1, tcp: 2, tls: 3, ttfb: 4 };

function map(raw: RawRun, dial: 'not_found' | 'resolver_broken' | 'denied' | null = null) {
  const mapped = toResultMessage({ checkId: CHECK, envId: ENV, raw, dial, startedAtMs: AT, droppedTotal: 0 });
  if (mapped !== null) expect(CheckResult.safeParse(mapped.message).success).toBe(true);
  return mapped;
}

const payloadOf = (raw: RawRun, dial: 'not_found' | 'resolver_broken' | 'denied' | null = null) => map(raw, dial)?.message.payload as Record<string, unknown>;

describe('mapping of checker results (one owner)', () => {
  it('keeps the time of the run, not the time of sending', () => {
    const payload = payloadOf({ family: 'data', kind: 'postgres', subjects: POSTGRES_CODE_SUBJECTS, result: { ok: true, latency_ms: 12, error: null, payload: { server_version: '16.4' } } });
    expect(payload.at).toBe('2026-12-02T10:00:00.000Z');
  });

  it('a data code about the target is a failure with an error text', () => {
    const mapped = map({ family: 'data', kind: 'redis', subjects: REDIS_CODE_SUBJECTS, result: { ok: false, latency_ms: 5, error: { code: 'hit_rate_low', params: { hit_rate_pct: 50, min_hit_rate: 80 } }, payload: { violations: ['hit_rate_low'] } } });
    expect(mapped?.message.ok).toBe(false);
    expect(mapped?.message.error).toBe('hit_rate_low (hit_rate_pct=50, min_hit_rate=80)');
    expect(mapped?.outcome).toBe('fail');
    expect(mapped?.judgesTarget).toBe(true);
    const payload = mapped?.message.payload as Record<string, unknown>;
    expect(payload.subject).toBe('target');
    expect(payload.assertions).toEqual([{ name: 'hit_rate_low', ok: false }]);
  });

  it('every code that does not judge the target is no_data, never a failure of the target', () => {
    const families: [RawRun['kind'], CodeSubjects<string>][] = [
      ['postgres', POSTGRES_CODE_SUBJECTS],
      ['redis', REDIS_CODE_SUBJECTS],
      ['rabbitmq', RABBIT_CODE_SUBJECTS],
    ];
    let seen = 0;
    for (const [kind, subjects] of families) {
      for (const [code, subject] of Object.entries(subjects)) {
        if (code === 'aborted') continue;
        const mapped = map({ family: 'data', kind: kind as 'postgres', subjects, result: { ok: false, latency_ms: 1, error: { code, params: {} }, payload: null } });
        const payload = mapped?.message.payload as Record<string, unknown>;
        expect(mapped?.outcome).toBe(subject === 'target' ? 'fail' : 'no_data');
        expect(payload.judges_target).toBe(subject === 'target');
        expect(payload.subject).toBe(subject);
        if (subject !== 'target') seen += 1;
      }
    }
    expect(seen).toBeGreaterThan(10);
  });

  it('an unknown data code counts as the target (a doubt never hides an outage)', () => {
    expect(map({ family: 'data', kind: 'redis', subjects: REDIS_CODE_SUBJECTS, result: { ok: false, latency_ms: 1, error: { code: 'brand_new', params: {} }, payload: null } })?.outcome).toBe('fail');
  });

  it('a run the agent aborted is not sent at all', () => {
    expect(map({ family: 'data', kind: 'redis', subjects: REDIS_CODE_SUBJECTS, result: { ok: false, latency_ms: 1, error: { code: 'aborted', params: {} }, payload: null } })).toBeNull();
    expect(map({ family: 'cloud', kind: 'tcp', result: { kind: 'cancelled' } })).toBeNull();
    expect(
      map({ family: 'infra', kind: 'kafka', result: { outcome: 'no_data', level: 'no_data', latencyMs: 1, error: { code: 'aborted', params: {} }, conditions: [], payload: null, state: null } }),
    ).toBeNull();
  });

  it('carries the reason of the address decision', () => {
    const payload = payloadOf({ family: 'data', kind: 'postgres', subjects: POSTGRES_CODE_SUBJECTS, result: { ok: false, latency_ms: 1, error: { code: 'dial_failed', params: {} }, payload: null } }, 'not_found');
    expect(payload.dial_reason).toBe('not_found');
    expect(payload.params).toEqual({ dial_reason: 'not_found' });
    const denied = map({ family: 'data', kind: 'postgres', subjects: POSTGRES_CODE_SUBJECTS, result: { ok: false, latency_ms: 1, error: { code: 'network_denied', params: {} }, payload: null } }, 'denied');
    expect(denied?.outcome).toBe('no_data');
  });

  it('http: phases, assertions and the text of BUSINESS_LOGIC 3', () => {
    const mapped = map({
      family: 'cloud',
      kind: 'http',
      result: {
        kind: 'response',
        ok: false,
        error: { key: 'checks.http.status', text: 'HTTP 503', params: { status: 503 } },
        conditions: [{ kind: 'status', ok: false, expected: '200', actual: 503 }],
        status: 503,
        latencyMs: 40,
        phases,
        hops: [{ status: 503, phases }],
        tlsVersion: 'TLSv1.3',
        body: { state: 'complete', wireBytes: 10, preview: 'customer data' },
      },
    });
    expect(mapped?.message.error).toBe('HTTP 503');
    expect(mapped?.message.latency_ms).toBe(40);
    const payload = mapped?.message.payload as Record<string, unknown>;
    expect(payload.phases).toEqual(phases);
    expect(payload.assertions).toEqual([{ name: 'status', ok: false, expected: '200', actual: 503 }]);
    // no body preview leaves the agent
    expect(JSON.stringify(payload)).not.toContain('customer data');
  });

  it('http: a failure of the probe itself does not judge the target', () => {
    const base = { kind: 'failed' as const, ok: false as const, cause: 'network_error' as const, latencyMs: 3, phases, conditions: [], hops: [] };
    expect(map({ family: 'cloud', kind: 'http', result: { ...base, code: 'EMFILE', judgesTarget: false, error: { key: 'checks.net.error', text: 'EMFILE', params: {} } } })?.outcome).toBe('no_data');
    expect(map({ family: 'cloud', kind: 'http', result: { ...base, code: 'ECONNREFUSED', judgesTarget: true, error: { key: 'checks.net.error', text: 'ECONNREFUSED', params: {} } } })?.outcome).toBe('fail');
  });

  it('a refusal of the policy or of the config is no_data', () => {
    const mapped = map({ family: 'cloud', kind: 'tcp', result: { kind: 'refused', ok: false, reason: 'address_forbidden', hop: 0, error: { key: 'checks.net.address_forbidden', text: null, params: {} } } });
    expect(mapped?.outcome).toBe('no_data');
    expect((mapped?.message.payload as Record<string, unknown>).subject).toBe('agent');
  });

  it('infra: conditions become assertions; codes outside the target are no_data', () => {
    const conditions = [
      { name: 'brokers', level: 'ok' as const, reason: null, params: {} },
      { name: 'lag', level: 'critical' as const, reason: 'lag_over', params: { group: 'g1', lag: 9000 } },
    ];
    const mapped = map({ family: 'infra', kind: 'kafka', result: { outcome: 'fail', level: 'critical', latencyMs: 9, error: null, conditions, payload: { groups: 1 }, state: null } });
    expect(mapped?.outcome).toBe('fail');
    expect(mapped?.message.error).toBe('lag: critical (lag_over)');
    const payload = mapped?.message.payload as Record<string, unknown>;
    expect(payload.level).toBe('critical');
    expect((payload.assertions as unknown[]).length).toBe(2);
    for (const code of ['address_refused', 'too_large', 'config_invalid', 'secret_missing', 'options_invalid', 'unsupported'] as const) {
      const failed = map({ family: 'infra', kind: 'k8s', result: { outcome: 'fail', level: 'failed', latencyMs: 1, error: { code, params: {} }, conditions: [], payload: null, state: null } });
      expect(failed?.outcome).toBe('no_data');
      expect(failed?.judgesTarget).toBe(false);
    }
    const unavailable = map({ family: 'infra', kind: 'node', result: { outcome: 'fail', level: 'failed', latencyMs: 1, error: { code: 'address_unavailable', params: {} }, conditions: [], payload: null, state: null } }, 'resolver_broken');
    expect(unavailable?.outcome).toBe('fail');
    expect((unavailable?.message.payload as Record<string, unknown>).dial_reason).toBe('resolver_broken');
  });

  it('infra: a run that could not judge anything is no_data', () => {
    const conditions = [{ name: 'cpu', level: 'no_data' as const, reason: 'no_previous_sample', params: {} }];
    const mapped = map({ family: 'infra', kind: 'node', result: { outcome: 'no_data', level: 'no_data', latencyMs: 9, error: null, conditions, payload: {}, state: null } });
    expect(mapped?.outcome).toBe('no_data');
    expect(mapped?.judgesTarget).toBe(false);
    expect(mapped?.message.ok).toBe(false);
  });

  it('codes of the agent itself are no_data with their subject', () => {
    const mapped = map({ family: 'agent', kind: 'http', code: 'secret_missing', params: { field: 'headers' } });
    expect(mapped?.outcome).toBe('no_data');
    expect((mapped?.message.payload as Record<string, unknown>).subject).toBe('configuration');
  });

  it('bounds the payload so that it always passes the contract', () => {
    const hostile: Record<string, unknown> = { '\u0000': 1, __proto__x: 2 };
    let deep: Record<string, unknown> = hostile;
    for (let i = 0; i < 50; i += 1) {
      deep.next = { s: 'x'.repeat(50_000), list: Array.from({ length: 5000 }, (_v, j) => ({ j, bad: '\uD800' })) };
      deep = deep.next as Record<string, unknown>;
    }
    const mapped = map({ family: 'data', kind: 'postgres', subjects: POSTGRES_CODE_SUBJECTS, result: { ok: true, latency_ms: 700_000, error: null, payload: hostile } });
    expect(mapped?.message.latency_ms).toBe(600_000);
    expect(encodeAgentMessage(mapped?.message ?? withoutDetails({} as never))).not.toBeNull();
    expect(boundedJson(Number.NaN)).toBeNull();
    expect(boundedJson(10n)).toBe('10');
  });

  it('reports results lost by a full buffer', () => {
    const mapped = toResultMessage({ checkId: CHECK, envId: ENV, raw: { family: 'agent', kind: 'tcp', code: 'internal_error', params: {} }, dial: null, startedAtMs: AT, droppedTotal: 7 });
    expect((mapped?.message.payload as Record<string, unknown>).agent).toEqual({ dropped_results: 7 });
  });

  describe('K4: the names of the server certificate (chain[0].alt_names, the API serves them as san)', () => {
    const VALID_TO = Date.parse('2027-01-09T12:00:00.000Z');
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
    const sslRun = (chain: readonly SslCertificate[], issues: readonly SslIssue[] = []): RawRun => ({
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
          phases,
        },
      });
    const chainOf = (chain: readonly SslCertificate[]) => (payloadOf(sslRun(chain)) as { details: { chain: Record<string, unknown>[] } }).details.chain;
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

    it(`keeps at most MAX_CERT_SAN (${String(MAX_CERT_SAN)}) names, the first ones, within the agent's message contract`, () => {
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
      const mapped = map(sslRun(chain, issues));
      const payload = mapped?.message.payload as { details: { chain: Record<string, unknown>[] }; details_dropped?: boolean };
      const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      // the message fits the agent's contract as it is: the fallback without details (withoutDetails) is not needed
      expect(encodeAgentMessage(mapped?.message ?? withoutDetails({} as never))).not.toBeNull();
      expect(payload.details_dropped).toBeUndefined();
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
});
