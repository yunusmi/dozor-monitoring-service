// Database tests of the storage of packages 2 and 3 (T-310, migrations 0003-90 to 0003-93): alert rules and their overrides, the digest
// settings, snoozes, once-only sends and the outbox kind `realtime`. Isolation, grants against the declared matrix, models and the catalog
// are covered by the general tests through area.ts; here: the constraints, the upserts the API and the worker run, what the app may not
// change, cascades, and two workers racing for one send.
import { createRequire } from 'node:module';
import path from 'node:path';
import pg from 'pg';
import { Sequelize } from 'sequelize';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type App,
  appDatabase,
  asContext,
  type Company,
  connect,
  createAccount,
  createCompany,
  MAIN,
  PACKAGE,
  params,
  stateOf,
  withClient,
} from '../../client/integration/support.ts';
import { uuidv7 } from '../../client/uuid.ts';

let db: App;
let a: Company;
let b: Company;
let app: pg.Client;

beforeAll(async () => {
  db = appDatabase();
  a = await createCompany(db);
  b = await createCompany(db);
  app = await connect('dozor_app');
});
afterAll(async () => {
  await app.end();
  await db.close();
});

const inOrg = <T>(orgId: string, fn: () => Promise<T>): Promise<T> => asContext(app, { 'app.org_id': orgId }, fn);
/** The SQLSTATE of one statement in a transaction of its own that is rolled back. */
const tryIn = (orgId: string, sql: string, values: unknown[] = []): Promise<string | null> => inOrg(orgId, () => stateOf(() => app.query(sql, values)));
/** One statement through the product client, committed. */
const commit = (orgId: string, sql: string, values: unknown[] = []): Promise<Record<string, unknown>[]> => db.tenant(orgId, ({ query }) => query(sql, values));
const json = (value: unknown): string => JSON.stringify(value);
const incidentOf = async (c: Company): Promise<string> => {
  const [row] = await commit(c.orgId, 'SELECT id FROM incidents WHERE number = 1');
  if (typeof row?.['id'] !== 'string') throw new Error('no incident in the fixture');
  return row['id'];
};
/** A second member of the company, an engineer of all environments. */
async function addMember(c: Company): Promise<string> {
  const person = await createAccount(db);
  await db.tenant(c.orgId, { userId: person.userId }, ({ models: m, transaction }) =>
    m.Membership.create({ orgId: c.orgId, userId: person.userId, role: 'engineer', scopeKind: 'all', envScope: [] }, { transaction }),
  );
  return person.userId;
}

