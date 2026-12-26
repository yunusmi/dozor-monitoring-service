// The rules of the operator side without a server: the operator credential, the admin policy, suspicious sign-ups, the company state,
// the health of the installation, the answers built from the aggregates (a stand-in of the operator scope), and the server command.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { adminEndpoints, CompaniesResponse, isAdminEndpoint, SignupsResponse } from '@dozor/contracts/admin';
import { SIGNUP_FLAGS as DATABASE_FLAGS } from '@dozor/database/models/operator';
import { describe, expect, it } from 'vitest';
import { carriesOperatorCredential, credentialDigest, operatorCredentialOf } from '../../app/operator.ts';
import type { OperatorApiScope } from '../../app/index.ts';
import { type AbuseThresholds, flagSignup, SIGNUP_FLAGS, signupAddressKey } from './abuse.ts';
import { parseArgs, UsageError } from './cli/cli.ts';
import { newCredential, operatorName, RegistryError } from './cli/registry.ts';
import { companyState, readCompanies, regionOf } from './companies.ts';
import { collectHealth, databaseHealth, type HealthProbe, queuePartName, worstState } from './health.ts';
import { checkAdminPolicy, SHIPPED_ADMIN_POLICY } from './policy.ts';
import { readSignups } from './signups.ts';

const credential = (): string => `dz_op_${randomBytes(32).toString('base64url')}`;
const NOW = new Date('2026-12-24T12:00:00.000Z');
const DAY = 86_400_000;
const ORG_A = '0190a5b0-0000-7000-8000-0000000000a1';
const ORG_B = '0190a5b0-0000-7000-8000-0000000000a2';

describe('the operator credential in a request', () => {
  it('a well-formed credential after Bearer (any case of the scheme) gives its SHA-256', () => {
    const c = credential();
    for (const header of [`Bearer ${c}`, `bearer ${c}`, `BEARER\t${c}  `]) {
      expect(operatorCredentialOf({ authorization: header })).toEqual({ kind: 'credential', digest: credentialDigest(c) });
    }
  });

  it('anything that names the prefix but is not exactly one credential is malformed, never another way', () => {
    const c = credential();
    for (const header of ['Bearer dz_op_short', `Bearer ${c}x`, `Bearer ${c} ${c}`, `Basic ${c}`, c, `Token ${c}`, `Bearer DZ_OP_${c.slice(6)}`]) {
      expect(operatorCredentialOf({ authorization: header }).kind, header.slice(0, 10)).toBe('malformed');
      expect(carriesOperatorCredential({ authorization: header })).toBe(true);
    }
  });

  it('other credentials are none of its business, also when their random part holds the letters', () => {
    for (const headers of [{}, { authorization: 'Bearer dz_at_abc' }, { authorization: 'Bearer dz_ci_xdz_op_y' }, { authorization: 'Bearer dz_agent_1' }, { cookie: `dz_session=${credential()}` }]) {
      expect(operatorCredentialOf(headers)).toEqual({ kind: 'none' });
      expect(carriesOperatorCredential(headers)).toBe(false);
    }
  });

  it('the digest is of the exact credential; anything else is refused', () => {
    const c = credential();
    expect(credentialDigest(c)).toHaveLength(32);
    expect(credentialDigest(c).equals(credentialDigest(`dz_op_${c.slice(6)}`))).toBe(true);
    for (const bad of ['dz_op_nope', `${c} `, c.toUpperCase(), `dz_at_${c.slice(6)}`]) expect(() => credentialDigest(bad)).toThrow(RangeError);
  });
});

describe('the contracts of the operator API', () => {
  it('every route is marked for the operator, under /api/admin/v1, audited, no way of a company, no key', () => {
    expect(adminEndpoints.length).toBe(10);
    for (const e of adminEndpoints) {
      expect(isAdminEndpoint(e)).toBe(true);
      expect(e.path.startsWith('/api/admin/v1/')).toBe(true);
      expect(e.auth).toEqual([]);
      expect([e.audited, e.idempotent, e.minRole, e.action]).toEqual([true, false, null, null]);
    }
    expect(new Set(adminEndpoints.map((e) => e.id)).size).toBe(adminEndpoints.length);
  });

  it('the flags are the closed list of the database', () => {
    expect([...SIGNUP_FLAGS]).toEqual([...DATABASE_FLAGS]);
  });
});

