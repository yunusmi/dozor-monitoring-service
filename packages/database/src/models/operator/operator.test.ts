// The operator area without a database (T-197): the stored form of a sign-up address, the arguments the wrappers of the aggregates refuse
// before the database, and the rows they refuse to show (a value that cannot be read is a fault, never a 0).
import { describe, expect, it } from 'vitest';
import { DbError } from '../../client/errors.ts';
import { access, STATS_FUNCTIONS, STATS_READS } from './access.ts';
import {
  deleteExpiredSignups,
  MAX_FIRST_WINDOW_MS,
  recordSignup,
  signupAddress,
  statsCompanies,
  statsDeliveries,
  statsSignupSignals,
  type StatsRegion,
  statsTotals,
} from './index.ts';

/** A scope that answers every statement with `rows` and remembers what it was asked. */
function fake(rows: Record<string, unknown>[] = []) {
  const calls: { sql: string; values: readonly unknown[] }[] = [];
  return {
    calls,
    orgId: '0190a000-0000-7000-8000-000000000001',
    query: (sql: string, values: readonly unknown[] = []) => {
      calls.push({ sql, values });
      return Promise.resolve(rows);
    },
  };
}
const ORG = '0190a000-0000-7000-8000-000000000001';
const code = async (work: Promise<unknown>): Promise<string | null> =>
  work.then(
    () => null,
    (error: unknown) => (error instanceof DbError ? error.code : 'not a DbError'),
  );