describe('alert rules and overrides', () => {
  it('one document per company, written by upsert; an object of at most 64 KiB; the app never deletes the defaults', async () => {
    const c = await createCompany(db);
    const upsert = `INSERT INTO alert_rules (org_id, defaults) VALUES ($1, $2) ON CONFLICT (org_id) DO UPDATE SET defaults = EXCLUDED.defaults`;
    await commit(c.orgId, upsert, [c.orgId, json({ v: 2 })]);
    expect(await commit(c.orgId, 'SELECT defaults FROM alert_rules')).toEqual([{ defaults: { v: 2 } }]);
    for (const value of ['[]', '"x"', 'null', '1', json({ x: 'y'.repeat(65_536) })]) {
      expect(await tryIn(c.orgId, upsert, [c.orgId, value]), value.slice(0, 10)).toBe('23514');
    }
    expect(await tryIn(c.orgId, upsert, [c.orgId, json({ x: 'y'.repeat(65_000) })])).toBeNull();
    expect(await tryIn(c.orgId, 'DELETE FROM alert_rules')).toBe('42501');
    expect(await tryIn(c.orgId, 'UPDATE alert_rules SET org_id = org_id')).toBe('42501');
    expect(await tryIn(c.orgId, 'UPDATE alert_rules SET updated_at = now()')).toBe('42501');
  });

  it('updated_at moves with a change', async () => {
    const c = await createCompany(db);
    const [before] = await commit(c.orgId, 'SELECT updated_at FROM alert_rules');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await commit(c.orgId, `UPDATE alert_rules SET defaults = '{"changed": true}'`);
    const [after] = await commit(c.orgId, 'SELECT updated_at FROM alert_rules');
    expect((after?.['updated_at'] as Date).getTime()).toBeGreaterThan((before?.['updated_at'] as Date).getTime());
  });

  it('an override names an environment of the own company, once; the environment takes it along', async () => {
    const c = await createCompany(db);
    const upsert = `INSERT INTO alert_rule_overrides (org_id, env_id, rules) VALUES ($1, $2, $3)
                    ON CONFLICT (org_id, env_id) DO UPDATE SET rules = EXCLUDED.rules`;
    await commit(c.orgId, upsert, [c.orgId, c.envId, json({ again: true })]);
    await commit(c.orgId, upsert, [c.orgId, c.otherEnvId, json({ staging: true })]);
    expect(await commit(c.orgId, 'SELECT env_id, rules FROM alert_rule_overrides ORDER BY rules::text')).toEqual([
      { env_id: c.envId, rules: { again: true } },
      { env_id: c.otherEnvId, rules: { staging: true } },
    ]);
    expect(await tryIn(c.orgId, upsert, [c.orgId, b.envId, '{}'])).toBe('23503');
    expect(await tryIn(c.orgId, upsert, [c.orgId, uuidv7(), '{}'])).toBe('23503');
    expect(await tryIn(c.orgId, upsert, [c.orgId, c.envId, '[]'])).toBe('23514');
    expect(await tryIn(c.orgId, 'UPDATE alert_rule_overrides SET env_id = $1', [c.otherEnvId])).toBe('42501');
    // Deleting an environment (the janitor's work, T-058) takes its override along. Rolled back.
    await inOrg(c.orgId, async () => {
      expect((await app.query('DELETE FROM environments WHERE id = $1', [c.otherEnvId])).rowCount).toBe(1);
      expect((await app.query('SELECT env_id FROM alert_rule_overrides')).rows).toEqual([{ env_id: c.envId }]);
    });
  });
});

describe('digest settings', () => {
  const upsert = `INSERT INTO digest_settings (org_id, enabled, send_time, timezone, sections, enabled_at) VALUES ($1, $2, $3, $4, $5::text[], $6)
    ON CONFLICT (org_id) DO UPDATE SET enabled = EXCLUDED.enabled, send_time = EXCLUDED.send_time, timezone = EXCLUDED.timezone,
      sections = EXCLUDED.sections, enabled_at = EXCLUDED.enabled_at`;
  const write = (c: Company, change: Partial<{ enabled: boolean; time: string; timezone: string; sections: unknown; enabledAt: Date | null }>) =>
    tryIn(c.orgId, upsert, [c.orgId, change.enabled ?? true, change.time ?? '09:00', change.timezone ?? 'UTC', change.sections ?? [], change.enabledAt === undefined ? (change.enabled === false ? null : new Date()) : change.enabledAt]);

  it('the upsert of the API replaces the row of the company', async () => {
    const c = await createCompany(db);
    const at = new Date(Date.UTC(2026, 11, 9, 8, 0, 0, 123));
    await commit(c.orgId, upsert, [c.orgId, true, '23:59', 'Asia/Tokyo', ['a'], at]);
    expect(await commit(c.orgId, 'SELECT enabled, send_time, timezone, sections, enabled_at FROM digest_settings')).toEqual([
      { enabled: true, send_time: '23:59', timezone: 'Asia/Tokyo', sections: ['a'], enabled_at: at },
    ]);
    await commit(c.orgId, upsert, [c.orgId, false, '23:59', 'Asia/Tokyo', ['a'], null]);
    expect(await commit(c.orgId, 'SELECT enabled, enabled_at FROM digest_settings')).toEqual([{ enabled: false, enabled_at: null }]);
    expect(await tryIn(c.orgId, 'DELETE FROM digest_settings')).toBe('42501');
  });

  it('enabled_at is set exactly while the digest is on', async () => {
    const c = await createCompany(db);
    expect(await write(c, { enabled: true, enabledAt: null })).toBe('23514');
    expect(await write(c, { enabled: false, enabledAt: new Date() })).toBe('23514');
    expect(await write(c, { enabled: false, enabledAt: null })).toBeNull();
    expect(await write(c, { enabled: true, enabledAt: new Date() })).toBeNull();
  });

  it('the time is HH:MM of a day, exactly', async () => {
    const c = await createCompany(db);
    for (const time of ['00:00', '09:05', '23:59']) expect(await write(c, { time }), time).toBeNull();
    for (const time of ['24:00', '9:00', '09:60', '09:00:00', ' 09:00', '09:00\n', '']) expect(await write(c, { time }), time).toBe('23514');
  });

  it('the time zone has 1 to 64 characters', async () => {
    const c = await createCompany(db);
    expect(await write(c, { timezone: 'x'.repeat(64) })).toBeNull();
    for (const timezone of ['', 'x'.repeat(65)]) expect(await write(c, { timezone })).toBe('23514');
  });

  it('sections: at most 20 names of 1 to 50 characters, no NULL, one dimension', async () => {
    const c = await createCompany(db);
    const longest = Array.from({ length: 20 }, (_, i) => `${String(i).padStart(2, '0')}${'я'.repeat(48)}`);
    expect(await write(c, { sections: longest })).toBeNull();
    expect(await write(c, { sections: [] })).toBeNull();
    expect(await write(c, { sections: [...longest, 'one more'] })).toBe('23514');
    expect(await write(c, { sections: ['x'.repeat(51)] })).toBe('23514');
    expect(await write(c, { sections: [''] })).toBe('23514');
    expect(await write(c, { sections: ['a', null] })).toBe('23514');
    // array_position refuses a search in two dimensions before the check sees the result: refused all the same (like memberships.teams).
    expect(await write(c, { sections: [['a'], ['b']] })).toBe('0A000');
  });
});