describe('the admin policy, the one place of the numbers', () => {
  it('the shipped policy passes and is frozen', () => {
    const checked = checkAdminPolicy(SHIPPED_ADMIN_POLICY);
    expect(checked).toEqual(SHIPPED_ADMIN_POLICY);
    expect(Object.isFrozen(checked.signup)).toBe(true);
  });

  it('a missing, fractional, non-finite or out-of-range number stops the start', () => {
    const p = SHIPPED_ADMIN_POLICY;
    const bad = [
      { ...p, companies: { ...p.companies, noisyAlerts: 0 } },
      { ...p, companies: { ...p.companies, windowDays: 1.5 } },
      { ...p, companies: { ...p.companies, activeDays: Number.NaN } },
      { ...p, signup: { ...p.signup, companiesPerAddress: 1 } },
      { ...p, signup: { ...p.signup, firstWindowMs: 31 * DAY } },
      { ...p, signup: { ...p.signup, lookbackDays: 91 } },
      { ...p, signup: { ...p.signup, checksInFirstWindow: Number.POSITIVE_INFINITY } },
      { ...p, health: { ...p.health, checksLateMs: undefined as unknown as number } },
    ];
    for (const policy of bad) expect(() => checkAdminPolicy(policy)).toThrow(RangeError);
  });
});

