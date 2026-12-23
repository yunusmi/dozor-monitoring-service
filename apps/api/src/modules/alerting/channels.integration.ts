// The channel routes of T-345 against the real database of a slot: the delivery counters of the outbox (24 h window, the bounded read,
// another company's rows never counted), DELETE /channels/{id} (roles, audit, routes cascade, a policy naming the channel refuses, also
// when the policy changes while the deletion runs) and the test of every channel (order, cap, slots shared with one test, a tester that
// throws). The tester is a stand-in (no network); secrets come from the secrets module. T-363: a PATCH that disables a telegram channel
// or moves its address (chat, topic, bot) deletes its X8 banner row; other changes keep it; another company's row is never touched.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { DATABASE_PACKAGE, url } from '../../../test/slots.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as secretsModule } from '../secrets/module.ts';
import { type ChannelTester, TEST_ERRORS, type TestRequest, type TestResult } from './channel-test.ts';
import { clearTelegramProblemOnChange, readDeliveryCounts, telegramAddressOf, telegramProblemStale } from './channels-store.ts';
import { TEST_ALL, TEST_ALL_FAILED } from './channels-test-all.ts';
import { alertingModule } from './module.ts';
import { pendingTelegramBots } from './telegram.ts';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers['x-test-user'];
    return Promise.resolve(typeof user === 'string' ? { kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' } : null);
  }
}
@Module({ providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class AuthModule {}

/** The stand-in tester: records every request; a webhook to a host in `throwFor` throws; `hold` keeps every test open until released. */
const tested: { request: TestRequest; secret: string | null }[] = [];
const control: { throwFor: Set<string>; hold: Promise<void> | null } = { throwFor: new Set(), hold: null };
const tester: ChannelTester = {
  test: async (request) => {
    tested.push({ request, secret: request.type === 'webhook' && request.secret !== null ? request.secret.expose() : null });
    if (control.hold !== null) await control.hold;
    if (request.type === 'webhook' && control.throwFor.has(new URL(request.url).host)) throw new TypeError(`refused ${request.url}`);
    const result: TestResult = request.type === 'webhook' ? { ok: true, error: null } : { ok: false, error: TEST_ERRORS.unsupported };
    return result;
  },
};

let db: ApiDatabase;
let app: INestApplication;
let base = '';
let owner: Person;
let admin: Person;
let engineer: Person;
let viewer: Person;
let limited: Person;
let a: Company;
let b: Company;
let bOwner: Person;
const logs: string[] = [];
const LONG_SECRET = 'whsec-0123456789abcdef-long-enough';
/** Two company bots (INTERIM Q-11) for the telegram channels of T-363; the values have the BotFather form. */
const BOT = 'tg-bot';
const OTHER_BOT = 'tg-bot-other';
const BOT_TOKEN = '123456:ABCdefGhIJKlmnoPQRstuVWXyz0123456';

interface Answer {
  status: number;
  body: Record<string, unknown>;
}
async function call(path: string, user: Person, init: { method?: string; body?: unknown; org?: string } = {}): Promise<Answer> {
  const headers: Record<string, string> = { 'x-test-user': user.userId, 'x-dozor-org': init.org ?? a.orgId };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.method === 'POST') headers['idempotency-key'] = randomUUID();
  const response = await fetch(`${base}${path}`, { method: init.method ?? 'GET', headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}
const errorOf = (answer: Answer): Record<string, unknown> => answer.body['error'] as Record<string, unknown>;

async function channel(body: Record<string, unknown>, org = a, who = owner): Promise<string> {
  const created = await call('/api/v1/channels', who, { method: 'POST', org: org.orgId, body });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body['id'] as string;
}
const email = (name: string, enabled = true) => ({ type: 'email', name, enabled, config: { addresses: ['ops@example.com'] } });
const webhook = (name: string, host: string) => ({ type: 'webhook', name, config: { url: `https://${host}/x`, hmac_secret: { secret: 'hook-key' } } });

interface PgClient {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}
const pgClient = (role: 'dozor_owner' | 'dozor_app'): PgClient => {
  const { Client } = createRequire(`${DATABASE_PACKAGE}package.json`)('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  return new Client({ connectionString: url(role) });
};

/**
 * The state and age of outbox rows, which the app role may not write (only the relay, dozor_system, moves the state; created_at is the
 * database's). The owner lifts FORCE row level security inside its own transaction, as a migration does (migration.cjs withoutForce).
 */
async function setOutbox(rows: readonly { id: string; status: string; hoursAgo: number }[]): Promise<void> {
  const client = pgClient('dozor_owner');
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE public.outbox NO FORCE ROW LEVEL SECURITY');
    for (const r of rows) {
      await client.query("UPDATE public.outbox SET status = $2, created_at = now() - $3::integer * interval '1 hour' WHERE id = $1", [r.id, r.status, r.hoursAgo]);
    }
    await client.query('ALTER TABLE public.outbox FORCE ROW LEVEL SECURITY');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

/** A delivery row of the notifier's fan-out (apps/worker notifier core payload.ts DeliverySchema), as the app role inserts it. */
async function delivery(org: Company, target: Record<string, unknown>, kind = 'notify'): Promise<string> {
  const payload = { v: 1, source: 'delivery', parent: '1', key: randomUUID(), channel: kind === 'webhook' ? 'webhook' : 'email', event: 'critical', subject: { type: 'incident' }, target, cancelOnAck: false };
  const [row] = await db.tenant(org.orgId, (s) => s.query('INSERT INTO outbox (org_id, kind, payload) VALUES ($1, $2, $3::jsonb) RETURNING id::text AS id', [org.orgId, kind, JSON.stringify(payload)]));
  return String(row?.['id']);
}

/** Waits until some backend of the app role waits for a row lock (pg_stat_activity, refused by the statement guard of the client). */
async function waitForLockWait(): Promise<void> {
  const client = pgClient('dozor_app');
  await client.connect();
  try {
    const until = Date.now() + 15_000;
    for (;;) {
      const { rows } = await client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'");
      if (Number(rows[0]?.['n'] ?? 0) > 0) return;
      if (Date.now() > until) throw new Error('the deletion never waited for a lock');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await client.end();
  }
}

async function policy(name: string, targets: unknown[]): Promise<string> {
  const id = uuidv7();
  await db.tenant(a.orgId, async (s) => {
    await s.query('INSERT INTO escalation_policies (org_id, id, name) VALUES ($1, $2, $3)', [a.orgId, id, name]);
    await s.query('INSERT INTO policy_steps (org_id, id, policy_id, position, delay_min, targets) VALUES ($1, $2, $3, 0, 0, $4::jsonb)', [a.orgId, uuidv7(), id, JSON.stringify(targets)]);
  });
  return id;
}
const exists = async (id: string): Promise<boolean> => (await db.tenant(a.orgId, (s) => s.query('SELECT id FROM notification_channels WHERE id = $1', [id]))).length === 1;
const deleteAudits = (id: string) =>
  db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { objectType: 'notification_channel', objectId: id, action: 'channels.delete' }, transaction }));

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  [admin, engineer, viewer, limited, bOwner] = await Promise.all([createPerson(db), createPerson(db), createPerson(db), createPerson(db), createPerson(db)]);
  a = await createCompany(db, owner);
  b = await createCompany(db, bOwner);
  await addMember(db, a, admin, 'admin');
  await addMember(db, a, engineer, 'engineer');
  await addMember(db, a, viewer, 'viewer');
  await addMember(db, a, limited, 'admin', [a.envId]);
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger((_level, line) => logs.push(line)),
    modules: [{ name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }, secretsModule, { name: 'alerting', module: alertingModule({ tester, telegram: pendingTelegramBots }) }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const secret = await call('/api/v1/secrets', owner, { method: 'POST', body: { name: 'hook-key', type: 'token', values: [{ env_id: null, value: LONG_SECRET }] } });
  expect(secret.status).toBe(201);
  for (const name of [BOT, OTHER_BOT]) {
    const bot = await call('/api/v1/secrets', owner, { method: 'POST', body: { name, type: 'token', values: [{ env_id: null, value: BOT_TOKEN }] } });
    expect(bot.status, JSON.stringify(bot.body)).toBe(201);
  }
});

afterAll(async () => {
  await app.close();
  await db.close();
});

beforeEach(() => {
  tested.length = 0;
  control.throwFor = new Set();
  control.hold = null;
});

describe('delivery counters (GET /channels/delivery-stats)', () => {
  it('counts the deliveries of the last 24 h by state, per channel and in total; older rows, parents and another company are not counted', async () => {
    const mail = await channel(email('Mail'));
    const hook = await channel(webhook('Hook', 'stats.example.com'));
    const quiet = await channel(email('Quiet'));
    const foreign = await channel(email('B mail'), b, bOwner);
    const rows = {
      mailPending: await delivery(a, { type: 'channel', channelId: mail, address: 'ops@example.com' }),
      mailFailed: await delivery(a, { type: 'channel', channelId: mail, address: 'ops@example.com' }),
      mailExpired: await delivery(a, { type: 'channel', channelId: mail, address: 'ops@example.com' }),
      mailSent: await delivery(a, { type: 'channel', channelId: mail, address: 'ops@example.com' }),
      mailOld: await delivery(a, { type: 'channel', channelId: mail, address: 'ops@example.com' }),
      hookExpired: await delivery(a, { type: 'channel', channelId: hook }, 'webhook'),
      contactFailed: await delivery(a, { type: 'contact', userId: owner.userId, contactId: randomUUID() }),
      contactPending: await delivery(a, { type: 'contact', userId: owner.userId, contactId: randomUUID() }),
      foreignFailed: await delivery(b, { type: 'channel', channelId: foreign, address: 'ops@example.com' }),
    };
    // a parent row of the fan-out is not a delivery
    await db.tenant(a.orgId, (s) => s.query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)", [a.orgId, JSON.stringify({ v: 1, source: 'incident', incidentId: randomUUID() })]));
    // a mail to a status page subscriber is a `delivery` too (worker notifier/status/payload.ts StatusDeliverySchema), but not an alert
    const subscriberMail = { v: 1, source: 'delivery', parent: '1', pageId: randomUUID(), subscriberId: randomUUID(), subject: { type: 'update' } };
    const statusRows = await Promise.all(
      ['failed', 'expired', 'pending'].map(() =>
        db.tenant(a.orgId, (s) => s.query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'status_email', $2::jsonb) RETURNING id::text AS id", [a.orgId, JSON.stringify(subscriberMail)])),
      ),
    );
    const [statusFailed, statusExpired] = statusRows.map((r) => String(r[0]?.['id']));
    await setOutbox([
      { id: rows.mailFailed, status: 'failed', hoursAgo: 1 },
      { id: rows.mailExpired, status: 'expired', hoursAgo: 23 },
      { id: rows.mailSent, status: 'sent', hoursAgo: 0 },
      { id: rows.mailOld, status: 'failed', hoursAgo: 25 },
      { id: rows.hookExpired, status: 'expired', hoursAgo: 2 },
      { id: rows.contactFailed, status: 'failed', hoursAgo: 3 },
      { id: rows.foreignFailed, status: 'failed', hoursAgo: 1 },
      { id: String(statusFailed), status: 'failed', hoursAgo: 1 },
      { id: String(statusExpired), status: 'expired', hoursAgo: 1 },
    ]);
    const answer = await call('/api/v1/channels/delivery-stats', viewer);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    // the subscriber mails (one each of failed, expired, pending) would make these 3, 3, 3
    expect(answer.body).toMatchObject({ window_hours: 24, truncated: false, totals: { queued: 2, expired: 2, errors: 2 } });
    const since = Date.parse(String(answer.body['since']));
    expect(Math.abs(Date.now() - 24 * 3_600_000 - since)).toBeLessThan(60_000);
    const byId = new Map((answer.body['channels'] as { channel_id: string }[]).map((c) => [c.channel_id, c]));
    expect(byId.get(mail)).toEqual({ channel_id: mail, queued: 1, expired: 1, errors: 1 });
    expect(byId.get(hook)).toEqual({ channel_id: hook, queued: 0, expired: 1, errors: 0 });
    expect(byId.get(quiet)).toEqual({ channel_id: quiet, queued: 0, expired: 0, errors: 0 });
    expect(byId.has(foreign)).toBe(false);
    // the other company sees its own row only
    const other = await call('/api/v1/channels/delivery-stats', bOwner, { org: b.orgId });
    expect(other.body).toMatchObject({ totals: { queued: 0, expired: 0, errors: 1 }, channels: [{ channel_id: foreign, queued: 0, expired: 0, errors: 1 }] });
  });

  it('the read is bounded: with fewer rows allowed than the window holds, the answer is a lower bound and says so', async () => {
    const small = await db.tenant(a.orgId, (s) => readDeliveryCounts(s, 24, 3));
    expect(small.truncated).toBe(true);
    const sum = [...small.byTarget.values()].reduce((n, c) => n + c.queued + c.expired + c.errors, 0);
    expect(sum).toBeLessThanOrEqual(3);
    const whole = await db.tenant(a.orgId, (s) => readDeliveryCounts(s, 24, 10_000));
    expect(whole.truncated).toBe(false);
  });

  it('a member limited to some environments is refused (company-wide), like the list', async () => {
    expect(errorOf(await call('/api/v1/channels/delivery-stats', limited))['code']).toBe('env_scope_denied');
  });
});

describe('DELETE /channels/{id}', () => {
  it('admin only; deleted with its routes; audited without the URL; a second delete and a channel of another company are 404', async () => {
    const id = await channel(webhook('To delete', 'delete.example.com'));
    const routed = await call('/api/v1/routes', owner, { method: 'PUT', body: { routes: [{ event: 'critical', channel_id: id }, { event: 'warning', channel_id: id }] } });
    expect(routed.status).toBe(200);
    for (const who of [viewer, engineer]) expect((await call(`/api/v1/channels/${id}`, who, { method: 'DELETE' })).status).toBe(403);
    expect(errorOf(await call(`/api/v1/channels/${id}`, limited, { method: 'DELETE' }))['code']).toBe('env_scope_denied');
    expect(await exists(id)).toBe(true);
    const deleted = await call(`/api/v1/channels/${id.toUpperCase()}`, admin, { method: 'DELETE' });
    expect(deleted).toEqual({ status: 204, body: {} });
    expect(await exists(id)).toBe(false);
    expect(await db.tenant(a.orgId, (s) => s.query('SELECT event FROM routes WHERE channel_id = $1', [id]))).toEqual([]);
    const [audit, ...more] = await deleteAudits(id);
    expect(more).toEqual([]);
    expect(audit?.diff).toMatchObject({ before: { id, name: 'To delete', type: 'webhook', routes: ['critical', 'warning'] } });
    expect(JSON.stringify(audit?.diff)).not.toContain('delete.example.com');
    expect((await call(`/api/v1/channels/${id}`, admin, { method: 'DELETE' })).status).toBe(404);
    const foreign = await channel(email('B only'), b, bOwner);
    expect((await call(`/api/v1/channels/${foreign}`, owner, { method: 'DELETE' })).status).toBe(404);
    expect(await db.tenant(b.orgId, (s) => s.query('SELECT id FROM notification_channels WHERE id = $1', [foreign]))).toHaveLength(1);
  });

  it('a channel an escalation policy names is refused with 409 naming the policy (id in any case); nothing changes; then it can go', async () => {
    const id = await channel(email('Paged'));
    const first = await policy('Night shift', [{ type: 'user', id: owner.userId }, { type: 'channel', id: id.toUpperCase() }]);
    await policy('Unrelated', [{ type: 'channel', id: randomUUID() }]);
    const refused = await call(`/api/v1/channels/${id}`, owner, { method: 'DELETE' });
    expect(refused.status).toBe(409);
    expect(errorOf(refused)).toMatchObject({ code: 'conflict', field: 'escalation_policies' });
    expect(String(errorOf(refused)['message'])).toContain('"Night shift"');
    expect(String(errorOf(refused)['message'])).not.toContain('Unrelated');
    expect(await exists(id)).toBe(true);
    expect(await deleteAudits(id)).toEqual([]);
    await db.tenant(a.orgId, (s) => s.query('DELETE FROM escalation_policies WHERE id = $1', [first]));
    expect((await call(`/api/v1/channels/${id}`, owner, { method: 'DELETE' })).status).toBe(204);
  });

  it('a policy change that names the channel while the deletion runs: the deletion waits for it and then refuses (409)', async () => {
    const id = await channel(email('Raced'));
    const policyId = await policy('Raced policy', [{ type: 'user', id: owner.userId }]);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (): void => undefined;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // as a policy PATCH does: the policy row FOR NO KEY UPDATE first, then its steps
    const change = db.tenant(a.orgId, async (s) => {
      await s.query('SELECT id FROM escalation_policies WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [a.orgId, policyId]);
      await s.query('UPDATE policy_steps SET targets = $2::jsonb WHERE policy_id = $1', [policyId, JSON.stringify([{ type: 'channel', id }])]);
      locked();
      await held;
    });
    await isLocked;
    const deletion = call(`/api/v1/channels/${id}`, owner, { method: 'DELETE' });
    await waitForLockWait();
    release();
    await change;
    const answer = await deletion;
    expect(answer.status, JSON.stringify(answer.body)).toBe(409);
    expect(String(errorOf(answer)['message'])).toContain('"Raced policy"');
    expect(await exists(id)).toBe(true);
  });
});

describe('POST /channels/test (every channel)', () => {
  it('tests every enabled channel in the order of the list with its stored secret; a disabled one is skipped; nothing is audited', async () => {
    const auditsBefore = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ transaction }));
    const answer = await call('/api/v1/channels/test', admin, { method: 'POST' });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const list = (await call('/api/v1/channels', owner)).body as unknown as { id: string; type: string; enabled: boolean }[];
    const enabled = list.filter((c) => c.enabled);
    const results = answer.body['results'] as { channel_id: string; ok: boolean; error: string | null }[];
    expect(results.map((r) => r.channel_id)).toEqual(enabled.slice(0, TEST_ALL.maxChannels).map((c) => c.id));
    expect(answer.body['not_tested']).toBe(Math.max(0, enabled.length - TEST_ALL.maxChannels));
    for (const r of results) {
      const type = list.find((c) => c.id === r.channel_id)?.type;
      expect(r).toEqual(type === 'webhook' ? { channel_id: r.channel_id, ok: true, error: null } : { channel_id: r.channel_id, ok: false, error: TEST_ERRORS.unsupported });
    }
    expect(tested.filter((x) => x.request.type === 'webhook').map((x) => x.secret)).toEqual(results.filter((r) => list.find((c) => c.id === r.channel_id)?.type === 'webhook').map(() => LONG_SECRET));
    expect(await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ transaction }))).toBe(auditsBefore);
    // a disabled channel is not tested
    const off = await channel(email('Off', false));
    const again = await call('/api/v1/channels/test', admin, { method: 'POST' });
    expect((again.body['results'] as { channel_id: string }[]).some((r) => r.channel_id === off)).toBe(false);
  });

  it('admin only; a member limited to some environments is refused', async () => {
    expect((await call('/api/v1/channels/test', engineer, { method: 'POST' })).status).toBe(403);
    expect((await call('/api/v1/channels/test', viewer, { method: 'POST' })).status).toBe(403);
    expect(errorOf(await call('/api/v1/channels/test', limited, { method: 'POST' }))['code']).toBe('env_scope_denied');
  });

  it('a tester that throws for one channel answers TEST_ALL_FAILED for it only, and the log names the class, never the URL', async () => {
    const bad = await channel(webhook('Throws', 'throws.example.com'));
    control.throwFor = new Set(['throws.example.com']);
    logs.length = 0;
    const answer = await call('/api/v1/channels/test', owner, { method: 'POST' });
    expect(answer.status).toBe(200);
    const results = answer.body['results'] as { channel_id: string; ok: boolean; error: string | null }[];
    expect(results.find((r) => r.channel_id === bad)).toEqual({ channel_id: bad, ok: false, error: TEST_ALL_FAILED });
    expect(results.filter((r) => r.ok).length).toBeGreaterThan(0);
    const line = logs.find((l) => l.includes('alerting.channel_test_failed'));
    expect(line).toContain('TypeError');
    expect(line).toContain(bad);
    expect(logs.join('\n')).not.toContain('throws.example.com');
  });

  it('shares the slots of one test: while a test of the caller runs, a test-all of the same caller is refused (429), and the reverse', async () => {
    const hook = await channel(webhook('Slow', 'slow.example.com'));
    let open = (): void => undefined;
    control.hold = new Promise<void>((resolve) => {
      open = resolve;
    });
    const single = call(`/api/v1/channels/${hook}/test`, admin, { method: 'POST' });
    await expect.poll(() => tested.length).toBe(1);
    const refused = await call('/api/v1/channels/test', admin, { method: 'POST' });
    expect(refused.status).toBe(429);
    expect(errorOf(refused)['code']).toBe('rate_limited');
    open();
    expect((await single).status).toBe(200);
    control.hold = new Promise<void>((resolve) => {
      open = resolve;
    });
    tested.length = 0;
    const all = call('/api/v1/channels/test', admin, { method: 'POST' });
    await expect.poll(() => tested.length).toBeGreaterThan(0);
    expect((await call(`/api/v1/channels/${hook}/test`, admin, { method: 'POST' })).status).toBe(429);
    open();
    expect((await all).status).toBe(200);
  });

  it('caps the channels of one call: the first ones of the list are tested, the rest is counted as not tested', async () => {
    const list = (await call('/api/v1/channels', owner)).body as unknown as { enabled: boolean }[];
    const missing = TEST_ALL.maxChannels + 2 - list.filter((c) => c.enabled).length;
    for (let i = 0; i < missing; i += 1) await channel(email(`Extra ${String(i)}`));
    const answer = await call('/api/v1/channels/test', owner, { method: 'POST' });
    expect(answer.status).toBe(200);
    expect((answer.body['results'] as unknown[]).length).toBe(TEST_ALL.maxChannels);
    expect(answer.body['not_tested']).toBe(2);
  });
});

