// The scheduled sends (T-328) against the database of the slot (DOZOR_IT_SLOT): the digest, the shift reminder and the SLO burn alert are
// written once although two workers run the same company at the same moment; the once-only row and its outbox row go together; switched
// off and malformed settings write nothing; the rows are readable by the delivery (readScheduledMessage). Real tables, grants and RLS
// (dozor_app in the scope of the company, dozor_system for the list of companies).
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany, type System, systemDatabase } from '../../integration/support.ts';
import { memoryLogger } from '../../notifier/core/fakes.test-support.ts';
import type { Query } from '../../notifier/core/rows.ts';
import { OnceLog } from '../../notifier/digest/once-log.ts';
import { INTERIM_BURN_POLICY, INTERIM_DIGEST_POLICY } from '../../notifier/digest/params.ts';
import { readScheduledMessage, type ScheduledMessage } from '../../notifier/digest/payload.ts';
import { remindCompany } from '../reminders/reminders.ts';
import { burnCompany, countedUntil } from '../slo-burn/burn.ts';
import { readSlos, sliCounts } from '../slo-burn/store.ts';
import { DigestJob, digestCompany } from './digest.ts';

let app: App;
let system: System;
const MIN = 60_000;
const HOUR = 60 * MIN;
// 09:00 in Moscow
const SLOT = Date.parse('2026-12-09T06:00:00Z');

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});

afterAll(async () => {
  await app.close();
  await system.close();
});

const deps = (logger = memoryLogger()) => ({ policy: INTERIM_DIGEST_POLICY, minEvents: INTERIM_BURN_POLICY.minEvents, logger, once: new OnceLog(logger) });

/** The digest of one company at `nowMs`, every scope of it a transaction of its own as dozor_app. */
const digestAt = (orgId: string, nowMs: number, d: ReturnType<typeof deps>) =>
  digestCompany(orgId, (fn) => app.tenant(orgId, ({ query }) => fn(query)), { ...d, clock: () => Promise.resolve(nowMs) });

/** The id just before `id` (a walk that starts after it reaches this company first, whatever other tests create meanwhile). */
function justBefore(id: string): string {
  const hex = (BigInt(`0x${id.replaceAll('-', '')}`) - 1n).toString(16).padStart(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface Sent {
  readonly kind: string;
  readonly key: string;
  readonly message: ScheduledMessage | null;
}

/** The once-only rows of the company and the outbox rows written with them (by their source). */
async function sends(orgId: string): Promise<{ keys: string[]; outbox: Sent[] }> {
  return app.tenant(orgId, async ({ query }) => {
    const keys = (await query('SELECT kind, key FROM scheduled_sends WHERE org_id = $1 ORDER BY kind, key', [orgId])).map((r) => `${String(r['kind'])}|${String(r['key'])}`);
    const rows = await query(
      `SELECT kind, payload FROM outbox WHERE org_id = $1 AND payload->>'source' IN ('digest', 'shift_reminder', 'slo_burn') ORDER BY id`,
      [orgId],
    );
    return {
      keys,
      outbox: rows.map((r) => {
        const message = readScheduledMessage(String(r['kind']), r['payload']);
        return { kind: String(r['kind']), key: message?.kind ?? 'unreadable', message };
      }),
    };
  });
}

async function member(c: Company, role: string): Promise<string> {
  const userId = uuidv7();
  await app.tenant(c.orgId, { userId }, async ({ query }) => {
    await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'Europe/Moscow')", [userId, `${userId}@example.invalid`]);
    await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, $3, 'all', '{}')", [c.orgId, userId, role]);
  });
  return userId;
}

async function digestSettings(c: Company, over: { enabled?: boolean; time?: string; timezone?: string; sections?: string[]; enabledAt?: Date | null } = {}): Promise<void> {
  const enabled = over.enabled ?? true;
  await app.tenant(c.orgId, async ({ query }) => {
    await query('INSERT INTO digest_settings (org_id, enabled, send_time, timezone, sections, enabled_at) VALUES ($1, $2, $3, $4, $5::text[], $6)', [
      c.orgId,
      enabled,
      over.time ?? '09:00',
      over.timezone ?? 'Europe/Moscow',
      over.sections ?? ['services', 'infrastructure', 'resources', 'ssl', 'alerts'],
      over.enabledAt === undefined ? (enabled ? new Date(SLOT - 10 * 24 * HOUR) : null) : over.enabledAt,
    ]);
  });
}

