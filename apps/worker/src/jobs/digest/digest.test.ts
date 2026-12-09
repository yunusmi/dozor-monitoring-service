// The digest of one company against a fake database (T-328): off, malformed (logged once per version), not due, late, sent before, sent
// with its content, the SLO part failing on its own; and the pure pieces of the content (sections by service type, SSL attention and order).
import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import type { Query } from '../../notifier/core/rows.ts';
import { fakeQuery, memoryLogger } from '../../notifier/core/fakes.test-support.ts';
import { OnceLog } from '../../notifier/digest/once-log.ts';
import { SEND_ONCE_SQL } from '../../notifier/digest/once.ts';
import { INTERIM_BURN_POLICY, INTERIM_DIGEST_POLICY } from '../../notifier/digest/params.ts';
import { readScheduledMessage } from '../../notifier/digest/payload.ts';
import { compareSsl, daysLeftOf, sectionTally, SSL_SQL, sslAttention } from './content.ts';
import { DigestJob, digestCompany as visit } from './digest.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const ENV = '01890000-0000-7000-8000-000000000002';
const ENV2 = '01890000-0000-7000-8000-000000000003';
const CHECK = '01890000-0000-7000-8000-000000000004';
const SERVICE = '01890000-0000-7000-8000-000000000005';
const SLOT = Date.parse('2026-12-09T06:00:00Z');

const settingsRow = (over: Record<string, unknown> = {}): Row => ({
  enabled: true,
  send_time: '09:00',
  timezone: 'Europe/Moscow',
  sections: ['services', 'infrastructure', 'resources', 'ssl', 'alerts'],
  enabled_at: new Date('2026-12-01T00:00:00Z'),
  ...over,
});

interface Db {
  settings?: Row | undefined;
  sentBefore?: boolean;
  inserted?: boolean;
}

function db(o: Db) {
  return fakeQuery(
    () => SLOT,
    (sql) => {
      if (sql.includes('FROM digest_settings')) return o.settings === undefined ? [] : [o.settings];
      if (sql.includes('FROM scheduled_sends')) return o.sentBefore === true ? [{ sent: 1 }] : [];
      if (sql.includes('FROM environments')) return [{ id: ENV, name: 'Production', n: 3 }, { id: ENV2, name: 'Staging', n: 3 }];
      if (sql.includes('FROM service_envs AS se')) {
        return [
          { env_id: ENV, type: 'http', total: 9, down: 2, down_names: ['billing', 'api'] },
          { env_id: ENV, type: 'cron', total: 2, down: 0, down_names: null },
          { env_id: ENV, type: 'postgres', total: 3, down: 0, down_names: null },
          { env_id: ENV2, type: 'server', total: 1, down: 1, down_names: ['node-1'] },
        ];
      }
      if (sql.includes("c.kind = 'ssl'")) return [{ id: CHECK, service_id: SERVICE, env_ids: null, host: 'auth.example.test', service: 'auth' }];
      if (sql.includes('FROM service_envs WHERE')) return [{ service_id: SERVICE, env_id: ENV }, { service_id: SERVICE, env_id: ENV2 }];
      if (sql === SSL_SQL) {
        return [
          { i: 1, outcome: 'fail', level: 'warning', days_left: '9' },
          { i: 2, outcome: 'ok', level: 'ok', days_left: '80' },
        ];
      }
      if (sql.includes('FROM incidents WHERE')) return [{ env_id: ENV, total: 4, critical: 1, open: 0 }];
      if (sql.includes('FROM slos')) return [];
      if (sql.includes('FOR KEY SHARE')) return [{ id: ORG }];
      if (sql === SEND_ONCE_SQL) return o.inserted === false ? [] : [{ id: '99' }];
      return undefined;
    },
  );
}

const deps = (logger = memoryLogger()) => ({ policy: INTERIM_DIGEST_POLICY, minEvents: INTERIM_BURN_POLICY.minEvents, logger, once: new OnceLog(logger) });

/** One company at `nowMs`: every scope of the visit runs on `query`. */
const digestCompany = (query: Query, orgId: string, nowMs: number, d: ReturnType<typeof deps>) =>
  visit(orgId, (fn) => fn(query), { ...d, clock: () => Promise.resolve(nowMs) });