describe('signupAddress', () => {
  it('keeps one address, maps IPv4 in IPv6 to IPv4, refuses everything else', () => {
    expect(signupAddress('203.0.113.5')).toBe('203.0.113.5');
    expect(signupAddress('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(signupAddress('::FFFF:203.0.113.5')).toBe('203.0.113.5');
    expect(signupAddress('2001:db8::1')).toBe('2001:db8::1');
    for (const bad of ['', 'x', '10.0.0.0/8', '2001:db8::/64', '203.0.113.5:443', ' 203.0.113.5', 'a'.repeat(65), null, undefined, 1]) {
      expect(signupAddress(bad), String(bad)).toBeNull();
    }
  });

  it('recordSignup writes the stored form in the scope of the company and nothing for a non-address', async () => {
    const scope = fake();
    await recordSignup(scope, '::ffff:198.51.100.1');
    expect(scope.calls).toEqual([{ sql: 'INSERT INTO org_signups (org_id, ip) VALUES ($1, $2::inet)', values: [ORG, '198.51.100.1'] }]);
    const other = fake();
    expect(await code(recordSignup(other, 'unknown'))).toBe('invalid_value');
    expect(other.calls).toEqual([]);
  });

  it('deleteExpiredSignups takes 1 to 10000 rows per call and reads its count', async () => {
    for (const limit of [0, 10_001, 1.5, Number.NaN]) expect(await code(deleteExpiredSignups(fake(), limit)), String(limit)).toBe('invalid_value');
    expect(await deleteExpiredSignups(fake([{ n: 3 }]), 100)).toBe(3);
    expect(await code(deleteExpiredSignups(fake([]), 100))).toBe('unknown');
  });
});

describe('the wrappers of the aggregates', () => {
  const since = new Date('2026-12-01T00:00:00Z');

  it('refuse bad arguments before the database', async () => {
    const scope = fake();
    expect(await code(statsTotals(scope, { newSince: new Date(Number.NaN), activeSince: since }))).toBe('invalid_value');
    expect(await code(statsCompanies(scope, { region: 'all', since, after: null, limit: 0 }))).toBe('invalid_value');
    expect(await code(statsCompanies(scope, { region: 'all', since, after: null, limit: 501 }))).toBe('invalid_value');
    expect(await code(statsCompanies(scope, { region: 'all', since, after: 'not-a-uuid', limit: 1 }))).toBe('invalid_value');
    const input: { region: StatsRegion; since: Date; after: null; limit: number } = { region: 'all', since, after: null, limit: 1 };
    Reflect.set(input, 'region', 'us');
    expect(await code(statsCompanies(scope, input))).toBe('invalid_value');
    for (const firstWindowMs of [0, -1, MAX_FIRST_WINDOW_MS + 1, 1.5]) {
      expect(await code(statsSignupSignals(scope, { since, firstWindowMs, after: null, limit: 1 })), String(firstWindowMs)).toBe('invalid_value');
    }
    expect(scope.calls).toEqual([]);
  });

  it('read counts given as text or numbers, and refuse a value that is not a count', async () => {
    const row = { companies: '12', companies_new: 3, companies_deleting: '0', companies_active_members: '5', companies_active_audit: '4' };
    expect(await statsTotals(fake([row]), { newSince: since, activeSince: since })).toEqual({
      companies: 12,
      companiesNew: 3,
      companiesDeleting: 0,
      companiesActiveMembers: 5,
      companiesActiveAudit: 4,
    });
    for (const bad of [null, '-1', '1.5', 'x', '99999999999999999', -1, Number.NaN]) {
      expect(await code(statsTotals(fake([{ ...row, companies: bad }]), { newSince: since, activeSince: since })), String(bad)).toBe('unknown');
    }
    expect(await code(statsTotals(fake([]), { newSince: since, activeSince: since }))).toBe('unknown');
    expect(await code(statsTotals(fake([row, row]), { newSince: since, activeSince: since }))).toBe('unknown');
  });

  it('refuse a page longer than asked and a channel that is not known', async () => {
    const company = {
      org_id: ORG,
      name: 'Demo',
      slug: 'demo',
      region: 'eu',
      created_at: since,
      deleting: false,
      members: '1',
      checks: '2',
      incidents: '0',
      alerts: '0',
      last_seen_at: null,
      last_audit_at: since,
    };
    expect(await statsCompanies(fake([company]), { region: 'all', since, after: null, limit: 1 })).toEqual([
      {
        orgId: ORG,
        name: 'Demo',
        slug: 'demo',
        region: 'eu',
        createdAt: since,
        deleting: false,
        members: 1,
        checks: 2,
        incidents: 0,
        alerts: 0,
        lastSeenAt: null,
        lastAuditAt: since,
      },
    ]);
    expect(await code(statsCompanies(fake([company, company]), { region: 'all', since, after: null, limit: 1 }))).toBe('unknown');
    expect(await code(statsCompanies(fake([{ ...company, created_at: 'yesterday' }]), { region: 'all', since, after: null, limit: 1 }))).toBe('unknown');
    expect(await code(statsDeliveries(fake([{ channel: 'sms', status: 'sent', deliveries: '1' }]), { since }))).toBe('unknown');
    expect(await statsDeliveries(fake([{ channel: 'other', status: 'sent', deliveries: '1' }]), { since })).toEqual([{ channel: 'other', status: 'sent', deliveries: 1 }]);
  });

  it('a known address counts at least its own company, an unknown one counts nothing', async () => {
    const signal = { org_id: ORG, created_at: since, has_address: true, companies_from_address: '2', checks_in_first_window: '7' };
    const read = (row: Record<string, unknown>) => statsSignupSignals(fake([row]), { since, firstWindowMs: 3_600_000, after: null, limit: 1 });
    expect(await read(signal)).toEqual([{ orgId: ORG, createdAt: since, hasAddress: true, companiesFromAddress: 2, checksInFirstWindow: 7 }]);
    expect(await read({ ...signal, has_address: false, companies_from_address: null })).toEqual([
      { orgId: ORG, createdAt: since, hasAddress: false, companiesFromAddress: null, checksInFirstWindow: 7 },
    ]);
    expect(await code(read({ ...signal, companies_from_address: null }))).toBe('unknown');
    expect(await code(read({ ...signal, companies_from_address: '0' }))).toBe('unknown');
    expect(await code(read({ ...signal, has_address: false }))).toBe('unknown');
    const scope = fake([signal]);
    await statsSignupSignals(scope, { since, firstWindowMs: 3_600_000, after: null, limit: 1 });
    expect(scope.calls[0]?.values).toEqual([since, 3_600_000, null, 1]);
  });
});

describe('the declared rights of the area', () => {
  it('dozor_stats reads the same tables the policies are declared for, and the app reads no operator table', () => {
    expect(access.statsReads).toBe(STATS_READS);
    expect(access.definers).toBe(STATS_FUNCTIONS);
    for (const table of ['operators', 'operator_audit_log', 'abuse_flags', 'org_signups']) expect(access.tables[table]?.app.select, table).toBeUndefined();
    // Never a secret, a person or a check. outbox.payload is the one exception: stats_deliveries reads its source and channel and returns
    // only those (0004-25).
    const columns = Object.entries(STATS_READS).flatMap(([table, list]) => list.map((column) => `${table}.${column}`));
    expect(columns.filter((c) => /hash|_enc|mac|email|token|config|body|payload|ip$/.test(c))).toEqual(['outbox.payload', 'org_signups.ip']);
  });
});
