// Who was paged (T-380) on the dev stand (slot DOZOR_IT_SLOT): the real fan-out under dozor_app writes one incident_pages row per person
// and message in the transaction of its deliveries; a second run, a recovery, another company and a member who left.
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany } from '../../integration/support.ts';
import type { NotifierPolicy } from './audience.ts';
import type { Logger } from '../../logger.ts';
import { memoryLogger } from './fakes.test-support.ts';
import { FanoutHandler } from './fanout.ts';
import { recordPages } from './pages.ts';
import type { Audience } from './payload.ts';
import type { SavepointTenantRunner } from './rows.ts';

let app: App;

beforeAll(() => {
  app = appDatabase();
});

afterAll(async () => {
  await app.close();
});

const policy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
};

/** A member with one verified email and no personal rule (paged on every verified contact at once). */
async function member(c: Company): Promise<string> {
  const userId = uuidv7();
  await app.tenant(c.orgId, { userId }, async ({ query }) => {
    await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'UTC')", [userId, `${userId}@example.invalid`]);
    await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')", [c.orgId, userId]);
    await query("INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'email', $3, now())", [userId, uuidv7(), `p-${userId}@example.test`]);
  });
  return userId;
}

/** A critical incident whose policy copy pages `users` directly at step 0. */
async function incident(c: Company, users: readonly string[]): Promise<string> {
  const id = uuidv7();
  const snapshot = { policyId: 'p-it', version: 1, repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 0, targets: users.map((userId) => ({ type: 'user', userId })) }] };
  await app.tenant(c.orgId, async ({ query }) =>
    query(
      `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
         escalation_level, escalation_policy_snapshot, opened_round_at)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', 'triggered', 'gateway',
         now(), 0, $6, now())`,
      [c.orgId, id, c.envId, c.checkIds[0], c.serviceId, JSON.stringify(snapshot)],
    ),
  );
  return id;
}

interface Message {
  readonly id: string;
  readonly createdAtMs: number;
  readonly audience: Audience;
  readonly incidentId: string;
}

/** A notify row of the incident, as the engine writes it. */
async function message(c: Company, incidentId: string, audience: Audience): Promise<Message> {
  const payload = { v: 1, source: 'incident', incidentId, envId: c.envId, severity: 'critical', reason: 'opened', audience };
  const [row] = await app.tenant(c.orgId, async ({ query }) =>
    query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb) RETURNING id, created_at", [c.orgId, JSON.stringify(payload)]),
  );
  const created = row?.['created_at'];
  if (!(created instanceof Date)) throw new Error('the row has a created_at');
  return { id: String(row?.['id']), createdAtMs: created.getTime(), audience, incidentId };
}

/** The real fan-out of the message (no broker). */
/** The real fan-out of the message (no broker), on `runner` (the database of the slot unless given). */
async function fanout(c: Company, m: Message, runner: SavepointTenantRunner = app, logger: Logger = memoryLogger()): Promise<void> {
  const handler = new FanoutHandler({ app: runner, logger, policy, senders: new Set(['email']), statusAuto: null });
  const payload = { v: 1 as const, source: 'incident' as const, incidentId: m.incidentId, envId: c.envId, severity: 'critical' as const, reason: 'opened', audience: m.audience };
  const outcome = await handler.handle({
    orgId: c.orgId,
    id: m.id,
    kind: 'notify',
    message: { kind: 'incident', payload },
    attempts: 0,
    maxAttempts: 5,
    createdAtMs: m.createdAtMs,
    dueAtMs: null,
    nowMs: Date.now(),
  });
  expect(outcome).toEqual({ kind: 'sent' });
}

interface PageRow {
  readonly messageId: string;
  readonly userId: string;
  readonly incidentId: string;
  readonly atMs: number;
}

/** The pages the scope of `scope` sees, whatever company the statement names. */
async function pagesIn(scope: Company, orgId: string = scope.orgId): Promise<PageRow[]> {
  const rows = await app.tenant(scope.orgId, async ({ query }) =>
    query('SELECT message_id, user_id, incident_id, at FROM incident_pages WHERE org_id = $1 ORDER BY message_id, user_id', [orgId]),
  );
  return rows.map((row) => {
    const at = row['at'];
    return {
      messageId: String(row['message_id']),
      userId: String(row['user_id']),
      incidentId: String(row['incident_id']),
      atMs: at instanceof Date ? at.getTime() : Number.NaN,
    };
  });
}