describe('snoozes', () => {
  const snooze = `INSERT INTO incident_snoozes (org_id, incident_id, user_id, until) VALUES ($1, $2, $3, $4)
                  ON CONFLICT (org_id, incident_id, user_id) DO UPDATE SET until = EXCLUDED.until`;

  it('one row per person and incident: a new snooze replaces until', async () => {
    const c = await createCompany(db);
    const incident = await incidentOf(c);
    const first = new Date(Date.UTC(2030, 0, 1, 10, 0, 0, 1));
    const second = new Date(Date.UTC(2030, 0, 1, 11, 0, 0, 2));
    await commit(c.orgId, snooze, [c.orgId, incident, c.owner.userId, first]);
    const [made] = await commit(c.orgId, 'SELECT until, created_at FROM incident_snoozes WHERE incident_id = $1', [incident]);
    await commit(c.orgId, snooze, [c.orgId, incident, c.owner.userId, second]);
    expect(await commit(c.orgId, 'SELECT until, created_at FROM incident_snoozes WHERE incident_id = $1', [incident])).toEqual([
      { until: second, created_at: made?.['created_at'] },
    ]);
  });

  it('names an incident and a member of the own company only', async () => {
    const c = await createCompany(db);
    const incident = await incidentOf(c);
    const outsider = await createAccount(db);
    const later = new Date(Date.now() + 600_000);
    expect(await tryIn(c.orgId, snooze, [c.orgId, incident, outsider.userId, later])).toBe('23503');
    expect(await tryIn(c.orgId, snooze, [c.orgId, incident, b.owner.userId, later])).toBe('23503');
    expect(await tryIn(c.orgId, snooze, [c.orgId, await incidentOf(b), c.owner.userId, later])).toBe('23503');
    expect(await tryIn(c.orgId, snooze, [c.orgId, uuidv7(), c.owner.userId, later])).toBe('23503');
    expect(await tryIn(c.orgId, snooze, [c.orgId, incident, c.owner.userId, null])).toBe('23502');
  });

  it('the app changes only until, and may end a snooze', async () => {
    const c = await createCompany(db);
    for (const column of ['org_id', 'incident_id', 'user_id', 'created_at']) {
      expect(await tryIn(c.orgId, `UPDATE incident_snoozes SET ${column} = ${column}`), column).toBe('42501');
    }
    expect(await tryIn(c.orgId, 'INSERT INTO incident_snoozes (org_id, incident_id, user_id, until, created_at) VALUES ($1, $2, $3, now(), now())', [
      c.orgId,
      await incidentOf(c),
      c.owner.userId,
    ])).toBe('42501');
    await commit(c.orgId, 'DELETE FROM incident_snoozes');
    expect(await commit(c.orgId, 'SELECT 1 FROM incident_snoozes')).toEqual([]);
  });

  it('a member who leaves takes the snoozes along', async () => {
    const c = await createCompany(db);
    const incident = await incidentOf(c);
    const member = await addMember(c);
    await commit(c.orgId, snooze, [c.orgId, incident, member, new Date(Date.now() + 600_000)]);
    expect(await commit(c.orgId, 'SELECT user_id FROM incident_snoozes ORDER BY user_id')).toHaveLength(2);
    await commit(c.orgId, 'DELETE FROM memberships WHERE user_id = $1', [member]);
    expect(await commit(c.orgId, 'SELECT user_id FROM incident_snoozes')).toEqual([{ user_id: c.owner.userId }]);
  });
});

