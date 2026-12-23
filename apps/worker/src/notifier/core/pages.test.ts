// Who was paged (T-380): the people of a plan, the statements of the record, and the fan-out that writes it with its deliveries.
import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import type { NotifierPolicy } from './audience.ts';
import type { TakenRow } from './consumer.ts';
import { type Answer, fakeQuery, fakeSavepointTenant, memoryLogger } from './fakes.test-support.ts';
import { FanoutHandler } from './fanout.ts';
import { isOutboxId, isPage, PAGE_AUDIENCES, PageRecordError, plannedPages, recordPages } from './pages.ts';
import { AUDIENCES, type Audience, type Delivery, incidentNotifyPayload } from './payload.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const INCIDENT = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const CHANNEL = '0190a1b2-c3d4-7e5f-8a9b-000000000004';
const ANNA = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const BORIS = '0190a1b2-c3d4-7e5f-8a9b-0000000000a2';
const CONTACT_ANNA = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const CONTACT_ANNA_2 = '0190a1b2-c3d4-7e5f-8a9b-0000000000c3';
const CONTACT_BORIS = '0190a1b2-c3d4-7e5f-8a9b-0000000000c2';
const NOW = Date.UTC(2026, 0, 5, 12);
const MIN = 60_000;

const subject = { type: 'incident' as const, incidentId: INCIDENT, envId: ENV, severity: 'critical' as const, reason: 'opened', audience: 'step0' as const };
const toPerson = (userId: string, contactId: string, dueAtMs: number | null, key = `${userId}:${contactId}:${String(dueAtMs)}`) => {
  const payload: Delivery = {
    v: 1,
    source: 'delivery',
    parent: '10',
    key,
    channel: 'email',
    event: 'critical',
    subject,
    target: { type: 'contact', userId, contactId },
    cancelOnAck: dueAtMs !== null,
  };
  return { payload, dueAtMs };
};
const toChannel = () => {
  const payload: Delivery = {
    v: 1,
    source: 'delivery',
    parent: '10',
    key: 'channel',
    channel: 'webhook',
    event: 'critical',
    subject,
    target: { type: 'channel', channelId: CHANNEL },
    cancelOnAck: false,
  };
  return { payload, dueAtMs: null };
};

describe('the audiences that page', () => {
  it('every audience but the recovery', () => {
    expect([...PAGE_AUDIENCES].sort()).toEqual(['admins', 'escalation', 'incident', 'repeat', 'step0']);
    expect(AUDIENCES.filter((a) => !isPage(a))).toEqual(['recovery']);
  });
});

describe('plannedPages', () => {
  it('one page per person with a personal delivery, at the earliest due time; company channels name nobody', () => {
    const pages = plannedPages(
      [
        toChannel(),
        toPerson(BORIS, CONTACT_BORIS, NOW + 30 * MIN),
        toPerson(ANNA, CONTACT_ANNA, NOW + 5 * MIN),
        toPerson(ANNA, CONTACT_ANNA_2, null),
        toPerson(BORIS, CONTACT_BORIS, NOW + 10 * MIN, 'second step'),
      ],
      NOW,
    );
    expect(pages).toEqual([
      { userId: ANNA, atMs: NOW },
      { userId: BORIS, atMs: NOW + 10 * MIN },
    ]);
  });

  it('a person whose every delivery waits for the end of quiet hours is paged when the first is due', () => {
    expect(plannedPages([toPerson(ANNA, CONTACT_ANNA, NOW + 45 * MIN)], NOW)).toEqual([{ userId: ANNA, atMs: NOW + 45 * MIN }]);
  });

  it('a due time before the decision, or not a number, is the decision instant', () => {
    expect(plannedPages([toPerson(ANNA, CONTACT_ANNA, NOW - MIN)], NOW)).toEqual([{ userId: ANNA, atMs: NOW }]);
    expect(plannedPages([toPerson(ANNA, CONTACT_ANNA, Number.NaN)], NOW)).toEqual([{ userId: ANNA, atMs: NOW }]);
  });

  it('no deliveries, only channels, or an unreadable decision instant: nobody', () => {
    expect(plannedPages([], NOW)).toEqual([]);
    expect(plannedPages([toChannel()], NOW)).toEqual([]);
    expect(plannedPages([toPerson(ANNA, CONTACT_ANNA, null)], Number.NaN)).toEqual([]);
    expect(plannedPages([toPerson(ANNA, CONTACT_ANNA, null)], Number.POSITIVE_INFINITY)).toEqual([]);
  });
});

