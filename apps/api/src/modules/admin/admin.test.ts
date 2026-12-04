// The operator side without routes: the operator principal and its guard, suspicious sign-ups, the health of the installation.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/index.ts';
import { routesOfModule } from '../../app/route.ts';
import { type AbuseThresholds, flagSignup, signupAddressKey } from './abuse.ts';
import { collectHealth, type HealthProbe } from './health.ts';
import { apiModule } from './module.ts';
import { credentialDigest, OperatorAuthenticator, type OperatorEntry, requireOperator } from './operator.ts';

const OP1 = '0190a5b0-0000-7000-8000-0000000000f1';
const OP2 = '0190a5b0-0000-7000-8000-0000000000f2';
const credential = (): string => `dz_op_${randomBytes(32).toString('base64url')}`;

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    if (error instanceof ApiError) return error.code;
    throw error;
  }
};

describe('module', () => {
  it('has no routes until the foundation knows the operator principal (README.md)', () => {
    expect(apiModule.name).toBe('admin');
    expect(routesOfModule(apiModule.module)).toEqual([]);
  });
});

describe('the operator principal', () => {
  const c1 = credential();
  const c2 = credential();
  const entries: OperatorEntry[] = [
    { operatorId: OP1, credentialSha256: credentialDigest(c1), disabled: false },
    { operatorId: OP2, credentialSha256: credentialDigest(c2), disabled: true },
  ];
  const auth = new OperatorAuthenticator(entries);

  it('a known credential gives the operator; the guard lets exactly that principal through', () => {
    const principal = auth.authenticate(`Bearer ${c1}`);
    expect(principal).toEqual({ kind: 'operator', operatorId: OP1 });
    expect(requireOperator(principal)).toBe(principal);
  });

  it('no operator credential: not recognised (another way may be); a session, API or agent token is never an operator', () => {
    expect(auth.authenticate(undefined)).toBeNull();
    expect(auth.authenticate('Bearer dz_live_abc')).toBeNull();
    expect(auth.authenticate('Bearer dz_agent_abc')).toBeNull();
    expect(auth.authenticate('Basic abc')).toBeNull();
  });

  it('a malformed, unknown or disabled operator credential is unauthenticated, never a fall-through', () => {
    expect(codeOf(() => auth.authenticate('Bearer dz_op_short'))).toBe('unauthenticated');
    expect(codeOf(() => auth.authenticate(`Bearer ${credential()}`))).toBe('unauthenticated');
    expect(codeOf(() => auth.authenticate(`Bearer ${c2}`))).toBe('unauthenticated');
    expect(codeOf(() => auth.authenticate(`Bearer ${c1}x`))).toBe('unauthenticated');
    expect(codeOf(() => auth.authenticate([`Bearer ${c1}`, `Bearer ${c1}`]))).toBe('unauthenticated');
  });

  it('a company role of any rank, a token, or a forged look-alike is answered like a route that does not exist', () => {
    const owner = { kind: 'user', userId: OP1, via: 'session', sessionId: null, source: 'web', role: 'owner' };
    for (const principal of [
      owner,
      { kind: 'token', tokenId: OP1, orgId: OP2, scopes: ['services:write'], envScope: null },
      { kind: 'operator', operatorId: OP1 },
      Object.freeze({ kind: 'operator', operatorId: OP1 }),
      null,
      undefined,
      'operator',
    ]) {
      expect(codeOf(() => requireOperator(principal))).toBe('not_found');
    }
  });

  it('the registry is validated when it is loaded', () => {
    const good = entries[0];
    if (good === undefined) throw new Error('fixture');
    expect(() => new OperatorAuthenticator([good, { ...good }])).toThrow(RangeError);
    expect(() => new OperatorAuthenticator([{ ...good, operatorId: 'root' }])).toThrow(RangeError);
    expect(() => new OperatorAuthenticator([{ ...good, credentialSha256: Buffer.alloc(16) }])).toThrow(RangeError);
    expect(() => new OperatorAuthenticator([{ ...good, disabled: 'no' as unknown as boolean }])).toThrow(RangeError);
    expect(() => new OperatorAuthenticator(Array.from({ length: 51 }, () => good))).toThrow(RangeError);
    expect(() => credentialDigest('dz_op_nope')).toThrow(RangeError);
  });

  it('a registry changed by its owner after loading changes nothing', () => {
    const buffer = Buffer.from(credentialDigest(c1));
    const own = new OperatorAuthenticator([{ operatorId: OP1, credentialSha256: buffer, disabled: false }]);
    buffer.fill(0);
    expect(own.authenticate(`Bearer ${c1}`)).toEqual({ kind: 'operator', operatorId: OP1 });
  });
});