describe('once-only sends', () => {
  const claim = `INSERT INTO scheduled_sends (org_id, kind, key) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING kind, key`;

  it('the first insert of a key returns the row, a repeat returns none; another company and another kind are other sends', async () => {
    const c = await createCompany(db);
    expect(await commit(c.orgId, claim, [c.orgId, 'shift_reminder', 'schedule:primary:2026-12-09T10:00Z'])).toEqual([
      { kind: 'shift_reminder', key: 'schedule:primary:2026-12-09T10:00Z' },
    ]);
    expect(await commit(c.orgId, claim, [c.orgId, 'shift_reminder', 'schedule:primary:2026-12-09T10:00Z'])).toEqual([]);
    expect(await commit(c.orgId, claim, [c.orgId, 'slo_burn', 'schedule:primary:2026-12-09T10:00Z'])).toHaveLength(1);
    expect(await commit(b.orgId, claim, [b.orgId, 'shift_reminder', 'schedule:primary:2026-12-09T10:00Z'])).toHaveLength(1);
    // The fixture sent the digest of 2026-12-09 already.
    expect(await commit(c.orgId, claim, [c.orgId, 'digest', '2026-12-09'])).toEqual([]);
  });

  it('closed kinds; a key of 1 to 200 characters', async () => {
    const c = await createCompany(db);
    expect(await tryIn(c.orgId, claim, [c.orgId, 'digest', 'k'.repeat(200)])).toBeNull();
    for (const [kind, key, state] of [
      ['digest', '', '23514'],
      ['digest', 'k'.repeat(201), '23514'],
      ['weekly', 'x', '23514'],
      ['Digest', 'x', '23514'],
      ['digest', null, '23502'],
    ] as const) {
      expect(await tryIn(c.orgId, claim, [c.orgId, kind, key]), `${kind} ${String(key?.length)}`).toBe(state);
    }
  });

  it('a send is never changed by the app; it may be deleted', async () => {
    const c = await createCompany(db);
    for (const column of ['org_id', 'kind', 'key', 'created_at']) {
      expect(await tryIn(c.orgId, `UPDATE scheduled_sends SET ${column} = ${column}`), column).toBe('42501');
    }
    expect(await tryIn(c.orgId, 'DELETE FROM scheduled_sends')).toBeNull();
  });

  it.each(['commit', 'rollback'] as const)('two workers race for one send: the second waits and sends only after a %s of the first', async (end) => {
    const c = await createCompany(db);
    const key = `race-${end}`;
    await withClient('dozor_app', async (second) => {
      await app.query('BEGIN');
      await second.query('BEGIN');
      try {
        for (const client of [app, second]) await client.query(`SELECT set_config('app.org_id', $1, true)`, [c.orgId]);
        expect((await app.query(claim, [c.orgId, 'digest', key])).rows).toHaveLength(1);
        const waiting = second.query(claim, [c.orgId, 'digest', key]);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await app.query(end === 'commit' ? 'COMMIT' : 'ROLLBACK');
        expect((await waiting).rows).toHaveLength(end === 'commit' ? 0 : 1);
      } finally {
        await app.query('ROLLBACK');
        await second.query('ROLLBACK');
      }
    });
    expect(await commit(c.orgId, 'SELECT key FROM scheduled_sends WHERE key = $1', [key])).toHaveLength(end === 'commit' ? 1 : 0);
  });
});