/** The code of the DbError of @dozor/database a call failed with, or 'none'. */
async function codeOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
    return 'none';
  } catch (error) {
    const code: unknown = error instanceof Error ? Reflect.get(error, 'code') : undefined;
    return typeof code === 'string' ? code : 'unknown';
  }
}

describe('the fan-out records who was paged (T-380)', () => {
  it('one row per person and message, at the decision instant; a second run adds nothing; a recovery is no page', async () => {
    const c = await createCompany(app, 1);
    const anna = await member(c);
    const boris = await member(c);
    const incidentId = await incident(c, [anna, boris]);
    const first = await message(c, incidentId, 'step0');
    await fanout(c, first);
    const expected = [anna, boris].sort().map((userId) => ({ messageId: first.id, userId, incidentId, atMs: first.createdAtMs }));
    expect(await pagesIn(c)).toEqual(expected);
    // the same message again (its result was lost, the claim was redelivered): nothing new, no error
    await fanout(c, first);
    expect(await pagesIn(c)).toEqual(expected);
    // the recovery tells the people of the step but is not a page
    await fanout(c, await message(c, incidentId, 'recovery'));
    expect(await pagesIn(c)).toEqual(expected);
    // a repeat is another page of the same incident
    const repeat = await message(c, incidentId, 'repeat');
    await fanout(c, repeat);
    expect((await pagesIn(c)).filter((p) => p.messageId === repeat.id).map((p) => p.userId)).toEqual([anna, boris].sort());
  });

  it('two writers of one message at the same time: one row each, both succeed', async () => {
    const c = await createCompany(app, 1);
    const anna = await member(c);
    const incidentId = await incident(c, [anna]);
    const m = await message(c, incidentId, 'step0');
    const write = { orgId: c.orgId, messageId: m.id, incidentId, pages: [{ userId: anna, atMs: m.createdAtMs }] };
    const counts = await Promise.all([1, 2].map(() => app.tenant(c.orgId, ({ query }) => recordPages(query, write))));
    expect(counts.sort()).toEqual([0, 1]);
    expect(await pagesIn(c)).toHaveLength(1);
  });

  it('another company: sees nothing of these pages, cannot write one in their name, and dozor_app never changes or deletes a page', async () => {
    const a = await createCompany(app, 1);
    const b = await createCompany(app, 1);
    const anna = await member(a);
    const incidentId = await incident(a, [anna]);
    await fanout(a, await message(a, incidentId, 'step0'));
    expect(await pagesIn(a)).toHaveLength(1);
    // the scope of B, naming the company of A
    expect(await pagesIn(b, a.orgId)).toEqual([]);
    const [count] = await app.tenant(b.orgId, async ({ query }) => query('SELECT count(*)::int AS n FROM incident_pages'));
    expect(count?.['n']).toBe(0);
    // a row of A written from the scope of B: the policy refuses it
    expect(
      await codeOf(() =>
        app.tenant(b.orgId, async ({ query }) =>
          query('INSERT INTO incident_pages (org_id, message_id, user_id, incident_id, at) VALUES ($1, 999999, $2, $3, now())', [a.orgId, anna, incidentId]),
        ),
      ),
    ).toBe('permission_denied');
    // recordPages from the scope of B for the incident of A: the incident is not there, nothing is written
    expect(await app.tenant(b.orgId, ({ query }) => recordPages(query, { orgId: a.orgId, messageId: '999998', incidentId, pages: [{ userId: anna, atMs: Date.now() }] }))).toBe(0);
    expect(await pagesIn(a)).toHaveLength(1);
    // the record is never changed or deleted by the app
    expect(await codeOf(() => app.tenant(a.orgId, async ({ query }) => query('UPDATE incident_pages SET at = now() WHERE org_id = $1', [a.orgId])))).toBe('permission_denied');
    expect(await codeOf(() => app.tenant(a.orgId, async ({ query }) => query('DELETE FROM incident_pages WHERE org_id = $1', [a.orgId])))).toBe('permission_denied');
  });

  it('a member who left before the write is left out and the others are recorded; a member who leaves later takes their pages along', async () => {
    const c = await createCompany(app, 1);
    const anna = await member(c);
    const boris = await member(c);
    const incidentId = await incident(c, [anna, boris]);
    const m = await message(c, incidentId, 'step0');
    // the plan was made while both were members; Boris leaves before the record is written (a page made of the plan alone would be 23503)
    await app.tenant(c.orgId, async ({ query }) => query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [c.orgId, boris]));
    const pages = [anna, boris].sort().map((userId) => ({ userId, atMs: m.createdAtMs }));
    expect(await app.tenant(c.orgId, ({ query }) => recordPages(query, { orgId: c.orgId, messageId: m.id, incidentId, pages }))).toBe(1);
    expect((await pagesIn(c)).map((p) => p.userId)).toEqual([anna]);
    // Anna leaves too: no row names a person outside the company
    await app.tenant(c.orgId, async ({ query }) => query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [c.orgId, anna]));
    expect(await pagesIn(c)).toEqual([]);
  });
});