/** Two workers on the same company at the same moment: two transactions of their own. */
const twice = <T>(orgId: string, fn: (query: Query) => Promise<T>): Promise<T[]> =>
  Promise.all([app.tenant(orgId, ({ query }) => fn(query)), app.tenant(orgId, ({ query }) => fn(query))]);

describe('digest', () => {
  it('two workers at the slot write one digest with its content; a later pass writes nothing more', async () => {
    const c = await createCompany(app, 0);
    await digestSettings(c);
    const sslCheck = uuidv7();
    await app.tenant(c.orgId, async ({ query }) => {
      await query(
        `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
           escalation_policy_snapshot, resolved_at)
         VALUES ($1, $2, 1, 'check', $3, $4, $5, 'critical', 'triggered', 'gateway down', $6, '{}'::jsonb, NULL),
                ($1, $7, 2, 'check', $3, $4, $5, 'warning', 'resolved', 'gateway slow', $8, '{}'::jsonb, $9)`,
        [c.orgId, uuidv7(), c.envId, uuidv7(), c.serviceId, new Date(SLOT - 2 * HOUR), uuidv7(), new Date(SLOT - 30 * HOUR), new Date(SLOT - 29 * HOUR)],
      );
      await query(
        "INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, timeout_ms, run_from) VALUES ($1, $2, $3, 'ssl', $4, 3600, 5000, '{fra,hel}')",
        [c.orgId, sslCheck, c.serviceId, JSON.stringify({ host: 'auth.example.test', port: 443, warn_days: 14, crit_days: 3 })],
      );
      await query(
        `INSERT INTO check_results_of_org (time, org_id, check_id, env_id, location, outcome, latency_ms, payload)
         VALUES ($1, $2, $3, $4, 'fra', 'ok', 40, $5::jsonb), ($6, $2, $3, $4, 'hel', 'ok', 40, $7::jsonb)`,
        [
          new Date(SLOT - 3 * HOUR),
          c.orgId,
          sslCheck,
          c.envId,
          JSON.stringify({ v: 1, kind: 'ssl', level: 'ok', details: { days_left: 30 } }),
          new Date(SLOT - HOUR),
          JSON.stringify({ v: 1, kind: 'ssl', level: 'warning', details: { days_left: 9 } }),
        ],
      );
    });
    const done = await Promise.all([digestAt(c.orgId, SLOT, deps()), digestAt(c.orgId, SLOT, deps())]);
    expect(done.map((d) => Object.keys(d)[0]).sort()).toEqual(['before', 'sent']);
    const { keys, outbox } = await sends(c.orgId);
    expect(keys).toEqual(['digest|2026-12-09']);
    expect(outbox).toHaveLength(1);
    const message = outbox[0]?.message;
    if (message?.kind !== 'digest') throw new Error('the digest row cannot be read');
    expect(outbox[0]?.kind).toBe('notify');
    expect(message.payload).toMatchObject({ audience: 'digest_route', date: '2026-12-09', slotAt: SLOT, timezone: 'Europe/Moscow', moreEnvs: 0, sloWarnings: [], sloSkipped: 0, sloUnavailable: false });
    // Both environments were made by one statement (same created_at): the order between them is by id, so the test sorts by name.
    expect([...message.payload.envs].sort((x, y) => (x.name < y.name ? -1 : 1))).toEqual([
      {
        envId: c.envId,
        name: 'Production',
        services: { total: 1, down: 1, downNames: ['gateway'] },
        infrastructure: { total: 0, down: 0, downNames: [] },
        resources: { total: 0, down: 0, downNames: [] },
        ssl: { total: 1, attention: 1, entries: [{ host: 'auth.example.test', daysLeft: 9, level: 'warning' }] },
        alerts: { total: 1, critical: 1, open: 1 },
      },
      {
        // the service is switched off in Staging: nothing counted there
        envId: c.disabledEnvId,
        name: 'Staging',
        services: { total: 0, down: 0, downNames: [] },
        infrastructure: { total: 0, down: 0, downNames: [] },
        resources: { total: 0, down: 0, downNames: [] },
        ssl: { total: 0, attention: 0, entries: [] },
        alerts: { total: 0, critical: 0, open: 0 },
      },
    ]);
    // the next pass of the day, and a time change to later the same day: the same local date, nothing more
    expect(await digestAt(c.orgId, SLOT + 10 * MIN, deps())).toEqual({ before: 1 });
    await app.tenant(c.orgId, ({ query }) => query("UPDATE digest_settings SET send_time = '18:00' WHERE org_id = $1", [c.orgId]));
    expect(await digestAt(c.orgId, SLOT + 9 * HOUR, deps())).toEqual({ before: 1 });
    expect((await sends(c.orgId)).outbox).toHaveLength(1);
    // the next day is a new digest
    expect(await digestAt(c.orgId, SLOT + 33 * HOUR, deps())).toEqual({ sent: 1 });
    expect((await sends(c.orgId)).keys).toEqual(['digest|2026-12-09', 'digest|2026-12-10']);
  });

  it('a minute before the slot, switched off, never saved or malformed: nothing is written', async () => {
    const early = await createCompany(app, 0);
    await digestSettings(early);
    expect(await digestAt(early.orgId, SLOT - MIN, deps())).toEqual({ late: 1 });
    const off = await createCompany(app, 0);
    await digestSettings(off, { enabled: false });
    const never = await createCompany(app, 0);
    const broken = await createCompany(app, 0);
    await digestSettings(broken, { timezone: 'Mars/Olympus' });
    const d = deps();
    expect(await digestAt(off.orgId, SLOT, d)).toEqual({ off: 1 });
    expect(await digestAt(never.orgId, SLOT, d)).toEqual({ off: 1 });
    expect(await digestAt(broken.orgId, SLOT, d)).toEqual({ invalid: 1 });
    // the next pass: still nothing, and not logged again (the same version of the settings)
    expect(await digestAt(broken.orgId, SLOT + MIN, d)).toEqual({ invalid: 1 });
    expect(d.logger.lines).toEqual([{ level: 'warn', event: 'digest.settings_invalid', fields: { orgId: broken.orgId, field: 'timezone' } }]);
    for (const c of [early, off, never, broken]) expect(await sends(c.orgId)).toEqual({ keys: [], outbox: [] });
  });

  it('the job walks the companies as dozor_system and writes in their scope, once across two jobs', async () => {
    const c = await createCompany(app, 0);
    await digestSettings(c, { sections: ['alerts'] });
    // scoped to this company: the walk starts just before it and visits one company per tick
    const options = {
      system,
      app,
      logger: memoryLogger(),
      policy: INTERIM_DIGEST_POLICY,
      burnPolicy: INTERIM_BURN_POLICY,
      orgsPerTick: 1,
      startAfter: justBefore(c.orgId),
      clock: () => Promise.resolve(SLOT),
    };
    const reports = await Promise.all([new DigestJob(options).tick(), new DigestJob(options).tick()]);
    expect(reports.map((r) => [r.orgs, r.failed, r.complete, r.more])).toEqual([
      [1, 0, true, true],
      [1, 0, true, true],
    ]);
    // one job wrote it, the other found it written (before its decision or at its insert)
    expect(reports.map((r) => r.counts).sort((x, y) => Object.keys(x).join().localeCompare(Object.keys(y).join()))).toEqual([{ before: 1 }, { sent: 1 }]);
    const { keys, outbox } = await sends(c.orgId);
    expect(keys).toEqual(['digest|2026-12-09']);
    expect(outbox.map((o) => o.key)).toEqual(['digest']);
  });
});