describe('PATCH /channels/{id}: the X8 banner row of a telegram channel (T-363)', () => {
  const ADDRESS = { chat_id: '-100900800', bot_token: { secret: BOT } };
  const telegram = (name: string, config: Record<string, unknown> = ADDRESS) => ({ type: 'telegram', name, config });
  /** A refusal as the worker's sender marks it (apps/worker notifier/telegram/state.ts). */
  const mark = (org: Company, channelId: string): Promise<unknown> =>
    db.tenant(org.orgId, (s) =>
      s.query("INSERT INTO telegram_chat_problems (org_id, channel_id, problem, since, last_seen_at) VALUES ($1, $2, 'bot_removed', now(), now())", [org.orgId, channelId]),
    );
  const marked = async (org: Company, channelId: string): Promise<boolean> =>
    (await db.tenant(org.orgId, (s) => s.query('SELECT channel_id FROM telegram_chat_problems WHERE channel_id = $1', [channelId]))).length === 1;
  const patch = (id: string, body: Record<string, unknown>): Promise<Answer> => call(`/api/v1/channels/${id}`, admin, { method: 'PATCH', body: { type: 'telegram', ...body } });
  /** A telegram channel of company B with the same address, written directly (B has no bot secret here), and its banner row. */
  const foreignMarked = async (): Promise<string> => {
    const id = uuidv7();
    await db.tenant(b.orgId, (s) =>
      s.query("INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'telegram', 'B chat', $3::jsonb)", [b.orgId, id, JSON.stringify(ADDRESS)]),
    );
    await mark(b, id);
    return id;
  };

  it('a disable deletes the row with the change; enabling again does not bring it back', async () => {
    const id = await channel(telegram('Disabled'));
    await mark(a, id);
    const off = await patch(id, { enabled: false });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body).toMatchObject({ enabled: false });
    expect(await marked(a, id)).toBe(false);
    expect((await patch(id, { enabled: true })).status).toBe(200);
    expect(await marked(a, id)).toBe(false);
  });

  it('an edit of the chat, of the topic (added, changed, removed) or of the bot deletes the row', async () => {
    const id = await channel(telegram('Moved', { ...ADDRESS, topic_id: 7 }));
    const edits: Record<string, unknown>[] = [
      { ...ADDRESS, chat_id: '-100900801', topic_id: 7 },
      { ...ADDRESS, chat_id: '-100900801', topic_id: 8 },
      { ...ADDRESS, chat_id: '-100900801' },
      { ...ADDRESS, chat_id: '-100900801', topic_id: 9 },
      { chat_id: '-100900801', topic_id: 9, bot_token: { secret: OTHER_BOT } },
      // the shared bot (delivered only to a confirmed chat, T-372; another address)
      { chat_id: '-100900801', topic_id: 9 },
    ];
    for (const config of edits) {
      await mark(a, id);
      const answer = await patch(id, { config });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(await marked(a, id), JSON.stringify(config)).toBe(false);
    }
  });

  it('a change of the name only, the same address sent again, or enabled sent as it is keeps the row', async () => {
    const id = await channel(telegram('Kept', { ...ADDRESS, topic_id: 3 }));
    await mark(a, id);
    for (const body of [{ name: 'Kept, renamed' }, { config: { ...ADDRESS, topic_id: 3 } }, { enabled: true }, { name: 'Kept again', enabled: true, config: { topic_id: 3, ...ADDRESS } }]) {
      const answer = await patch(id, body);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(await marked(a, id), JSON.stringify(body)).toBe(true);
    }
  });

  it('a refused change (a bot secret that does not exist) deletes nothing', async () => {
    const id = await channel(telegram('Refused'));
    await mark(a, id);
    const answer = await patch(id, { config: { ...ADDRESS, bot_token: { secret: 'no-such-bot' } } });
    expect(answer.status).toBe(400);
    expect(errorOf(answer)['code']).toBe('validation_failed');
    expect(await marked(a, id)).toBe(true);
  });

  it("company A's changes never touch company B's row, also for a channel with the same address; B's channel is 404 for A", async () => {
    const ofB = await foreignMarked();
    const ofA = await channel(telegram('A twin'));
    await mark(a, ofA);
    expect((await patch(ofA, { enabled: false })).status).toBe(200);
    expect(await marked(a, ofA)).toBe(false);
    expect(await marked(b, ofB)).toBe(true);
    const foreign = await patch(ofB, { enabled: false });
    expect(foreign.status).toBe(404);
    expect(await marked(b, ofB)).toBe(true);
    // the store function in A's scope, named with B's channel, deletes nothing either (org_id and RLS)
    await db.tenant(a.orgId, (s) => clearTelegramProblemOnChange(s, { type: 'telegram', config: ADDRESS }, { id: ofB, type: 'telegram', enabled: false, config: ADDRESS }));
    expect(await marked(b, ofB)).toBe(true);
  });

  it('a stored topic of null is the same address as no topic; another channel type never deletes', async () => {
    const id = await channel(telegram('Null topic'));
    await mark(a, id);
    await db.tenant(a.orgId, (s) => clearTelegramProblemOnChange(s, { type: 'telegram', config: { ...ADDRESS, topic_id: null } }, { id, type: 'telegram', enabled: true, config: ADDRESS }));
    expect(await marked(a, id)).toBe(true);
    await db.tenant(a.orgId, (s) => clearTelegramProblemOnChange(s, { type: 'telegram', config: ADDRESS }, { id, type: 'telegram', enabled: true, config: { ...ADDRESS, bot_token: null } }));
    expect(await marked(a, id)).toBe(false);
    expect(telegramProblemStale({ type: 'webhook', config: {} }, { type: 'webhook', enabled: false, config: { url: 'https://x.example.com' } })).toBe(false);
  });

  it('the address is read as the sender reads it; a config it cannot use counts as changed', () => {
    const same = telegramAddressOf(ADDRESS);
    expect(same).not.toBeNull();
    expect(telegramAddressOf({ ...ADDRESS, topic_id: null, extra: 1 })).toBe(same);
    expect(telegramAddressOf({ chat_id: '-100900800', bot_token: null })).not.toBe(same);
    expect(telegramAddressOf({ ...ADDRESS, topic_id: 1 })).not.toBe(telegramAddressOf({ ...ADDRESS, topic_id: 2 }));
    for (const bad of [null, [], 'x', {}, { chat_id: 5 }, { ...ADDRESS, topic_id: 1.5 }, { ...ADDRESS, topic_id: '1' }, { ...ADDRESS, bot_token: 'tg-bot' }, { ...ADDRESS, bot_token: { secret: 1 } }]) {
      expect(telegramAddressOf(bad), JSON.stringify(bad)).toBeNull();
    }
    const enabled = { type: 'telegram', enabled: true };
    expect(telegramProblemStale({ type: 'telegram', config: ADDRESS }, { ...enabled, config: { ...ADDRESS } })).toBe(false);
    expect(telegramProblemStale({ type: 'telegram', config: { chat_id: 1 } }, { ...enabled, config: { chat_id: 1 } })).toBe(true);
    expect(telegramProblemStale({ type: 'telegram', config: ADDRESS }, { ...enabled, config: { chat_id: 1 } })).toBe(true);
    expect(telegramProblemStale({ type: 'telegram', config: ADDRESS }, { ...enabled, enabled: false, config: ADDRESS })).toBe(true);
  });
});
