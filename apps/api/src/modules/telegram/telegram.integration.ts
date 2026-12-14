// The Telegram webhook against the real database of a slot: the secret header (401 without it or with a wrong one), a forged button
// that changes nothing, a valid «Беру» that acks as the linked person (event source telegram, audit), a repeat, a personal button of
// somebody else, a Telegram account that is not linked, and a role that may not ack. The X8 banner route (T-300) reads telegram_chat_problems
// and the queued Telegram deliveries of each channel, of the caller's company only, and leaves out a disabled channel (T-363).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Global, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, itModule, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import { signCallback } from './callback.ts';
import { telegramModule } from './module.ts';
import { SECRET_HEADER, webhookSecretFor } from './secret.ts';

const SECRET = 'dz_tg_integration_0123456789abcdefghijABCDEF';
const KEYS = [Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 13 + 5) % 256))];
const FORGER = [Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 17 + 9) % 256))];
const MIN = 60_000;
const T = Math.floor(Date.now() / MIN) * MIN - 30 * MIN;

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let logs: string[];
let a: Company;
let b: Company;
let owner: Person;
let engineer: Person;
let twin: Person;
let viewer: Person;
let outsider: Person;
let serviceId: string;
const TG = { engineer: 7001, viewer: 7002, stranger: 7003, outsider: 7004, twins: 7005 };
/** The channel of a company bot (INTERIM Q-11): the webhook path names it, its secret is derived from the master. */
const COMPANY_BOT = uuidv7();

/** Realtime events as published after COMMIT (the ws module's REALTIME, replaced by a spy that keeps them). */
const published: { type: string; incidentId: unknown }[] = [];
const spy: Realtime = {
  publish: (hook, _scope, event) => hook.afterCommit(() => void published.push({ type: event.type, incidentId: (event.data as Record<string, unknown>)['incident_id'] })),
  withCommit: () => Promise.reject(new Error('not used')),
  publishCommitted: () => undefined,
  accessChanged: () => undefined,
  sessionEnded: () => undefined,
};

@Global()
@Module({ providers: [{ provide: REALTIME, useValue: spy }], exports: [REALTIME] })
class RealtimeSpy {}

const q = (sql: string, values: unknown[] = []) => db.tenant(a.orgId, async ({ query }) => query(sql, values));

async function link(person: Person, telegramId: number): Promise<void> {
  await db.user(person.userId, ({ query }) =>
    query(`INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'telegram', $3, now())`, [person.userId, uuidv7(), String(telegramId)]),
  );
}

async function newIncident(): Promise<string> {
  const id = uuidv7();
  await q(
    `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
       escalate_at, last_step_at, last_notified_at, escalation_level, escalation_policy_snapshot, opened_round_at)
     VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', 'triggered',
       'gateway', $6, $7, $6, $6, 0, $8::jsonb, $6)`,
    [a.orgId, id, a.envId, uuidv7(), serviceId, new Date(T), new Date(T + 5 * MIN), JSON.stringify({ policyId: 'p', version: 1, repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 5, targets: [] }] })],
  );
  return id;
}

interface Press {
  readonly data: string;
  readonly from: number;
  readonly chat?: { id: number; type: string };
}