/** A database with the incident, the members given, and an INSERT that keeps the keys it has seen (ON CONFLICT DO NOTHING). */
function database(options: { incident?: boolean; members?: readonly string[] } = {}) {
  const stored = new Set<string>();
  const answer: Answer = (sql, values) => {
    if (sql.startsWith('SELECT id FROM incidents')) return options.incident === false ? [] : [{ id: INCIDENT }];
    if (sql.startsWith('SELECT user_id FROM memberships')) {
      const asked = Array.isArray(values[1]) ? values[1] : [];
      return asked.filter((id) => (options.members ?? [ANNA, BORIS]).includes(String(id))).map((id): Row => ({ user_id: id }));
    }
    if (sql.startsWith('INSERT INTO incident_pages')) {
      const users = Array.isArray(values[3]) ? values[3] : [];
      const out: Row[] = [];
      for (const user of users) {
        const key = `${String(values[0])}:${String(values[1])}:${String(user)}`;
        if (stored.has(key)) continue;
        stored.add(key);
        out.push({ user_id: user });
      }
      return out;
    }
    return undefined;
  };
  return { ...fakeQuery(() => NOW, answer), stored, answer };
}

describe('recordPages', () => {
  const write = { orgId: ORG, messageId: '10', incidentId: INCIDENT, pages: [{ userId: ANNA, atMs: NOW }, { userId: BORIS, atMs: NOW + MIN }] };

  it('locks the company, the incident and the members (in this order), then inserts ids and times only', async () => {
    const db = database();
    expect(await recordPages(db.query, write)).toBe(2);
    expect(db.statements.map((s) => s.sql.split(/\s+/).slice(0, 4).join(' '))).toEqual([
      'SELECT id FROM orgs',
      'SELECT id FROM incidents',
      'SELECT user_id FROM memberships',
      'INSERT INTO incident_pages (org_id,',
    ]);
    expect(db.statements[0]?.sql).toContain('FOR KEY SHARE');
    expect(db.statements[1]?.sql).toContain('FOR KEY SHARE');
    expect(db.statements[2]?.sql).toContain('ORDER BY user_id FOR KEY SHARE');
    const insert = db.statements[3];
    expect(insert?.sql).toContain('ON CONFLICT (org_id, message_id, user_id) DO NOTHING');
    expect(insert?.values).toEqual([ORG, '10', INCIDENT, [ANNA, BORIS], [new Date(NOW).toISOString(), new Date(NOW + MIN).toISOString()]]);
  });

  it('a second run of the same message writes nothing new', async () => {
    const db = database();
    expect(await recordPages(db.query, write)).toBe(2);
    expect(await recordPages(db.query, write)).toBe(0);
    expect(db.stored.size).toBe(2);
  });

  it('a member who left meanwhile is not recorded; the others are', async () => {
    const db = database({ members: [BORIS] });
    expect(await recordPages(db.query, write)).toBe(1);
    expect(db.statements.at(-1)?.values[3]).toEqual([BORIS]);
  });

  it('nobody left a member, or the incident gone: no insert at all', async () => {
    const left = database({ members: [] });
    expect(await recordPages(left.query, write)).toBe(0);
    expect(left.statements.some((s) => s.sql.startsWith('INSERT'))).toBe(false);
    const gone = database({ incident: false });
    expect(await recordPages(gone.query, write)).toBe(0);
    expect(gone.statements.some((s) => s.sql.includes('memberships') || s.sql.startsWith('INSERT'))).toBe(false);
  });

  it('no pages: no statement', async () => {
    const db = database();
    expect(await recordPages(db.query, { ...write, pages: [] })).toBe(0);
    expect(db.statements).toEqual([]);
  });

  it('refuses a message id that is not an outbox id', async () => {
    for (const messageId of ['', '0', '-1', '1.5', 'x', '01', ' 1', '1'.repeat(20), '9223372036854775808', '9999999999999999999']) {
      expect(isOutboxId(messageId), messageId).toBe(false);
      await expect(recordPages(database().query, { ...write, messageId })).rejects.toThrow(RangeError);
    }
  });

  it('takes every outbox id of the bigint range', () => {
    for (const messageId of ['1', '10', '9223372036854775807', '1000000000000000000']) expect(isOutboxId(messageId), messageId).toBe(true);
  });
});

// ---- the fan-out writes the record with the deliveries ----

const policy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
  recoveryWithoutChoice: 'deliver',
};
const snapshot = { policyId: 'p-1', version: 1, repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 0, targets: [{ type: 'user', userId: ANNA }] }] };