describe('outbox kind invite_email (T-251, 0004-03)', () => {
  const insert = (c: Company, payload: unknown): Promise<string | null> =>
    tryIn(c.orgId, `INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'invite_email', $2)`, [c.orgId, json(payload)]);
  // An envelope of a token is about 118 bytes; the base64 alphabet and padding are what the API writes.
  const token = Buffer.alloc(118, 7).toString('base64');
  const letter = { v: 1, inviteId: uuidv7(), locale: 'ru', token };

  it('takes {v: 1, inviteId, locale, token} in both languages', async () => {
    expect(await insert(a, letter)).toBeNull();
    expect(await insert(a, { ...letter, locale: 'en' })).toBeNull();
    expect(await insert(a, { ...letter, token: 'AQJrMQ=' })).toBeNull();
  });

  it('refuses any other key: an address, a name or a link never get into the row', async () => {
    for (const extra of [{ email: 'a@example.com' }, { to: 'a@example.com' }, { link: 'https://x/invites/accept#token=dz_inv_x' }, { orgName: 'Acme' }, { source: 'invite' }]) {
      expect(await insert(a, { ...letter, ...extra }), Object.keys(extra)[0]).toBe('23514');
    }
  });

  it('refuses a missing or malformed part', async () => {
    const without = (key: keyof typeof letter): Record<string, unknown> => Object.fromEntries(Object.entries(letter).filter(([name]) => name !== key));
    for (const payload of [
      without('v'),
      without('inviteId'),
      without('locale'),
      without('token'),
      { ...letter, v: 2 },
      { ...letter, v: '1' },
      { ...letter, inviteId: 'inv_1' },
      { ...letter, inviteId: letter.inviteId.toUpperCase() },
      { ...letter, inviteId: 7 },
      { ...letter, locale: 'de' },
      { ...letter, locale: 'RU' },
      { ...letter, locale: null },
      { ...letter, token: '' },
      { ...letter, token: 'dz_inv_plain-token' },
      { ...letter, token: 'A'.repeat(255) },
      { ...letter, token: 12 },
      { ...letter, token: null },
      {},
    ]) {
      expect(await insert(a, payload), json(payload)).toBe('23514');
    }
  });

  it('only dozor_system moves its state; the app inserts in its own company only', async () => {
    expect(await insert(b, letter)).toBeNull();
    expect(await tryIn(a.orgId, `INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'invite_email', $2)`, [b.orgId, json(letter)])).toBe('42501');
    expect(await tryIn(a.orgId, `UPDATE outbox SET status = 'sent' WHERE kind = 'invite_email'`)).toBe('42501');
  });
});