describe('digestCompany', () => {
  it('no settings and switched off: nothing is read beyond the settings', async () => {
    for (const settings of [undefined, settingsRow({ enabled: false, enabled_at: null })]) {
      const { query, statements } = db({ settings });
      expect(await digestCompany(query, ORG, SLOT, deps())).toEqual({ off: 1 });
      expect(statements).toHaveLength(1);
    }
  });

  it('malformed settings fail closed and are reported by field name only, once per settings version', async () => {
    const d = deps();
    const { query, statements } = db({ settings: settingsRow({ timezone: 'Nowhere/Land', updated_at: new Date(1) }) });
    expect(await digestCompany(query, ORG, SLOT, d)).toEqual({ invalid: 1 });
    expect(statements).toHaveLength(1);
    expect(d.logger.lines).toEqual([{ level: 'warn', event: 'digest.settings_invalid', fields: { orgId: ORG, field: 'timezone' } }]);
    // every pass of the day: still closed, logged no more; changed and still malformed: logged again
    expect(await digestCompany(query, ORG, SLOT + 60_000, d)).toEqual({ invalid: 1 });
    expect(d.logger.lines).toHaveLength(1);
    const changed = db({ settings: settingsRow({ send_time: '25:00', updated_at: new Date(2) }) });
    expect(await digestCompany(changed.query, ORG, SLOT, d)).toEqual({ invalid: 1 });
    expect(d.logger.lines.map((l) => l.fields['field'])).toEqual(['timezone', 'send_time']);
  });

  it('a minute before the slot and too late: nothing is written', async () => {
    const { query, statements } = db({ settings: settingsRow({ enabled_at: new Date(SLOT - 3_600_000) }) });
    expect(await digestCompany(query, ORG, SLOT - 60_000, deps())).toEqual({ not_due: 1 });
    expect(await digestCompany(query, ORG, SLOT + 61 * 60_000, deps())).toEqual({ late: 1 });
    expect(statements.every((s) => !s.sql.includes('outbox'))).toBe(true);
  });

  it('sent before: the content is not gathered again', async () => {
    const { query, statements } = db({ settings: settingsRow(), sentBefore: true });
    expect(await digestCompany(query, ORG, SLOT, deps())).toEqual({ before: 1 });
    expect(statements.map((s) => s.values)).toEqual([[ORG], [ORG, 'digest', '2026-12-09']]);
  });

  it('at the slot: gathers the content and writes it once under the local date', async () => {
    const { query, statements } = db({ settings: settingsRow() });
    expect(await digestCompany(query, ORG, SLOT, deps())).toEqual({ sent: 1 });
    const send = statements.find((s) => s.sql === SEND_ONCE_SQL);
    expect(send?.values.slice(0, 3)).toEqual([ORG, 'digest', '2026-12-09']);
    const message = readScheduledMessage('notify', JSON.parse(String(send?.values[3])));
    expect(message?.kind).toBe('digest');
    if (message?.kind !== 'digest') throw new Error('not a digest');
    expect(message.payload).toMatchObject({ date: '2026-12-09', slotAt: SLOT, timezone: 'Europe/Moscow', moreEnvs: 1, sloWarnings: [], sloSkipped: 0, sloUnavailable: false });
    expect(message.payload.envs).toEqual([
      {
        envId: ENV,
        name: 'Production',
        services: { total: 11, down: 2, downNames: ['api', 'billing'] },
        infrastructure: { total: 3, down: 0, downNames: [] },
        resources: { total: 0, down: 0, downNames: [] },
        ssl: { total: 1, attention: 1, entries: [{ host: 'auth.example.test', daysLeft: 9, level: 'warning' }] },
        alerts: { total: 4, critical: 1, open: 0 },
      },
      {
        envId: ENV2,
        name: 'Staging',
        services: { total: 0, down: 0, downNames: [] },
        infrastructure: { total: 0, down: 0, downNames: [] },
        resources: { total: 1, down: 1, downNames: ['node-1'] },
        ssl: { total: 1, attention: 0, entries: [] },
        alerts: { total: 0, critical: 0, open: 0 },
      },
    ]);
    // the alerts window is the 24 h before the slot (core digestWindow)
    const alerts = statements.find((s) => s.sql.includes('FROM incidents WHERE'));
    expect(alerts?.values.slice(2)).toEqual([new Date(SLOT - 86_400_000), new Date(SLOT)]);
  });

  it('only the chosen sections are read and written', async () => {
    const { query, statements } = db({ settings: settingsRow({ sections: ['alerts'] }) });
    expect(await digestCompany(query, ORG, SLOT, deps())).toEqual({ sent: 1 });
    expect(statements.some((s) => s.sql.includes('service_envs') || s.sql.includes('checks'))).toBe(false);
    const send = statements.find((s) => s.sql === SEND_ONCE_SQL);
    const payload = JSON.parse(String(send?.values[3])) as { envs: Record<string, unknown>[] };
    expect(Object.keys(payload.envs[0] ?? {})).toEqual(['envId', 'name', 'alerts']);
  });

  it('the SLO part fails on its own: the digest goes out without it and says so; the failure is logged', async () => {
    const d = deps();
    const { query: base, statements } = db({ settings: settingsRow() });
    // a statement timeout in the counts of the SLOs aborts that transaction only
    const query: Query = (sql, values) => (sql.includes('FROM slos') ? Promise.reject(new Error('canceling statement due to statement timeout')) : base(sql, values));
    let scopes = 0;
    const counts = await visit(ORG, (fn) => {
      scopes += 1;
      return fn(query);
    }, { ...d, clock: () => Promise.resolve(SLOT) });
    expect(counts).toEqual({ sent: 1, slo_failed: 1 });
    expect(scopes).toBe(3);
    const send = statements.find((s) => s.sql === SEND_ONCE_SQL);
    expect(JSON.parse(String(send?.values[3]))).toMatchObject({ sloWarnings: [], moreSloWarnings: 0, sloSkipped: 0, sloUnavailable: true });
    expect(d.logger.lines).toEqual([{ level: 'error', event: 'digest.slo_part_failed', fields: { orgId: ORG } }]);
  });

  it('another worker wrote it in between: counted as before', async () => {
    const { query } = db({ settings: settingsRow(), inserted: false });
    expect(await digestCompany(query, ORG, SLOT, deps())).toEqual({ before: 1 });
  });

  it('a row of an unexpected shape fails the company (never a guessed digest)', async () => {
    const { query } = fakeQuery(() => SLOT, (sql) => {
      if (sql.includes('FROM digest_settings')) return [settingsRow()];
      if (sql.includes('FROM environments')) return [{ id: 'not-an-id', name: 'x', n: 1 }];
      return undefined;
    });
    await expect(digestCompany(query, ORG, SLOT, deps())).rejects.toThrow('an id of an unexpected shape');
  });
});