/** `fail`: the error a statement fails with (undefined: it runs). */
function fanoutDatabase(contacts: readonly Row[], fail: (sql: string) => Error | undefined = () => undefined) {
  // the statements of the record go to the database of the pages (it keeps the keys), everything else is the incident of the step
  const pages = database({ members: [ANNA] });
  const answer: Answer = (sql, values) => {
    const failure = fail(sql);
    if (failure !== undefined) throw failure;
    if (sql.startsWith('SELECT id FROM incidents') || sql.startsWith('SELECT user_id FROM memberships') || sql.startsWith('INSERT INTO incident_pages')) {
      return pages.answer(sql, values);
    }
    if (sql.includes('FROM incidents i')) {
      return [
        {
          id: INCIDENT,
          number: 7,
          title: 'gateway',
          status: 'triggered',
          severity: 'critical',
          env_id: ENV,
          env_name: 'prod',
          service_name: 'api',
          started_at: new Date(NOW - MIN),
          escalation_policy_snapshot: snapshot,
          escalation_plan_base: 0,
          escalation_level: 0,
        },
      ];
    }
    const asked = (list: unknown): readonly unknown[] => (Array.isArray(list) ? list : []);
    if (sql.includes('FROM memberships') && sql.includes('user_id = ANY')) return asked(values[1]).filter((id) => id === ANNA).map((id): Row => ({ user_id: id }));
    if (sql.includes('FROM memberships')) return [{ user_id: ANNA }];
    if (sql.includes('FROM users u')) return asked(values[1]).includes(ANNA) ? [{ id: ANNA, timezone: 'UTC' }] : [];
    if (sql.includes('FROM user_contacts')) return contacts.filter((c) => asked(values[0]).includes(c['user_id']));
    return undefined;
  };
  return { ...fakeQuery(() => NOW, answer), stored: pages.stored };
}

function taken(audience: Audience, id = '10'): TakenRow {
  return {
    orgId: ORG,
    id,
    kind: 'notify',
    message: { kind: 'incident', payload: incidentNotifyPayload({ incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'opened', audience }) },
    attempts: 0,
    maxAttempts: 5,
    createdAtMs: NOW,
    dueAtMs: null,
    nowMs: NOW,
  };
}

const VERIFIED: Row = { user_id: ANNA, id: CONTACT_ANNA, type: 'email', value: 'a@example.test', verified_at: new Date(NOW - 1000) };

async function fan(audience: Audience, contacts: readonly Row[] = [VERIFIED]) {
  const db = fanoutDatabase(contacts);
  const logger = memoryLogger();
  const handler = new FanoutHandler({ app: fakeSavepointTenant(db.query), logger, policy, senders: new Set(['email']), statusAuto: null });
  const outcome = await handler.handle(taken(audience));
  const inserts = db.statements.filter((s) => s.sql.startsWith('INSERT INTO incident_pages'));
  const fanned = logger.lines.find((line) => line.event === 'notifier.fanout')?.fields;
  return { outcome, inserts, fanned, db };
}

describe('the fan-out records who was paged', () => {
  it('a first notice: the person of the step, at the decision instant, after the deliveries, in the same scope', async () => {
    const { outcome, inserts, fanned, db } = await fan('step0');
    expect(outcome).toEqual({ kind: 'sent' });
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.values).toEqual([ORG, '10', INCIDENT, [ANNA], [new Date(NOW).toISOString()]]);
    const order = db.statements.map((s) => s.sql);
    expect(order.findIndex((sql) => sql.startsWith('INSERT INTO outbox'))).toBeLessThan(order.findIndex((sql) => sql.startsWith('INSERT INTO incident_pages')));
    expect(fanned).toEqual(expect.objectContaining({ paged: 1 }));
    // ids and times only in the log line as well
    expect(JSON.stringify(fanned)).not.toContain('example.test');
  });

  it('the same message fanned out again (a lost result): one page, no second row', async () => {
    const db = fanoutDatabase([VERIFIED]);
    const handler = new FanoutHandler({ app: fakeSavepointTenant(db.query), logger: memoryLogger(), policy, senders: new Set(['email']), statusAuto: null });
    await handler.handle(taken('step0'));
    await handler.handle(taken('step0'));
    expect(db.stored).toEqual(new Set([`${ORG}:10:${ANNA}`]));
    // another message of the same incident is another page
    await handler.handle(taken('repeat', '11'));
    expect(db.stored.size).toBe(2);
  });

  it.each(['repeat', 'escalation', 'incident'] as const)('%s is a page too', async (audience) => {
    expect((await fan(audience)).inserts).toHaveLength(1);
  });

  it('a recovery is not a page: nothing recorded, the deliveries are written as before', async () => {
    const { inserts, db, fanned } = await fan('recovery');
    expect(inserts).toEqual([]);
    expect(db.statements.some((s) => s.sql.startsWith('INSERT INTO outbox'))).toBe(true);
    expect(fanned).toEqual(expect.objectContaining({ paged: 0 }));
  });

  it('a person without a verified contact gets no delivery and is not recorded', async () => {
    const { inserts } = await fan('step0', [{ ...VERIFIED, verified_at: null }]);
    expect(inserts).toEqual([]);
  });
});