describe('outbox kind realtime', () => {
  const insert = (c: Company, kind: string, payload: unknown): Promise<string | null> =>
    tryIn(c.orgId, 'INSERT INTO outbox (org_id, kind, payload) VALUES ($1, $2, $3)', [c.orgId, kind, json(payload)]);
  const event = { type: 'incident.opened', data: { id: uuidv7() } };

  it('takes the frame {v: 1, event, env_id?}', async () => {
    for (const payload of [{ v: 1, event }, { v: 1, event, env_id: a.envId }, { v: 1, event, env_id: null }]) {
      expect(await insert(a, 'realtime', payload), json(payload)).toBeNull();
    }
  });

  it('refuses another version, a missing or non-object event and an env_id that is not a string', async () => {
    for (const payload of [
      { v: 2, event },
      { v: '1', event },
      { v: null, event },
      { v: 1, event: {}, env_id: false },
      { event },
      { v: 1 },
      { v: 1, event: 'incident.opened' },
      { v: 1, event: [event] },
      { v: 1, event: null },
      { v: 1, event, env_id: 7 },
      { v: 1, event, env_id: { id: a.envId } },
    ]) {
      expect(await insert(a, 'realtime', payload), json(payload)).toBe('23514');
    }
  });

  it('every other kind is unchanged: any object payload, and no other kind is new', async () => {
    for (const kind of ['notify', 'webhook', 'status_email']) expect(await insert(a, kind, { x: 1 }), kind).toBeNull();
    for (const kind of ['realtime ', 'Realtime', 'ws', '', 'invite', 'Invite_email']) expect(await insert(a, kind, { v: 1, event }), kind).toBe('23514');
  });

  it('the realtime frame is not an invite letter, an invite letter not a realtime frame', async () => {
    expect(await insert(a, 'invite_email', { v: 1, event })).toBe('23514');
    expect(await insert(a, 'realtime', { v: 1, inviteId: uuidv7(), locale: 'ru', token: 'AQJrMQ==' })).toBe('23514');
  });

  it('the relay deletes a published realtime row, never a row of another kind; the app deletes nothing', async () => {
    const c = await createCompany(db);
    await commit(c.orgId, `INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', '{"x": 1}')`, [c.orgId]);
    await withClient('dozor_system', async (relay) => {
      const ids = async (kind: string): Promise<string[]> =>
        (await relay.query<{ id: string }>('SELECT id FROM public.outbox WHERE org_id = $1 AND kind = $2', [c.orgId, kind])).rows.map((r) => r.id);
      const [realtime] = await ids('realtime');
      expect(realtime).toBeDefined();
      expect(await stateOf(() => relay.query(`DELETE FROM public.outbox WHERE org_id = $1 AND kind = 'notify'`, [c.orgId]))).toBe('42501');
      // A statement that hits both kinds fails as a whole.
      expect(await stateOf(() => relay.query('DELETE FROM public.outbox WHERE org_id = $1', [c.orgId]))).toBe('42501');
      expect(await ids('notify')).toHaveLength(2);
      expect((await relay.query('DELETE FROM public.outbox WHERE org_id = $1 AND id = $2', [c.orgId, realtime])).rowCount).toBe(1);
      expect(await ids('realtime')).toEqual([]);
    });
    expect(await tryIn(c.orgId, `DELETE FROM outbox WHERE kind = 'realtime'`)).toBe('42501');
  });

  // 0003-94 (T-346) narrowed outbox_pending_idx to the notify poll of T-287; the round trip and the poll of before T-287 are tested in
  // src/client/integration/migrations.integration.ts.
  it('the realtime claim has an index of its own; the notify poll (kind <> realtime) uses the narrowed outbox_pending_idx', async () => {
    await withClient('dozor_system', async (relay) => {
      await relay.query('BEGIN');
      try {
        await relay.query('SET LOCAL enable_seqscan = off');
        const plan = async (sql: string): Promise<string> =>
          (await relay.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`)).rows.map((r) => r['QUERY PLAN']).join('\n');
        expect(await plan(`SELECT id FROM outbox WHERE status = 'pending' AND kind = 'realtime' ORDER BY created_at, id LIMIT 100 FOR NO KEY UPDATE SKIP LOCKED`)).toContain(
          'outbox_realtime_pending_idx',
        );
        expect(
          await plan(`SELECT id FROM outbox WHERE status = 'pending' AND kind <> 'realtime' AND (next_retry_at IS NULL OR next_retry_at <= now())
                      ORDER BY coalesce(next_retry_at, due_at, created_at), id LIMIT 100 FOR NO KEY UPDATE SKIP LOCKED`),
        ).toMatch(/\b(?:using|Bitmap Index Scan on) outbox_pending_idx\b/);
      } finally {
        await relay.query('ROLLBACK');
      }
    });
    const [index] = (
      await withClient('dozor_owner', (owner) =>
        owner.query<{ def: string }>(`SELECT pg_get_indexdef('public.outbox_pending_idx'::regclass) AS def`),
      )
    ).rows;
    expect(index?.def).toMatch(/ WHERE \(\(status = 'pending'::text\) AND \(kind <> 'realtime'::text\)\)$/);
  });

  it('the relay reads realtime rows of all companies, the app only those of its own', async () => {
    const c = await createCompany(db);
    await withClient('dozor_system', async (relay) => {
      const found = await relay.query(`SELECT org_id FROM public.outbox WHERE kind = 'realtime' AND org_id = ANY ($1::uuid[]) GROUP BY org_id`, [[a.orgId, c.orgId]]);
      expect(found.rows.map((r: { org_id: string }) => r.org_id).sort()).toEqual([a.orgId, c.orgId].sort());
    });
    expect(await commit(c.orgId, `SELECT DISTINCT org_id FROM outbox WHERE kind = 'realtime'`)).toEqual([{ org_id: c.orgId }]);
  });
});

describe('the owner and the migration are not limited by the trigger', () => {
  it('deleting a company takes its notify and realtime outbox rows along (the cascade runs as the owner)', async () => {
    const c = await createCompany(db);
    await withClient('dozor_owner', async (owner) => {
      await owner.query('BEGIN');
      try {
        // FORCE also filters the owner, who has no policy: lifted inside this transaction only, which is rolled back.
        await owner.query('ALTER TABLE public.orgs NO FORCE ROW LEVEL SECURITY; ALTER TABLE public.outbox NO FORCE ROW LEVEL SECURITY');
        const kinds = async (): Promise<string[]> =>
          (await owner.query<{ kind: string }>('SELECT DISTINCT kind FROM public.outbox WHERE org_id = $1 ORDER BY kind', [c.orgId])).rows.map((r) => r.kind);
        expect(await kinds()).toEqual(['notify', 'realtime']);
        expect((await owner.query('DELETE FROM public.orgs WHERE id = $1', [c.orgId])).rowCount).toBe(1);
        expect(await kinds()).toEqual([]);
      } finally {
        await owner.query('ROLLBACK');
      }
    });
  });

  it('undoing 0003-92 with realtime rows deletes them, keeps every other row, and up again restores the kind', async () => {
    interface Frame {
      migration: (file: string, list: unknown) => { up: (qi: unknown) => Promise<void>; down: (qi: unknown) => Promise<void> };
    }
    const load = createRequire(import.meta.url);
    const frame = load(path.join(PACKAGE, 'config', 'migration.cjs')) as Frame;
    const file = '0003-92-outbox-realtime.cjs';
    const { steps } = load(path.join(PACKAGE, 'migrations', file)) as { steps: unknown };
    const migration = frame.migration(file, steps);
    const { host, port, user, password, database } = params('dozor_owner', MAIN);
    const sequelize = new Sequelize({ dialect: 'postgres', dialectModule: pg, host, port, username: user, password, database, logging: false });
    const c = await createCompany(db);
    const count = async (kind: string): Promise<number> =>
      withClient('dozor_system', async (relay) => (await relay.query<{ n: number }>('SELECT count(*)::int AS n FROM public.outbox WHERE org_id = $1 AND kind = $2', [c.orgId, kind])).rows[0]?.n ?? -1);
    const relayMayDelete = (): Promise<{ d: boolean } | undefined> =>
      withClient('dozor_owner', async (owner) => (await owner.query<{ d: boolean }>(`SELECT has_table_privilege('dozor_system', 'public.outbox', 'DELETE') AS d`)).rows[0]);
    // The up of 0003-92 writes outbox_kind_check with the kinds of its own time; later migrations (0004-03 invite_email, and any kind after
    // it) widened that list. So the constraint is put back exactly as the catalog had it before, and every outbox constraint is compared:
    // the slot is shared by the files that run after this one.
    const constraints = (): Promise<Record<string, string>> =>
      withClient('dozor_owner', async (owner) =>
        Object.fromEntries(
          (
            await owner.query<{ name: string; def: string }>(
              `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.outbox'::regclass ORDER BY conname`,
            )
          ).rows.map((r) => [r.name, r.def]),
        ),
      );
    const before = await constraints();
    const kindCheck = before['outbox_kind_check'];
    expect(kindCheck).toMatch(/^CHECK \(/);
    expect(await count('realtime')).toBe(1);
    expect(await count('notify')).toBe(1);
    let down = false;
    try {
      await migration.down(sequelize.getQueryInterface());
      down = true;
      expect(await count('realtime')).toBe(0);
      expect(await count('notify')).toBe(1);
      expect(await relayMayDelete()).toEqual({ d: false });
      expect(await insertRealtime(c)).toBe('23514');
    } finally {
      try {
        if (down) {
          await migration.up(sequelize.getQueryInterface());
          // the definition comes from the catalog of this slot, not from input
          await withClient('dozor_owner', (owner) =>
            owner.query(`ALTER TABLE public.outbox DROP CONSTRAINT outbox_kind_check, ADD CONSTRAINT outbox_kind_check ${String(kindCheck)}`),
          );
        }
      } finally {
        await sequelize.close();
      }
    }
    expect(await constraints()).toEqual(before);
    expect(await relayMayDelete()).toEqual({ d: true });
    expect(await insertRealtime(c)).toBeNull();
  });
});

function insertRealtime(c: Company): Promise<string | null> {
  return tryIn(c.orgId, 'INSERT INTO outbox (org_id, kind, payload) VALUES ($1, $2, $3)', [c.orgId, 'realtime', json({ v: 1, event: { type: 'x' } })]);
}