describe('DigestJob', () => {
  it('refuses a policy without numbers', () => {
    const base = { system: { system: () => Promise.reject(new Error('x')) }, app: { tenant: () => Promise.reject(new Error('x')) }, logger: memoryLogger() };
    expect(() => new DigestJob({ ...base, policy: { ...INTERIM_DIGEST_POLICY, maxLateMs: Number.NaN }, burnPolicy: INTERIM_BURN_POLICY })).toThrow(RangeError);
    expect(() => new DigestJob({ ...base, policy: INTERIM_DIGEST_POLICY, burnPolicy: { ...INTERIM_BURN_POLICY, minEvents: 0 } })).toThrow(RangeError);
  });
});

describe('content pieces', () => {
  const tallies = [
    { env: ENV, type: 'http' as const, total: 4, down: 3, downNames: ['d', 'b', 'c'] },
    { env: ENV, type: 'cron' as const, total: 3, down: 3, downNames: ['a', 'e', 'f'] },
    { env: ENV2, type: 'http' as const, total: 1, down: 1, downNames: ['z'] },
  ];

  it('a section sums its types in one environment and lists at most five names, sorted', () => {
    expect(sectionTally(tallies, ENV, ['http', 'cron'])).toEqual({ total: 7, down: 6, downNames: ['a', 'b', 'c', 'd', 'e'] });
    expect(sectionTally(tallies, ENV, ['postgres'])).toEqual({ total: 0, down: 0, downNames: [] });
    expect(sectionTally(tallies, ENV2, ['http'])).toEqual({ total: 1, down: 1, downNames: ['z'] });
  });

  it('SSL attention: thresholds, other failures, no result', () => {
    expect(sslAttention('ok', 'ok')).toBeNull();
    expect(sslAttention('ok', 'warning')).toBe('warning');
    expect(sslAttention('fail', 'critical')).toBe('critical');
    expect(sslAttention('fail', 'ok')).toBe('failed');
    expect(sslAttention('fail', null)).toBe('failed');
    expect(sslAttention(null, null)).toBe('no_data');
    expect(daysLeftOf('9')).toBe(9);
    expect(daysLeftOf('-3')).toBe(-3);
    for (const bad of ['9.5', '', 'NaN', null, 9, '1e3', '12345678']) expect(daysLeftOf(bad)).toBeNull();
  });

  it('SSL order: soonest expiry first, unknown last, then the worse reason, then the host', () => {
    const list = [
      { host: 'b', daysLeft: null, level: 'no_data' as const },
      { host: 'a', daysLeft: 9, level: 'warning' as const },
      { host: 'c', daysLeft: -1, level: 'critical' as const },
      { host: 'd', daysLeft: null, level: 'failed' as const },
      { host: 'a', daysLeft: 9, level: 'failed' as const },
    ];
    expect(list.sort(compareSsl).map((e) => `${e.host}:${String(e.daysLeft)}:${e.level}`)).toEqual([
      'c:-1:critical',
      'a:9:warning',
      'a:9:failed',
      'd:null:failed',
      'b:null:no_data',
    ]);
  });
});