describe('shift reminder', () => {
  it('two workers 23 h before a shift write one reminder for the person; a later pass writes nothing more', async () => {
    const c = await createCompany(app, 0);
    const a = await member(c, 'engineer');
    const b = await member(c, 'engineer');
    const scheduleId = uuidv7();
    await app.tenant(c.orgId, async ({ query }) => {
      await query(
        `INSERT INTO schedules (org_id, id, name, timezone, handoff_dow, handoff_time, anchor_date, same_person_both_layers)
         VALUES ($1, $2, 'Backend', 'Europe/Moscow', 3, '09:00', '2026-12-02', false)`,
        [c.orgId, scheduleId],
      );
      await query(
        `INSERT INTO schedule_layers (org_id, id, schedule_id, kind, rotation_days, members, offset_days, restrictions)
         VALUES ($1, $2, $3, 'primary', 7, $4, 0, NULL)`,
        [c.orgId, uuidv7(), scheduleId, [a, b]],
      );
    });
    // b's week starts 2026-12-09 09:00 Moscow
    const start = SLOT;
    const once = new OnceLog(memoryLogger());
    const done = await twice(c.orgId, (query) => remindCompany(query, c.orgId, start - 23 * HOUR, once));
    expect(done.map((d) => d.counts['sent']).sort()).toEqual([0, 1]);
    expect((await app.tenant(c.orgId, ({ query }) => remindCompany(query, c.orgId, start - 2 * HOUR, once))).counts).toMatchObject({ due: 1, before: 1, sent: 0 });
    const { keys, outbox } = await sends(c.orgId);
    expect(keys).toEqual([`shift_reminder|${scheduleId}:primary:${b}:${String(start)}`]);
    expect(outbox.map((o) => o.message)).toEqual([
      { kind: 'shift_reminder', payload: { v: 1, source: 'shift_reminder', userId: b, scheduleId, layer: 'primary', shiftStart: start, remindAt: start - 24 * HOUR } },
    ]);
  });
});