describe('suspicious sign-ups', () => {
  const thresholds: AbuseThresholds = { companiesPerAddress: 5, checksInFirstWindow: 100, refusedTargets: 20 };
  const clean = { companiesFromAddress: 1, checksInFirstWindow: 10, refusedTargets: 0 };

  it('below every threshold: no flag; exactly at a threshold: flagged', () => {
    expect(flagSignup(clean, thresholds)).toEqual([]);
    expect(flagSignup({ companiesFromAddress: 4, checksInFirstWindow: 99, refusedTargets: 19 }, thresholds)).toEqual([]);
    expect(flagSignup({ ...clean, companiesFromAddress: 5 }, thresholds)).toEqual(['many_companies_same_address']);
    expect(flagSignup({ ...clean, checksInFirstWindow: 100 }, thresholds)).toEqual(['check_burst']);
    expect(flagSignup({ ...clean, refusedTargets: 20 }, thresholds)).toEqual(['port_scan']);
    expect(flagSignup({ companiesFromAddress: 9, checksInFirstWindow: 200, refusedTargets: 300 }, thresholds)).toEqual(['many_companies_same_address', 'check_burst', 'port_scan']);
  });

  it('an unknown address and uncounted refusals flag nothing by themselves (never a scan, never a group)', () => {
    expect(flagSignup({ companiesFromAddress: null, checksInFirstWindow: 10, refusedTargets: null }, thresholds)).toEqual([]);
    expect(flagSignup({ companiesFromAddress: null, checksInFirstWindow: 100, refusedTargets: null }, thresholds)).toEqual(['check_burst']);
  });

  it('signals that are not counts are a flag of their own, never "clean"', () => {
    for (const signals of [
      { ...clean, companiesFromAddress: Number.NaN },
      { ...clean, companiesFromAddress: 0 },
      { ...clean, checksInFirstWindow: -1 },
      { ...clean, checksInFirstWindow: null as unknown as number },
      { ...clean, refusedTargets: 1.5 },
      { ...clean, refusedTargets: Number.POSITIVE_INFINITY },
      { ...clean, companiesFromAddress: undefined as unknown as number },
      { ...clean, checksInFirstWindow: '500' as unknown as number },
    ]) {
      expect(flagSignup(signals, thresholds)).toEqual(['signals_invalid']);
    }
  });

  it('thresholds without a value are a programming error', () => {
    for (const bad of [0, -1, Number.NaN, 2.5]) expect(() => flagSignup(clean, { ...thresholds, companiesPerAddress: bad })).toThrow(RangeError);
  });

  it('sign-ups are grouped by IPv4 address and IPv6 /64; an unreadable address is grouped with nobody', () => {
    expect(signupAddressKey('203.0.113.7')).toBe('203.0.113.7');
    expect(signupAddressKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(signupAddressKey('2001:db8:1:2:aaaa::1')).toBe(signupAddressKey('2001:db8:1:2:bbbb::2'));
    expect(signupAddressKey('2001:db8:1:3::1')).not.toBe(signupAddressKey('2001:db8:1:2::1'));
    for (const bad of [undefined, '', 'not an address']) expect(signupAddressKey(bad)).toBeNull();
  });
});

describe('the state of a company (Q5 status column)', () => {
  const policy = SHIPPED_ADMIN_POLICY.companies;
  const at = (daysBefore: number): Date => new Date(NOW.getTime() - daysBefore * DAY);

  it('inactive without a session and a change within the window, exactly at its edge still active', () => {
    expect(companyState({ lastSeenAt: null, lastAuditAt: null, alerts: 0 }, NOW, policy)).toBe('inactive');
    expect(companyState({ lastSeenAt: at(31), lastAuditAt: at(40), alerts: 9_999 }, NOW, policy)).toBe('inactive');
    expect(companyState({ lastSeenAt: at(30), lastAuditAt: null, alerts: 0 }, NOW, policy)).toBe('active');
    expect(companyState({ lastSeenAt: null, lastAuditAt: at(1), alerts: 0 }, NOW, policy)).toBe('active');
  });

  it('noisy from exactly the threshold of alerts', () => {
    expect(companyState({ lastSeenAt: at(0), lastAuditAt: null, alerts: policy.noisyAlerts - 1 }, NOW, policy)).toBe('active');
    expect(companyState({ lastSeenAt: at(0), lastAuditAt: null, alerts: policy.noisyAlerts }, NOW, policy)).toBe('noisy_alerts');
  });

  it('a region outside the contract is a fault, never another region', () => {
    expect(regionOf('ru')).toBe('ru');
    expect(() => regionOf('us')).toThrow();
  });
});

describe('the health of the installation', () => {
  const probe = (name: string, check: HealthProbe['check']): HealthProbe => ({ name, check });

  it('from the database counts: agents offline and late queues degrade, the scheduler too', () => {
    expect(databaseHealth({ agents: 0, agentsOnline: 0, checksDueLate: 0, outbox: [] })).toEqual([
      { name: 'api', state: 'ok', code: null },
      { name: 'postgres', state: 'ok', code: null },
      { name: 'agents', state: 'ok', code: null },
      { name: 'scheduler', state: 'ok', code: null },
    ]);
    const parts = databaseHealth({ agents: 3, agentsOnline: 2, checksDueLate: 1, outbox: [{ kind: 'notify.email', pending: 5, late: 1 }, { kind: 'webhook', pending: 2, late: 0 }] });
    expect(parts).toContainEqual({ name: 'agents', state: 'degraded', code: 'agents_offline' });
    expect(parts).toContainEqual({ name: 'scheduler', state: 'degraded', code: 'checks_due_late' });
    expect(parts).toContainEqual({ name: 'queue_notify_email', state: 'degraded', code: 'outbox_late' });
    expect(parts).toContainEqual({ name: 'queue_webhook', state: 'ok', code: null });
    expect(worstState(parts.map((p) => p.state))).toBe('degraded');
  });

  it('a count that is not one makes its part unknown, never ok', () => {
    const parts = databaseHealth({ agents: 1, agentsOnline: 2, checksDueLate: Number.NaN, outbox: [{ kind: 'x', pending: 1, late: 2 }] });
    expect(parts).toContainEqual({ name: 'agents', state: 'unknown', code: 'report_invalid' });
    expect(parts).toContainEqual({ name: 'scheduler', state: 'unknown', code: 'report_invalid' });
    expect(parts).toContainEqual({ name: 'queue_x', state: 'unknown', code: 'report_invalid' });
  });

  it('queue names are keys; many kinds are summed up, so the answer stays bounded', () => {
    expect(queuePartName('Incident.Opened!')).toBe('queue_incident_opened');
    expect(queuePartName('...')).toBe('queue_unnamed');
    expect(queuePartName('x'.repeat(100))).toHaveLength(40);
    const outbox = Array.from({ length: 60 }, (_, i) => ({ kind: `k${String(i)}`, pending: 1, late: i === 55 ? 1 : 0 }));
    const parts = databaseHealth({ agents: 0, agentsOnline: 0, checksDueLate: 0, outbox });
    expect(parts.length).toBeLessThanOrEqual(50);
    expect(parts).toContainEqual({ name: 'queue_other', state: 'degraded', code: 'outbox_late' });
  });

  it('probes: each part as it reports; a throwing one is down without its message; no part is unknown', async () => {
    const snapshot = await collectHealth(
      [probe('api', () => Promise.resolve({ state: 'ok' })), probe('redis', () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.7:6379')))],
      1_000,
    );
    expect(snapshot).toEqual({ state: 'down', components: [{ name: 'api', state: 'ok', code: null }, { name: 'redis', state: 'down', code: 'probe_failed' }] });
    expect(JSON.stringify(snapshot)).not.toContain('10.0.0.7');
    expect(await collectHealth([], 1_000)).toEqual({ state: 'unknown', components: [] });
    expect(worstState([])).toBe('unknown');
  });
});

/** A stand-in of the operator scope: the statements of the aggregates by their function, the abuse flags by their where. */
function scopeWith(rows: Readonly<Record<string, Record<string, unknown>[]>>, flags: { orgId: string; flag: string }[] = []): { scope: OperatorApiScope; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const scope = {
    operatorId: '0190a5b0-0000-7000-8000-0000000000f1',
    transaction: {},
    query: (sql: string, values: unknown[] = []) => {
      calls.push([sql, ...values]);
      const name = /public\.(stats_[a-z_]+)\(/.exec(sql)?.[1] ?? '';
      return Promise.resolve(rows[name] ?? []);
    },
    models: {
      AbuseFlag: {
        findAll: ({ where }: { where: { orgId: string[] } }) => Promise.resolve(flags.filter((f) => where.orgId.includes(f.orgId))),
      },
    },
  };
  return { scope: scope as unknown as OperatorApiScope, calls };
}

const companyRow = (orgId: string, over: Record<string, unknown> = {}) => ({
  org_id: orgId,
  name: 'Acme',
  slug: 'acme',
  region: 'ru',
  created_at: new Date('2026-01-01T00:00:00Z'),
  deleting: false,
  members: '3',
  checks: '41',
  incidents: '4',
  alerts: '12',
  last_seen_at: new Date(NOW.getTime() - DAY),
  last_audit_at: null,
  ...over,
});

describe('the answers built from the aggregates', () => {
  const totals = [{ companies: '2', companies_new: '1', companies_deleting: '0', companies_active_members: '1', companies_active_audit: '0' }];

  it('companies: rows, state, open flags, totals of the platform and the windows of the policy', async () => {
    const { scope, calls } = scopeWith(
      {
        stats_companies: [companyRow(ORG_A), companyRow(ORG_B, { region: 'eu', last_seen_at: null, members: 1 })],
        stats_totals: totals,
        stats_deliveries: [{ channel: 'push', status: 'sent', deliveries: '7' }],
        stats_check_load: [{ region: 'ru', checks: '41', runs_per_minute: '12.5' }],
      },
      [{ orgId: ORG_B, flag: 'port_scan' }],
    );
    const answer = await readCompanies(scope, { region: 'all', cursor: null, limit: 2 }, NOW, SHIPPED_ADMIN_POLICY.companies);
    expect(CompaniesResponse.safeParse(answer).success).toBe(true);
    expect(answer.companies.map((c) => [c.id, c.state, c.flags])).toEqual([
      [ORG_A, 'active', []],
      [ORG_B, 'inactive', ['port_scan']],
    ]);
    expect(answer.totals).toMatchObject({ companies: 2, active_by_sessions: 1, active_by_changes: 0, active_days: 7, new_days: 30, deliveries_hours: 24 });
    expect(answer.next_cursor).toBe(ORG_B);
    // The window of the columns is the one of the policy (30 days before now).
    expect(calls.find((c) => String(c[0]).includes('stats_companies'))?.slice(1)).toEqual(['all', new Date(NOW.getTime() - 30 * DAY), null, 2]);
  });

  it('a short page is the last one', async () => {
    const { scope } = scopeWith({ stats_companies: [companyRow(ORG_A)], stats_totals: totals });
    const answer = await readCompanies(scope, { region: 'ru', cursor: ORG_B, limit: 5 }, NOW, SHIPPED_ADMIN_POLICY.companies);
    expect(answer.next_cursor).toBeNull();
    expect(answer.totals).toMatchObject({ companies: 1, active_by_sessions: 1, deliveries: null });
    expect(answer.companies[0]?.inactive_days).toBe(1);
  });

  it('a count the database gives as something else fails the read, never a 0', async () => {
    const { scope } = scopeWith({ stats_companies: [companyRow(ORG_A, { checks: 'NaN' })], stats_totals: totals });
    await expect(readCompanies(scope, { region: 'all', cursor: null, limit: 5 }, NOW, SHIPPED_ADMIN_POLICY.companies)).rejects.toThrow();
  });

  it('sign-ups: the signals, the flags of the thresholds, refused targets never counted', async () => {
    const { scope, calls } = scopeWith({
      stats_signup_signals: [
        { org_id: ORG_A, created_at: NOW, has_address: true, companies_from_address: '5', checks_in_first_window: '3' },
        { org_id: ORG_B, created_at: NOW, has_address: false, companies_from_address: null, checks_in_first_window: '100' },
      ],
    });
    const answer = await readSignups(scope, { cursor: null, limit: 10 }, NOW, SHIPPED_ADMIN_POLICY.signup);
    expect(SignupsResponse.safeParse(answer).success).toBe(true);
    expect(answer.items.map((i) => [i.org_id, i.flags, i.refused_targets])).toEqual([
      [ORG_A, ['many_companies_same_address'], null],
      [ORG_B, ['check_burst'], null],
    ]);
    expect(answer.thresholds).toEqual({ companies_per_address: 5, checks_in_first_window: 100, refused_targets: 20, first_window_hours: 1, lookback_days: 30 });
    expect(answer.next_cursor).toBeNull();
    expect(calls[0]?.slice(1)).toEqual([new Date(NOW.getTime() - 30 * DAY), 3_600_000, null, 10]);
  });
});

describe('the server command', () => {
  it('parses the four commands; a wrong argument is named by its position, never echoed', () => {
    const id = '0190a5b0-0000-7000-8000-0000000000F1';
    expect(parseArgs(['issue', '--name', 'Юнус'])).toEqual({ kind: 'issue', name: 'Юнус' });
    expect(parseArgs(['rotate', '--id', id])).toEqual({ kind: 'rotate', id: id.toLowerCase() });
    expect(parseArgs(['disable', '--id', id])).toEqual({ kind: 'disable', id: id.toLowerCase() });
    expect(parseArgs(['list'])).toEqual({ kind: 'list' });
    const secret = credential();
    for (const argv of [[], [secret], ['issue'], ['issue', '--name'], ['issue', '--id', 'x'], ['rotate', '--id', 'nope'], ['list', 'x'], ['issue', '--name', 'a', 'b']]) {
      let message = '';
      try {
        parseArgs(argv);
      } catch (error) {
        expect(error).toBeInstanceOf(UsageError);
        message = (error as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain(secret);
    }
  });

  it('names are printable and bounded; credentials are of the operator form and never the same', () => {
    expect(operatorName('Ops 1')).toBe('Ops 1');
    for (const bad of [undefined, '', '   ', 'a'.repeat(121), 'line\nbreak', 'esc\u001b[31m', 'del\u007f']) expect(() => operatorName(bad)).toThrow(RegistryError);
    const a = newCredential();
    expect(() => credentialDigest(a)).not.toThrow();
    expect(newCredential()).not.toBe(a);
  });
});