/**
 * The database of the slot with one statement made to fail for real: `rewrite` changes it before Postgres sees it, so the error (and the
 * aborted transaction it leaves) is that of Postgres, and only the savepoint can save the rest of the transaction.
 */
function faulty(rewrite: (sql: string) => string): SavepointTenantRunner {
  return {
    tenant: (orgId, options, fn) => app.tenant(orgId, options, (scope) => fn({ query: (sql, values) => scope.query(rewrite(sql), values), savepoint: scope.savepoint })),
  };
}

/** The children (deliveries) the fan-out of message `id` wrote: the people they go to. */
async function deliveredTo(c: Company, id: string): Promise<string[]> {
  const children = await app.tenant(c.orgId, async ({ query }) =>
    query("SELECT payload FROM outbox WHERE org_id = $1 AND payload->>'source' = 'delivery' AND payload->>'parent' = $2", [c.orgId, id]),
  );
  return children.map((row) => String((row['payload'] as { target: { userId?: string } }).target.userId)).sort();
}

describe('a failed record never stops a page (T-380 review)', () => {
  it.each([
    // a worker deployed before migration 0004-16: the table is not there (42P01)
    ['the insert', '42P01', (sql: string) => sql.replace('INSERT INTO incident_pages', 'INSERT INTO incident_pages_not_there')],
    // a failure in the middle of the locks (42703)
    ['the lock of the incident', '42703', (sql: string) => (sql.startsWith('SELECT id FROM incidents WHERE') ? sql.replace('SELECT id FROM', 'SELECT no_such_column FROM') : sql)],
  ])('%s fails in Postgres: the deliveries are committed, no page row is left, the error is logged with its code', async (_name, sqlState, rewrite) => {
    const c = await createCompany(app, 1);
    const anna = await member(c);
    const boris = await member(c);
    const incidentId = await incident(c, [anna, boris]);
    const m = await message(c, incidentId, 'step0');
    const logger = memoryLogger();
    await fanout(c, m, faulty(rewrite), logger);
    expect(await deliveredTo(c, m.id)).toEqual([anna, boris].sort());
    expect(await pagesIn(c)).toEqual([]);
    const line = logger.lines.find((l) => l.event === 'notifier.page_record_failed');
    expect(line?.level).toBe('error');
    const { code, ...rest } = line?.fields ?? {};
    expect(rest).toEqual({ orgId: c.orgId, outboxId: m.id, sqlState });
    expect(String(code)).toMatch(/^[A-Za-z0-9_]{1,64}$/);
    expect(JSON.stringify(logger.lines)).not.toContain('example.test');
    // control: the same message on the healthy database records the pages (the deliveries are not written twice)
    await fanout(c, m);
    expect((await pagesIn(c)).map((p) => p.userId)).toEqual([anna, boris].sort());
    expect(await deliveredTo(c, m.id)).toEqual([anna, boris].sort());
  });
});