describe('SLO burn', () => {
  it('a fast burn writes one critical alert per rule and bucket, although two workers evaluate it', async () => {
    const c = await createCompany(app, 1);
    const check = c.checkIds[0];
    if (check === undefined) throw new Error('fixture');
    const sloId = uuidv7();
    const now = await app.tenant(c.orgId, async ({ query }) => {
      await query("INSERT INTO slos (org_id, id, name, service_ids, sli, target, window_days) VALUES ($1, $2, 'API', $3::uuid[], $4::jsonb, 99.5, 30)", [
        c.orgId,
        sloId,
        [c.serviceId],
        JSON.stringify({ kind: 'availability', check_ids: [check] }),
      ]);
      const at = (await query('SELECT now() AS now'))[0]?.['now'];
      if (!(at instanceof Date)) throw new Error('no time');
      // 40 results over the 20 minutes before the last whole minute (the counted windows end there), half of them failed: x100 over 1 h
      // and 6 h
      const minute = Math.floor(at.getTime() / MIN) * MIN;
      const times = Array.from({ length: 40 }, (_, i) => new Date(minute - 20 * MIN + i * 30_000));
      const outcomes = times.map((_, i) => (i % 2 === 0 ? 'fail' : 'ok'));
      await query(
        `INSERT INTO check_results_of_org (time, org_id, check_id, env_id, location, outcome, latency_ms)
         SELECT r.t, $1, $2, $3, 'fra', r.o, 50 FROM (SELECT unnest($4::timestamptz[]) AS t, unnest($5::text[]) AS o) AS r`,
        [c.orgId, check, c.envId, times, outcomes],
      );
      return at.getTime();
    });
    const burnDeps = { policy: INTERIM_BURN_POLICY, once: new OnceLog(memoryLogger()) };
    const done = await twice(c.orgId, (query) => burnCompany(query, c.orgId, now, burnDeps));
    expect(done.map((d) => d.counts['firing'])).toEqual([2, 2]);
    expect(done.map((d) => d.counts['sent']).sort()).toEqual([0, 2]);
    const { keys, outbox } = await sends(c.orgId);
    expect(keys).toHaveLength(2);
    const messages = outbox.map((o) => o.message);
    expect(messages.map((m) => (m?.kind === 'slo_burn' ? [m.payload.ruleId, m.payload.audience, m.payload.total] : null))).toEqual([
      ['x14-1h', 'critical_route', 40],
      ['x6-6h', 'critical_route', 40],
    ]);
    // x1 over 3 days fires too, but only the two critical rules are sent; the warning is read by the digest
    expect(keys.every((k) => k.startsWith(`slo_burn|${sloId}:x14-1h:`) || k.startsWith(`slo_burn|${sloId}:x6-6h:`))).toBe(true);
    await app.tenant(c.orgId, ({ query }) =>
      query("INSERT INTO digest_settings (org_id, enabled, send_time, timezone, sections, enabled_at) VALUES ($1, true, '00:00', 'UTC', '{}', $2)", [
        c.orgId,
        new Date(now - 2 * 24 * HOUR),
      ]),
    );
    const digest = await digestAt(c.orgId, now, { ...deps(), policy: { ...INTERIM_DIGEST_POLICY, maxLateMs: 24 * HOUR } });
    expect(digest).toEqual({ sent: 1 });
    const written = (await sends(c.orgId)).outbox.find((o) => o.message?.kind === 'digest')?.message;
    if (written?.kind !== 'digest') throw new Error('no digest');
    expect(written.payload.sloWarnings).toEqual([{ sloId, name: 'API', ruleId: 'x1-3d', windowMs: 72 * HOUR, factor: 1, rate: 100 }]);
    expect(written.payload).toMatchObject({ sloSkipped: 0, sloUnavailable: false });
  });

  it('the counts of the statements: latency per SLO threshold from the raw results, availability from the minute aggregate', async () => {
    const c = await createCompany(app, 1);
    const check = c.checkIds[0];
    if (check === undefined) throw new Error('fixture');
    const counts = await app.tenant(c.orgId, async ({ query }) => {
      const insertSlo = (name: string, sli: object) =>
        query("INSERT INTO slos (org_id, id, name, service_ids, sli, target, window_days) VALUES ($1, $2, $3, $4::uuid[], $5::jsonb, 99.5, 30)", [
          c.orgId,
          uuidv7(),
          name,
          [c.serviceId],
          JSON.stringify(sli),
        ]);
      // three SLOs on the same check, made in this order (ids by time): latency < 100 ms, latency < 300 ms, availability
      await insertSlo('fast', { kind: 'latency', check_ids: [check], threshold_ms: 100 });
      await insertSlo('usable', { kind: 'latency', check_ids: [check], threshold_ms: 300 });
      await insertSlo('up', { kind: 'availability', check_ids: [check] });
      const at = (await query('SELECT now() AS now'))[0]?.['now'];
      if (!(at instanceof Date)) throw new Error('no time');
      const to = countedUntil(at.getTime());
      // [ms before the end of the windows, outcome, latency]
      const seeded: [number, string, number | null][] = [
        // in the last hour: 50, 150, 300 (exactly the threshold: not fast), 350, and a failure without a latency
        [10 * MIN, 'ok', 50],
        [10 * MIN, 'ok', 150],
        [9 * MIN, 'ok', 300],
        [9 * MIN, 'ok', 350],
        [8 * MIN, 'fail', null],
        // in the 6 h only
        [3 * HOUR, 'ok', 80],
        [3 * HOUR, 'fail', 400],
        // outside: before the 6 h, and in the current minute (after the end of the windows)
        [7 * HOUR, 'ok', 10],
        [-10_000, 'fail', 10],
      ];
      await query(
        `INSERT INTO check_results_of_org (time, org_id, check_id, env_id, location, outcome, latency_ms)
         SELECT r.t, $1, $2, $3, 'fra', r.o, r.l FROM (SELECT unnest($4::timestamptz[]) AS t, unnest($5::text[]) AS o, unnest($6::integer[]) AS l) AS r`,
        [c.orgId, check, c.envId, seeded.map(([ago]) => new Date(to - ago)), seeded.map(([, o]) => o), seeded.map(([, , l]) => l)],
      );
      const page = await readSlos(query, c.orgId, 10);
      const slos = page.reads.flatMap((r) => (r.ok ? [r.slo] : []));
      expect(slos.map((s) => s.name)).toEqual(['fast', 'usable', 'up']);
      return sliCounts(query, slos, to, [HOUR, 6 * HOUR]);
    });
    expect(counts).toEqual([
      // < 100 ms: 1 h fast 50 of 4 measured; 6 h fast 50, 80 of 6 measured
      [
        { windowMs: HOUR, bad: 3, total: 4 },
        { windowMs: 6 * HOUR, bad: 4, total: 6 },
      ],
      // < 300 ms: 1 h fast 50, 150 of 4; 6 h fast 50, 150, 80 of 6
      [
        { windowMs: HOUR, bad: 2, total: 4 },
        { windowMs: 6 * HOUR, bad: 3, total: 6 },
      ],
      // availability: 1 h 1 failed of 5; 6 h 2 failed of 7
      [
        { windowMs: HOUR, bad: 1, total: 5 },
        { windowMs: 6 * HOUR, bad: 2, total: 7 },
      ],
    ]);
  });
});