describe('a failed record never stops a page (T-380 review)', () => {
  /** A database error as @dozor/database throws it: a code, and a message that must never reach the log. */
  const dbError = (code: string): Error => Object.assign(new Error('relation incident_pages of p-secret@example.test does not exist'), { name: 'DbError', code });

  async function failing(fail: (sql: string) => Error | undefined) {
    const db = fanoutDatabase([VERIFIED], fail);
    const tenant = fakeSavepointTenant(db.query, db.statements);
    const logger = memoryLogger();
    const handler = new FanoutHandler({ app: tenant, logger, policy, senders: new Set(['email']), statusAuto: null });
    const outcome = await handler.handle(taken('step0'));
    return { outcome, db, tenant, logger };
  }

  it.each([
    ['the insert (a worker before migration 0004-16)', 'INSERT INTO incident_pages', 'undefined_table'],
    ['the lock of the incident', 'SELECT id FROM incidents', 'lock_timeout'],
    // only the share locks of the record (the fan-out reads the memberships before, unlocked)
    ['the lock of the members', 'SELECT user_id FROM memberships', 'permission_denied'],
  ])('%s fails: rolled back to the savepoint, logged with its code only, the deliveries are written and the page is sent', async (_name, failingSql, code) => {
    const { outcome, db, tenant, logger } = await failing((sql) => (sql.startsWith(failingSql) && (sql.startsWith('INSERT') || sql.includes('FOR KEY SHARE')) ? dbError(code) : undefined));
    expect(outcome).toEqual({ kind: 'sent' });
    // the deliveries of the message are written, before the savepoint
    expect(db.statements.filter((s) => s.sql.startsWith('INSERT INTO outbox')).map((s) => JSON.parse(String(s.values[2])) as Record<string, unknown>)).toEqual([
      expect.objectContaining({ target: { type: 'contact', userId: ANNA, contactId: CONTACT_ANNA } }),
    ]);
    // the statements of the record are gone with the savepoint, and none of them is left
    expect(tenant.rolledBack).toHaveLength(1);
    expect(tenant.rolledBack[0]?.[0]?.sql.startsWith('SELECT id FROM orgs')).toBe(true);
    expect(db.statements.some((s) => s.sql.startsWith('INSERT INTO incident_pages') || s.sql.startsWith('SELECT id FROM incidents WHERE'))).toBe(false);
    expect(db.stored.size).toBe(0);
    const line = logger.lines.find((l) => l.event === 'notifier.page_record_failed');
    expect(line).toEqual({ level: 'error', event: 'notifier.page_record_failed', fields: { orgId: ORG, outboxId: '10', code, sqlState: null } });
    expect(JSON.stringify(logger.lines)).not.toContain('example.test');
    expect(logger.lines.find((l) => l.event === 'notifier.fanout')?.fields).toEqual(expect.objectContaining({ paged: 0, written: 1 }));
  });

  it('control: without a failure the record is written in the same scope and nothing is rolled back', async () => {
    const { outcome, db, tenant, logger } = await failing(() => undefined);
    expect(outcome).toEqual({ kind: 'sent' });
    expect(tenant.rolledBack).toEqual([]);
    expect(db.stored).toEqual(new Set([`${ORG}:10:${ANNA}`]));
    expect(logger.events()).not.toContain('notifier.page_record_failed');
  });

  it('a failure of the deliveries themselves is not swallowed: the message is retried as before', async () => {
    await expect(failing((sql) => (sql.startsWith('INSERT INTO outbox') ? dbError('connection_lost') : undefined))).rejects.toThrow('relation');
  });

  it('the logged error carries a code and never the message of its cause', () => {
    const fromDb = PageRecordError.of(dbError('undefined_table'));
    expect([fromDb.name, fromDb.code, fromDb.message]).toEqual(['PageRecordError', 'undefined_table', 'the record of who was paged failed']);
    expect(PageRecordError.of(new RangeError('recordPages: not an outbox id')).code).toBe('RangeError');
    expect(PageRecordError.of(Object.assign(new Error('x'), { code: 'not a code; DROP' })).code).toBe('Error');
    expect(PageRecordError.of('a string').code).toBe('unknown');
    // a DbError of a state it has no name for: its SQLSTATE goes along; a malformed one does not
    const unnamed = PageRecordError.of(Object.assign(new Error('x'), { name: 'DbError', code: 'unknown', sqlState: '42P01' }));
    expect([unnamed.code, unnamed.sqlState]).toEqual(['unknown', '42P01']);
    expect(PageRecordError.of(Object.assign(new Error('x'), { code: 'unknown', sqlState: 'p-secret@example.test' })).sqlState).toBeNull();
    expect(PageRecordError.of(Object.assign(new Error('x'), { name: 'weird name!' })).code).toBe('unknown');
  });
});