describe('suspicious sign-ups', () => {
  const thresholds: AbuseThresholds = { companiesPerAddress: 5, checksInFirstWindow: 100, refusedTargets: 20 };
  const clean = { companiesFromAddress: 1, checksInFirstWindow: 10, refusedTargets: 0 };

  it('below every threshold: no flag; exactly at a threshold: flagged', () => {
    expect(flagSignup(clean, thresholds)).toEqual([]);
    expect(flagSignup({ ...clean, companiesFromAddress: 4, checksInFirstWindow: 99, refusedTargets: 19 }, thresholds)).toEqual([]);
    expect(flagSignup({ ...clean, companiesFromAddress: 5 }, thresholds)).toEqual(['many_companies_same_address']);
    expect(flagSignup({ ...clean, checksInFirstWindow: 100 }, thresholds)).toEqual(['check_burst']);
    expect(flagSignup({ ...clean, refusedTargets: 20 }, thresholds)).toEqual(['port_scan']);
    expect(flagSignup({ companiesFromAddress: 9, checksInFirstWindow: 200, refusedTargets: 300 }, thresholds)).toEqual([
      'many_companies_same_address',
      'check_burst',
      'port_scan',
    ]);
  });

  it('signals that are not counts are a flag of their own, never "clean"', () => {
    for (const signals of [
      { ...clean, companiesFromAddress: Number.NaN },
      { ...clean, checksInFirstWindow: -1 },
      { ...clean, refusedTargets: 1.5 },
      { ...clean, refusedTargets: Number.POSITIVE_INFINITY },
      { ...clean, companiesFromAddress: undefined as unknown as number },
      { ...clean, checksInFirstWindow: '500' as unknown as number },
    ]) {
      expect(flagSignup(signals, thresholds)).toEqual(['signals_invalid']);
    }
  });

  it('thresholds without a value are a programming error', () => {
    for (const bad of [0, -1, Number.NaN, 2.5]) {
      expect(() => flagSignup(clean, { ...thresholds, companiesPerAddress: bad })).toThrow(RangeError);
    }
  });

  it('sign-ups are grouped by IPv4 address and IPv6 /64; an unreadable address is grouped with nobody', () => {
    expect(signupAddressKey('203.0.113.7')).toBe('203.0.113.7');
    expect(signupAddressKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(signupAddressKey('2001:db8:1:2:aaaa::1')).toBe(signupAddressKey('2001:db8:1:2:bbbb::2'));
    expect(signupAddressKey('2001:db8:1:3::1')).not.toBe(signupAddressKey('2001:db8:1:2::1'));
    for (const bad of [undefined, '', 'not an address']) expect(signupAddressKey(bad)).toBeNull();
  });
});

describe('the health of the installation', () => {
  const probe = (name: string, check: HealthProbe['check']): HealthProbe => ({ name, check });

  it('each part as it reports; the whole is the worst one', async () => {
    const snapshot = await collectHealth(
      [
        probe('api', () => Promise.resolve({ state: 'ok' })),
        probe('postgres', () => Promise.resolve({ state: 'degraded', code: 'connections_high' })),
      ],
      1_000,
    );
    expect(snapshot).toEqual({
      state: 'degraded',
      components: [
        { name: 'api', state: 'ok', code: null },
        { name: 'postgres', state: 'degraded', code: 'connections_high' },
      ],
    });
  });

  it('a probe that throws is down with a fixed code: its message (an address) never reaches the answer', async () => {
    const snapshot = await collectHealth([probe('redis', () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.7:6379')))], 1_000);
    expect(snapshot).toEqual({ state: 'down', components: [{ name: 'redis', state: 'down', code: 'probe_failed' }] });
    expect(JSON.stringify(snapshot)).not.toContain('10.0.0.7');
  });

  it('a probe that does not answer in time is unknown and is aborted; the others are not held up', async () => {
    let aborted = false;
    const started = Date.now();
    const snapshot = await collectHealth(
      [
        probe('queue_checks', (signal) => new Promise(() => signal.addEventListener('abort', () => (aborted = true)))),
        probe('api', () => Promise.resolve({ state: 'ok' })),
      ],
      50,
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(aborted).toBe(true);
    expect(snapshot.state).toBe('unknown');
    expect(snapshot.components).toEqual([
      { name: 'queue_checks', state: 'unknown', code: 'timeout' },
      { name: 'api', state: 'ok', code: null },
    ]);
  });

  it('a report off its form is unknown; a code off its form is replaced; down outranks unknown', async () => {
    const snapshot = await collectHealth(
      [
        probe('a', () => Promise.resolve({ state: 'fine' } as unknown as { state: 'ok' })),
        probe('b', () => Promise.resolve({ state: 'down', code: 'host db.internal:5432 refused' })),
        probe('c', () => Promise.resolve(null as unknown as { state: 'ok' })),
      ],
      1_000,
    );
    expect(snapshot.components).toEqual([
      { name: 'a', state: 'unknown', code: 'report_invalid' },
      { name: 'b', state: 'down', code: 'unspecified' },
      { name: 'c', state: 'unknown', code: 'report_invalid' },
    ]);
    expect(snapshot.state).toBe('down');
  });

  it('no probes is not "all well"; bad names, too many probes and bad time limits are refused', async () => {
    expect(await collectHealth([], 1_000)).toEqual({ state: 'unknown', components: [] });
    const ok = (): Promise<{ state: 'ok' }> => Promise.resolve({ state: 'ok' });
    await expect(collectHealth([probe('a', ok), probe('a', ok)], 1_000)).rejects.toThrow(RangeError);
    await expect(collectHealth([probe('Bad Name', ok)], 1_000)).rejects.toThrow(RangeError);
    await expect(collectHealth(Array.from({ length: 51 }, (_, i) => probe(`p${String(i)}`, ok)), 1_000)).rejects.toThrow(RangeError);
    for (const bad of [0, Number.NaN, 60_001, 1.5]) await expect(collectHealth([], bad)).rejects.toThrow(RangeError);
  });
});