async function post(
  press: Press | null,
  headers: Record<string, string> = { [SECRET_HEADER]: SECRET },
  bot = 'shared',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const update = { update_id: Math.floor(Math.random() * 1e9), ...(press === null ? {} : {
    callback_query: { id: randomUUID().slice(0, 20), from: { id: press.from, is_bot: false, language_code: 'ru' }, message: { message_id: 1, chat: press.chat ?? { id: -100500, type: 'supergroup' } }, data: press.data },
  }) };
  const response = await fetch(`${base}/api/v1/telegram/webhook/${bot}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(update) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

const state = async (id: string) => {
  const [row] = await q('SELECT status, acked_by FROM incidents WHERE id = $1', [id]);
  const events = await q("SELECT actor_id, data FROM incident_events WHERE incident_id = $1 AND type = 'acked'", [id]);
  const audit = await q("SELECT actor_type, actor_id, source, diff FROM audit_log WHERE object_id = $1 AND action = 'incidents.ack' ORDER BY at, id", [id]);
  return { status: row?.['status'], ackedBy: row?.['acked_by'] ?? null, events, audit };
};

const chatButton = (incidentId: string, keys = KEYS) => signCallback(keys, { kind: 'chat', orgId: a.orgId, incidentId }, null);
const eventsOf = (id: string) => published.filter((event) => event.incidentId === id).map((event) => event.type);

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  engineer = await createPerson(db);
  twin = await createPerson(db);
  viewer = await createPerson(db);
  outsider = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, outsider);
  await addMember(db, a, engineer, 'engineer');
  await addMember(db, a, twin, 'engineer');
  await addMember(db, a, viewer, 'viewer');
  await link(engineer, TG.engineer);
  await link(viewer, TG.viewer);
  // the owner of company B only, with a verified contact: a stranger to company A
  await link(outsider, TG.outsider);
  // one Telegram account on two accounts of company A
  await link(owner, TG.twins);
  await link(twin, TG.twins);
  serviceId = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Service.create({ orgId, name: 'api', type: 'http' }, { transaction })).id);
  logs = [];
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger((_level, line) => logs.push(line)),
    // itModule: the header authenticator (x-test-user) of the banner route
    modules: [itModule, { name: 'realtime-spy', module: RealtimeSpy }, telegramModule(() => ({ webhookSecret: SECRET, callbackKeys: KEYS }))],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('Telegram webhook', () => {
  it('without the secret header, or with a wrong one, is 401 and changes nothing', async () => {
    const id = await newIncident();
    const press = { data: chatButton(id), from: TG.engineer };
    for (const headers of [{}, { [SECRET_HEADER]: `${SECRET}x` }, { [SECRET_HEADER]: SECRET.slice(1) }]) {
      const answer = await post(press, headers);
      expect(answer.status).toBe(401);
      expect(answer.body).toMatchObject({ error: { code: 'unauthenticated' } });
    }
    expect(await state(id)).toMatchObject({ status: 'triggered', ackedBy: null, events: [], audit: [] });
  });

  it('a forged button (another key, another incident in the data) does nothing', async () => {
    const id = await newIncident();
    const forged = await post({ data: chatButton(id, FORGER), from: TG.engineer });
    expect(forged).toMatchObject({ status: 200, body: { method: 'answerCallbackQuery', text: 'Кнопка недействительна', show_alert: true } });
    const garbage = await post({ data: 'x'.repeat(60), from: TG.engineer });
    expect(garbage.body).toMatchObject({ text: 'Кнопка недействительна' });
    expect(await state(id)).toMatchObject({ status: 'triggered', ackedBy: null, events: [], audit: [] });
  });

  it('a valid «Беру» acks as the linked person: event source telegram, audit entry; a repeat changes nothing', async () => {
    const id = await newIncident();
    const answer = await post({ data: chatButton(id), from: TG.engineer });
    expect(answer).toMatchObject({ status: 200, body: { method: 'answerCallbackQuery', text: 'Принято: инцидент ваш', show_alert: false } });
    const after = await state(id);
    expect(after).toMatchObject({ status: 'acknowledged', ackedBy: engineer.userId });
    expect(after.events).toHaveLength(1);
    expect(after.events[0]).toMatchObject({ actor_id: engineer.userId, data: { source: 'telegram' } });
    expect(after.audit).toHaveLength(1);
    // T-152: the person is the actor, the source is telegram (Q-62 answer 5)
    expect(after.audit[0]).toMatchObject({ actor_type: 'user', actor_id: engineer.userId, source: 'telegram' });
    expect(JSON.stringify(after.audit[0]?.['diff'])).toContain('telegram');
    expect(eventsOf(id)).toEqual(['incident.acked']);
    const again = await post({ data: chatButton(id), from: TG.engineer });
    expect(again.body).toMatchObject({ text: 'Инцидент уже взят' });
    const repeated = await state(id);
    expect(repeated.events).toHaveLength(1);
    // the repeat is audited as the web ack's repeat, and publishes no realtime event
    expect(repeated.audit).toHaveLength(2);
    expect(repeated.audit.map((row) => [row['actor_type'], row['actor_id'], row['source']])).toEqual([
      ['user', engineer.userId, 'telegram'],
      ['user', engineer.userId, 'telegram'],
    ]);
    expect(repeated.audit.map((row) => JSON.stringify(row['diff'])).filter((diff) => diff.includes('already_applied'))).toHaveLength(1);
    expect(eventsOf(id)).toEqual(['incident.acked']);
  });

  it('a member of another company only, with a verified telegram contact, is not linked here: nothing changes, no audit', async () => {
    // the control: in company B the contact is there and verified
    const inB = await db.tenant(b.orgId, ({ query }) => query("SELECT 1 FROM user_contacts WHERE type = 'telegram' AND value = $1 AND verified_at IS NOT NULL", [String(TG.outsider)]));
    expect(inB).toHaveLength(1);
    const id = await newIncident();
    const answer = await post({ data: chatButton(id), from: TG.outsider });
    expect(answer.body).toMatchObject({ text: expect.stringContaining('не подключён') as unknown });
    expect(await state(id)).toMatchObject({ status: 'triggered', ackedBy: null, events: [], audit: [] });
    expect(eventsOf(id)).toEqual([]);
  });

  it('one Telegram account linked to two members of the company: ambiguous, nothing changes', async () => {
    const id = await newIncident();
    const answer = await post({ data: chatButton(id), from: TG.twins });
    expect(answer.body).toMatchObject({ text: 'Этот Telegram подключён к нескольким аккаунтам Dozor' });
    expect(await state(id)).toMatchObject({ status: 'triggered', ackedBy: null, events: [], audit: [] });
  });

  it('INTERIM Q-11, company bot path /webhook/<channel id>: only its derived secret opens it, and its button acks', async () => {
    const id = await newIncident();
    const derived = webhookSecretFor(SECRET, COMPANY_BOT);
    const press = { data: chatButton(id), from: TG.engineer };
    // the master secret does not open a company bot's path, the company bot's secret does not open the shared one
    expect((await post(press, { [SECRET_HEADER]: SECRET }, COMPANY_BOT)).status).toBe(401);
    expect((await post(press, { [SECRET_HEADER]: derived }, 'shared')).status).toBe(401);
    expect((await post(press, { [SECRET_HEADER]: webhookSecretFor(SECRET, uuidv7()) }, COMPANY_BOT)).status).toBe(401);
    expect(await state(id)).toMatchObject({ status: 'triggered', audit: [] });
    const answer = await post(press, { [SECRET_HEADER]: derived }, COMPANY_BOT);
    expect(answer).toMatchObject({ status: 200, body: { text: 'Принято: инцидент ваш' } });
    expect(await state(id)).toMatchObject({ status: 'acknowledged', ackedBy: engineer.userId });
    expect(eventsOf(id)).toEqual(['incident.acked']);
  });

  it('a personal button acks only as its person, only in that private chat', async () => {
    const id = await newIncident();
    const mine = signCallback(KEYS, { kind: 'personal', orgId: a.orgId, incidentId: id }, owner.userId);
    // bound to the owner, pressed by the engineer in the engineer's private chat
    const other = await post({ data: mine, from: TG.engineer, chat: { id: TG.engineer, type: 'private' } });
    expect(other.body).toMatchObject({ text: 'Кнопка недействительна' });
    const own = signCallback(KEYS, { kind: 'personal', orgId: a.orgId, incidentId: id }, engineer.userId);
    // the right button in a group: refused (a personal button belongs to the private chat)
    expect((await post({ data: own, from: TG.engineer })).body).toMatchObject({ text: 'Кнопка недействительна' });
    expect((await state(id)).status).toBe('triggered');
    expect((await post({ data: own, from: TG.engineer, chat: { id: TG.engineer, type: 'private' } })).body).toMatchObject({ text: 'Принято: инцидент ваш' });
    expect(await state(id)).toMatchObject({ status: 'acknowledged', ackedBy: engineer.userId });
  });

  it('a Telegram account that is not linked, and a viewer, cannot ack', async () => {
    const id = await newIncident();
    expect((await post({ data: chatButton(id), from: TG.stranger })).body).toMatchObject({ text: expect.stringContaining('не подключён') as unknown });
    expect((await post({ data: chatButton(id), from: TG.viewer })).body).toMatchObject({ text: 'Ваша роль не позволяет взять этот инцидент' });
    expect(await state(id)).toMatchObject({ status: 'triggered', ackedBy: null, events: [], audit: [] });
  });

  it('other updates are answered 200 with nothing to do; the logs hold no secret', async () => {
    expect(await post(null)).toEqual({ status: 200, body: {} });
    expect(logs.join('\n')).not.toContain(SECRET);
  });
});

describe('GET /api/v1/telegram/problems (X8 banner, T-300)', () => {
  const get = async (who: Person | null, org: Company = a): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers: Record<string, string> = { 'x-dozor-org': org.orgId, ...(who === null ? {} : { 'x-test-user': who.userId }) };
    const response = await fetch(`${base}/api/v1/telegram/problems`, { headers });
    const text = await response.text();
    return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
  };
  const channel = async (company: Company, name: string): Promise<string> => {
    const id = uuidv7();
    await db.tenant(company.orgId, ({ query }) =>
      query(`INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'telegram', $3, $4)`, [
        company.orgId,
        id,
        name,
        JSON.stringify({ chat_id: '-100900800', bot_token: { secret: 'telegram-bot-token' } }),
      ]),
    );
    return id;
  };
  const problem = (company: Company, channelId: string, kind: string, sinceMs: number): Promise<unknown> =>
    db.tenant(company.orgId, ({ query }) =>
      query('INSERT INTO telegram_chat_problems (org_id, channel_id, problem, since, last_seen_at) VALUES ($1, $2, $3, $4, $4)', [
        company.orgId,
        channelId,
        kind,
        new Date(sinceMs),
      ]),
    );
  /** A pending telegram delivery of the channel, as the fan-out writes it (only what the banner reads matters here). */
  const queued = (company: Company, channelId: string, payload: Record<string, unknown> = {}, dueAt: Date | null = null): Promise<unknown> =>
    db.tenant(company.orgId, ({ query }) =>
      query(`INSERT INTO outbox (org_id, kind, payload, due_at) VALUES ($1, 'notify', $2, $3)`, [
        company.orgId,
        JSON.stringify({ v: 1, source: 'delivery', channel: 'telegram', target: { type: 'channel', channelId }, ...payload }),
        dueAt,
      ]),
    );

  it('answers from the table: each refusing chat of the company, oldest first, with its queued deliveries and the minutes left', async () => {
    expect((await get(engineer)).body).toEqual({ items: [] });
    const now = Date.now();
    const removed = await channel(a, 'Дежурные');
    const silent = await channel(a, 'Релизы');
    const fine = await channel(a, 'Без проблем');
    await problem(a, removed, 'bot_removed', now - 20 * MIN);
    await problem(a, silent, 'topic_not_found', now - 5 * MIN);
    await queued(a, removed);
    await queued(a, removed, {}, new Date(now + 10 * MIN));
    // not counted: another channel, another channel kind, another source, another kind of row
    await queued(a, fine);
    await queued(a, removed, { channel: 'email' });
    await queued(a, removed, { source: 'notice' });
    await db.tenant(a.orgId, ({ query }) =>
      query(`INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'webhook', $2)`, [
        a.orgId,
        JSON.stringify({ v: 1, source: 'delivery', channel: 'telegram', target: { type: 'channel', channelId: removed } }),
      ]),
    );
    const answer = await get(engineer);
    expect(answer.status).toBe(200);
    const items = answer.body['items'] as Record<string, unknown>[];
    expect(items.map((item) => [item['channel_id'], item['name'], item['problem'], item['queued']])).toEqual([
      [removed, 'Дежурные', 'bot_removed', 2],
      [silent, 'Релизы', 'topic_not_found', 0],
    ]);
    expect(items[0]?.['since']).toBe(new Date(now - 20 * MIN).toISOString());
    // the oldest queued delivery was created just now: 60 minutes left at most, at least 59 (the clock moved on)
    expect(items[0]?.['expires_in_min']).toBeGreaterThanOrEqual(59);
    expect(items[0]?.['expires_in_min']).toBeLessThanOrEqual(60);
    expect(items[1]?.['expires_in_min']).toBeNull();
    // a viewer sees the banner too; no session is 401; a member of another company is refused and sees nothing of A
    expect((await get(viewer)).status).toBe(200);
    expect((await get(null)).status).toBe(401);
    const stranger = await get(outsider);
    expect(stranger.status).not.toBe(200);
    expect(JSON.stringify(stranger.body)).not.toContain(removed);
  });

  it('shows the rows of the caller\'s company only, and a deleted channel takes its banner with it', async () => {
    const ofB = await channel(b, 'Чат компании B');
    await problem(b, ofB, 'no_rights', Date.now());
    const inB = await get(outsider, b);
    expect((inB.body['items'] as Record<string, unknown>[]).map((item) => item['channel_id'])).toEqual([ofB]);
    const inA = await get(engineer);
    expect(JSON.stringify(inA.body)).not.toContain(ofB);
    await db.tenant(b.orgId, ({ query }) => query('DELETE FROM notification_channels WHERE id = $1', [ofB]));
    expect((await get(outsider, b)).body).toEqual({ items: [] });
  });

  it('T-363: a disabled channel shows no banner item, even with its row still there; enabled again, it shows', async () => {
    const off = await channel(b, 'Выключен');
    const on = await channel(b, 'Включён');
    await problem(b, off, 'bot_removed', Date.now() - 2 * MIN);
    await problem(b, on, 'no_rights', Date.now() - MIN);
    const setEnabled = (enabled: boolean) => db.tenant(b.orgId, ({ query }) => query('UPDATE notification_channels SET enabled = $2 WHERE id = $1', [off, enabled]));
    await setEnabled(false);
    const ids = async (): Promise<unknown[]> => ((await get(outsider, b)).body['items'] as Record<string, unknown>[]).map((item) => item['channel_id']);
    expect(await ids()).toEqual([on]);
    // the row is kept (a refusal the worker marks again after the PATCH deleted it lands here too): only the read leaves it out
    expect(await db.tenant(b.orgId, ({ query }) => query('SELECT 1 FROM telegram_chat_problems WHERE channel_id = $1', [off]))).toHaveLength(1);
    await setEnabled(true);
    expect(await ids()).toEqual([off, on]);
  });
});
