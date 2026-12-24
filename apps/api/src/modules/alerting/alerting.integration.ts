// The alerting module against the real database of a slot (tables of T-022): channels with their secret references, the channel test,
// the routes matrix, templates and personal rules; RLS between companies, the roles of the contract, a member limited to some
// environments, audit rows. The tester and the Telegram registrar are stand-ins (no network); the secrets come from the secrets module.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:http';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { defaultTemplate } from '@dozor/core/notify';
import { parseKeyring } from '@dozor/crypto/keyring';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { DATABASE_PACKAGE, url } from '../../../test/slots.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as secretsModule } from '../secrets/module.ts';
import type { MailMessage } from '@dozor/mailer/mailer';
import type { SmtpTransport } from '../mail/mailer.ts';
import {
  type ChannelTester,
  memberSignInAddresses,
  ProductionChannelTester,
  PUSH_TEST,
  pushTestPayload,
  queuePushTest,
  TEST_ERRORS,
  type TestRequest,
} from './channel-test.ts';
import { alertingModule } from './module.ts';
import { channelsNamingSecret, webhookChannelsSigningWith } from './store.ts';
import { webhookAllowed } from '../telegram/secret.ts';
import { HttpTelegramBots, TELEGRAM_TEST_TEXT } from './telegram.ts';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers['x-test-user'];
    return Promise.resolve(typeof user === 'string' ? { kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' } : null);
  }
}
/** An API token of company A (`x-test-token`): the channel routes take a person only (USER), so a token is never even asked. */
@Injectable()
class TokenAuthenticator implements Authenticator {
  readonly kind = 'api_token' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const token = request.headers['x-test-token'];
    return Promise.resolve(typeof token === 'string' ? { kind: 'token', tokenId: token, orgId: a.orgId, scopes: ['incidents:read', 'checks:write'], envScope: null } : null);
  }
}
@Module({ providers: [HeaderAuthenticator, TokenAuthenticator], exports: [HeaderAuthenticator, TokenAuthenticator] })
class AuthModule {}

const tests: { request: TestRequest; secret: string | null }[] = [];
/** The mail the real tester sent (T-333), through a recording transport. */
const mailed: MailMessage[] = [];
/** The real tester for telegram and email (T-333): Telegram is the fake below, the mailer a recorder; built once the fake listens. */
let real: ProductionChannelTester | null = null;
const tester: ChannelTester = {
  test: (request, signal) => {
    tests.push({ request, secret: request.type === 'webhook' && request.secret !== null ? request.secret.expose() : null });
    if (request.type === 'webhook' || real === null) return Promise.resolve({ ok: true, error: null });
    return real.test(request, signal);
  },
};
/** A fake Bot API: every setWebhook it receives, by path and JSON body. */
/** The keyring of the API: also the secrets of company bots' webhooks (T-301). */
const KEYRING = parseKeyring(KEY);
/** TELEGRAM_WEBHOOK_SECRET of the shared bot: since T-301 it opens no company bot's path. */
const MASTER = 'it-master-0123456789-abcdefghijklmnopqrstuvwxyz';
const PUBLIC = 'https://dozor.example.com';
/**
 * `seenChatId`: the chat id of the channel as ANOTHER connection reads it while setWebhook is being answered (null: no row). A request
 * that registered before its COMMIT would show no row (create) or the chat id before the change (PATCH).
 */
const registered: { path: string; body: Record<string, unknown>; seenChatId: string | null }[] = [];
/** Every sendMessage of a test (T-333), by path and body; `sendAnswer` is what the fake answers to it. */
const messages: { path: string; body: Record<string, unknown> }[] = [];
let sendAnswer: { status: number; body: string } = { status: 200, body: '{"ok":true,"result":{}}' };
const TELEGRAM_OK = { status: 200, body: '{"ok":true,"result":true}' };
/** What the fake answers: ok, a refusal of the token (401, as the Bot API does) or a failure of its own (502). */
let telegramAnswer: { status: number; body: string } = TELEGRAM_OK;
async function chatIdNow(url: unknown): Promise<string | null> {
  const id = typeof url === 'string' ? url.slice(url.lastIndexOf('/') + 1) : '';
  const [row] = await db.tenant(a.orgId, (s) => s.query("SELECT config->>'chat_id' AS chat_id FROM notification_channels WHERE id = $1", [id]));
  const chatId: unknown = row?.['chat_id'];
  return typeof chatId === 'string' ? chatId : null;
}
const fakeTelegram: Server = createServer((request, response) => {
  let text = '';
  request.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
  request.on('end', () => {
    const body = JSON.parse(text) as Record<string, unknown>;
    if ((request.url ?? '').endsWith('/sendMessage')) {
      messages.push({ path: request.url ?? '', body });
      response.writeHead(sendAnswer.status, { 'content-type': 'application/json' }).end(sendAnswer.body);
      return;
    }
    const answer = telegramAnswer;
    void chatIdNow(body['url'])
      .catch(() => null)
      .then((seenChatId) => {
        registered.push({ path: request.url ?? '', body, seenChatId });
        response.writeHead(answer.status, { 'content-type': 'application/json' }).end(answer.body);
      });
  });
});
let telegram: HttpTelegramBots;

let db: ApiDatabase;
let app: INestApplication;
let base = '';
let owner: Person;
let viewer: Person;
let limited: Person;
let admin: Person;
let engineer: Person;
let a: Company;
let b: Company;
let bOwner: Person;
const logs: string[] = [];
const LONG_SECRET = 'whsec-0123456789abcdef-long-enough';
const BOT_TOKEN = '123456:ABCdefGhIJKlmnoPQRstuVWXyz0123456';

async function call(
  path: string,
  user: Person | { readonly token: string },
  init: { method?: string; body?: unknown; org?: string; key?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { ...('token' in user ? { 'x-test-token': user.token } : { 'x-test-user': user.userId }), 'x-dozor-org': init.org ?? a.orgId };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.method === 'POST') headers['idempotency-key'] = init.key ?? randomUUID();
  const response = await fetch(`${base}${path}`, { method: init.method ?? 'GET', headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}
const errorOf = (answer: { body: Record<string, unknown> }): Record<string, unknown> => answer.body['error'] as Record<string, unknown>;

async function secret(name: string, type: string, value: string, org = a, who = owner): Promise<string> {
  const created = await call('/api/v1/secrets', who, { method: 'POST', org: org.orgId, body: { name, type, values: [{ env_id: null, value }] } });
  expect(created.status).toBe(201);
  return created.body['id'] as string;
}
const audits = (objectType: string): Promise<number> => db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectType }, transaction }));

beforeAll(async () => {
  await new Promise<void>((resolve) => fakeTelegram.listen(0, '127.0.0.1', resolve));
  const address = fakeTelegram.address();
  if (address === null || typeof address === 'string') throw new Error('fake Telegram has no port');
  telegram = new HttpTelegramBots({ keyring: KEYRING, publicOrigin: PUBLIC, apiOrigin: `http://127.0.0.1:${String(address.port)}` });
  const mail: SmtpTransport = {
    domain: 'notify.example.test',
    mailer: {
      send: (message) => {
        mailed.push(message);
        return Promise.resolve({ status: 'sent', messageId: message.messageId, kind: message.kind });
      },
    },
  };
  real = new ProductionChannelTester({ env: {}, telegram: { apiOrigin: `http://127.0.0.1:${String(address.port)}` } }, { transport: mail });
  db = appDatabase();
  owner = await createPerson(db);
  [viewer, limited, bOwner, admin, engineer] = await Promise.all([createPerson(db), createPerson(db), createPerson(db), createPerson(db), createPerson(db)]);
  a = await createCompany(db, owner);
  b = await createCompany(db, bOwner);
  await addMember(db, a, viewer, 'viewer');
  await addMember(db, a, limited, 'admin', [a.envId]);
  await addMember(db, a, admin, 'admin');
  await addMember(db, a, engineer, 'engineer');
  app = await createApi({
    database: db,
    keyring: KEYRING,
    logger: createLogger((_level, line) => logs.push(line)),
    modules: [{ name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator, TokenAuthenticator] }, secretsModule, { name: 'alerting', module: alertingModule({ tester, telegram }) }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  await secret('hook-key', 'token', LONG_SECRET);
  await secret('short-key', 'token', 'short');
  await secret('bot', 'token', BOT_TOKEN);
});

afterAll(async () => {
  await app.close();
  await db.close();
  await new Promise<void>((resolve) => fakeTelegram.close(() => resolve()));
});

describe('channels', () => {
  let hookId = '';

  it('an admin creates a webhook that signs with a usable secret; the answer, the row, the audit entry; another company sees nothing', async () => {
    const created = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'webhook', name: 'Hooks', config: { url: 'https://hooks.example.com/x', hmac_secret: { secret: 'hook-key' } } } });
    expect(created.status).toBe(201);
    hookId = created.body['id'] as string;
    expect(created.body).toMatchObject({ type: 'webhook', name: 'Hooks', enabled: true, config: { url: 'https://hooks.example.com/x', hmac_secret: { secret: 'hook-key' } } });
    expect(await audits('notification_channel')).toBe(1);
    const list = await call('/api/v1/channels', owner);
    expect(list.status).toBe(200);
    expect((list.body as unknown as unknown[]).length).toBe(1);
    expect(await db.tenant(b.orgId, (s) => s.query('SELECT id FROM notification_channels'))).toEqual([]);
    // the count the secrets module needs (usage.ts webhookUses, T-033)
    expect(await db.tenant(a.orgId, (s) => webhookChannelsSigningWith(s, 'hook-key'))).toBe(1);
    expect(await db.tenant(a.orgId, (s) => webhookChannelsSigningWith(s, 'short-key'))).toBe(0);
    // no value of a secret and no URL in the audit log
    const diff = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findOne({ where: { objectId: hookId }, transaction }));
    expect(JSON.stringify(diff?.diff)).not.toContain('hooks.example.com');
    expect(JSON.stringify(diff?.diff)).not.toContain(LONG_SECRET);
  });

  it('a secret too short to sign (webhookSecretProblem), a missing one or a CA are refused with the field; nothing is written', async () => {
    const short = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'webhook', name: 'Bad', config: { url: 'https://x.example.com', hmac_secret: { secret: 'short-key' } } } });
    expect(short.status).toBe(400);
    expect(errorOf(short)).toMatchObject({ code: 'validation_failed', field: 'body.config.hmac_secret.secret' });
    expect(JSON.stringify(short.body)).not.toContain('short"');
    const missing = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'webhook', name: 'Bad', config: { url: 'https://x.example.com', hmac_secret: { secret: 'nope' } } } });
    expect(errorOf(missing)).toMatchObject({ code: 'validation_failed', field: 'body.config.hmac_secret.secret' });
    expect(await db.tenant(a.orgId, (s) => s.query('SELECT id FROM notification_channels'))).toHaveLength(1);
  });

  it('a change keeps the type; a config sent is checked again; a name alone does not need the secrets', async () => {
    const retype = await call(`/api/v1/channels/${hookId}`, owner, { method: 'PATCH', body: { type: 'email', config: { addresses: ['ops@example.com'] } } });
    expect(errorOf(retype)).toMatchObject({ code: 'validation_failed', field: 'body.type' });
    const bad = await call(`/api/v1/channels/${hookId}`, owner, { method: 'PATCH', body: { type: 'webhook', config: { url: 'https://y.example.com', hmac_secret: { secret: 'short-key' } } } });
    expect(bad.status).toBe(400);
    const renamed = await call(`/api/v1/channels/${hookId}`, owner, { method: 'PATCH', body: { type: 'webhook', name: 'Renamed', enabled: false } });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ name: 'Renamed', enabled: false, config: { hmac_secret: { secret: 'hook-key' } } });
    const missing = await call(`/api/v1/channels/${randomUUID()}`, owner, { method: 'PATCH', body: { type: 'webhook', name: 'x' } });
    expect(missing.status).toBe(404);
  });

  it('roles: a viewer reads and cannot change; a member limited to some environments gets nothing (company-wide)', async () => {
    expect((await call('/api/v1/channels', viewer)).status).toBe(200);
    const byViewer = await call('/api/v1/channels', viewer, { method: 'POST', body: { type: 'email', name: 'Mail', config: { addresses: ['a@example.com'] } } });
    expect(byViewer.status).toBe(403);
    const byLimited = await call('/api/v1/channels', limited);
    expect(errorOf(byLimited)['code']).toBe('env_scope_denied');
  });

  it('a webhook URL is a bearer credential: owner and admin read it whole, an engineer and a viewer read scheme and host only', async () => {
    const urlOf = (list: { body: Record<string, unknown> }): unknown => {
      const row = (list.body as unknown as { id: string; config: { url?: string } }[]).find((c) => c.id === hookId);
      return row?.config.url;
    };
    expect(urlOf(await call('/api/v1/channels', owner))).toBe('https://hooks.example.com/x');
    expect(urlOf(await call('/api/v1/channels', admin))).toBe('https://hooks.example.com/x');
    for (const person of [engineer, viewer]) {
      const list = await call('/api/v1/channels', person);
      expect(list.status).toBe(200);
      expect(urlOf(list)).toBe('https://hooks.example.com/…');
      expect(JSON.stringify(list.body)).not.toContain('/x"');
    }
    // the answer of a change goes by the same rule: an admin gets it whole, and the secret reference is still a name
    const patched = await call(`/api/v1/channels/${hookId}`, admin, { method: 'PATCH', body: { type: 'webhook', config: { url: 'https://hooks.example.com/y', hmac_secret: { secret: 'hook-key' } } } });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ config: { url: 'https://hooks.example.com/y' } });
    expect(urlOf(await call('/api/v1/channels', viewer))).toBe('https://hooks.example.com/…');
    const byEngineer = await call(`/api/v1/channels/${hookId}`, engineer, { method: 'PATCH', body: { type: 'webhook', name: 'x' } });
    expect(byEngineer.status).toBe(403);
    expect(JSON.stringify(byEngineer.body)).not.toContain('hooks.example.com/y');
    // the audit log never holds the URL, whoever changed
    const rows = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { objectId: hookId }, transaction }));
    expect(JSON.stringify(rows.map((r) => r.diff))).not.toContain('hooks.example.com');
    await call(`/api/v1/channels/${hookId}`, owner, { method: 'PATCH', body: { type: 'webhook', config: { url: 'https://hooks.example.com/x', hmac_secret: { secret: 'hook-key' } } } });
  });

  it('an API token of the company never reads a webhook URL: the channel routes take a person only (401), nothing of the config shown', async () => {
    const token = { token: randomUUID() };
    for (const [path, init] of [
      ['/api/v1/channels', {}],
      [`/api/v1/channels/${hookId}`, { method: 'PATCH', body: { type: 'webhook', name: 'By token' } }],
      ['/api/v1/channels', { method: 'POST', body: { type: 'webhook', name: 'By token', config: { url: 'https://hooks.example.com/by-token' } } }],
    ] as const) {
      const answer = await call(path, token, init);
      // USER auth of the contract: a token is never asked; were a token ever let in, revealsUrls(null) would still mask (unit test)
      expect(answer.status).toBe(401);
      expect(JSON.stringify(answer.body)).not.toContain('hooks.example.com');
    }
    expect(await db.tenant(a.orgId, (s) => s.query("SELECT id FROM notification_channels WHERE name = 'By token'"))).toEqual([]);
  });

  it('an Idempotency-Key replay runs after the role check: an admin demoted to engineer replays nothing and never reads the whole URL', async () => {
    const demoted = await createPerson(db);
    await addMember(db, a, demoted, 'admin');
    const key = randomUUID();
    const body = { type: 'webhook', name: 'Demoted', config: { url: 'https://hooks.example.com/demoted-token' } };
    const created = await call('/api/v1/channels', demoted, { method: 'POST', body, key });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ config: { url: 'https://hooks.example.com/demoted-token' } });
    // the stored answer is replayed (same id, nothing new) while the caller may still manage channels
    const replayed = await call('/api/v1/channels', demoted, { method: 'POST', body, key });
    expect(replayed).toEqual(created);
    await db.tenant(a.orgId, ({ models, transaction }) => models.Membership.update({ role: 'engineer' }, { where: { userId: demoted.userId }, transaction }));
    const afterDemotion = await call('/api/v1/channels', demoted, { method: 'POST', body, key });
    expect(afterDemotion.status).toBe(403);
    expect(JSON.stringify(afterDemotion.body)).not.toContain('demoted-token');
    const list = await call('/api/v1/channels', demoted);
    expect(JSON.stringify(list.body)).not.toContain('demoted-token');
    expect(JSON.stringify(list.body)).toContain('https://hooks.example.com/…');
    expect(await db.tenant(a.orgId, (s) => s.query("SELECT id FROM notification_channels WHERE name = 'Demoted'"))).toHaveLength(1);
    await call(`/api/v1/channels/${created.body['id'] as string}`, owner, { method: 'DELETE' });
  });

  it('a bot token that is not of the BotFather form is refused on create and on change, with the field; nothing is saved', async () => {
    await secret('bad-bot', 'token', 'not-a-bot-token');
    const before = await db.tenant(a.orgId, (s) => s.query('SELECT id FROM notification_channels'));
    const created = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'telegram', name: 'Bad bot', config: { chat_id: '-100400', bot_token: { secret: 'bad-bot' } } } });
    expect(created.status).toBe(400);
    expect(errorOf(created)).toMatchObject({ code: 'validation_failed', field: 'body.config.bot_token.secret' });
    expect(JSON.stringify(created.body)).not.toContain('not-a-bot-token');
    expect(await db.tenant(a.orgId, (s) => s.query('SELECT id FROM notification_channels'))).toHaveLength(before.length);
    const good = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'telegram', name: 'Good bot', config: { chat_id: '-100401', bot_token: { secret: 'bot' } } } });
    expect(good.status).toBe(201);
    const patched = await call(`/api/v1/channels/${good.body['id'] as string}`, owner, { method: 'PATCH', body: { type: 'telegram', config: { chat_id: '-100401', bot_token: { secret: 'bad-bot' } } } });
    expect(patched.status).toBe(400);
    expect(errorOf(patched)).toMatchObject({ code: 'validation_failed', field: 'body.config.bot_token.secret' });
    const kept = await call('/api/v1/channels', owner);
    expect((kept.body as unknown as { id: string; config: { bot_token: { secret: string } } }[]).find((c) => c.id === good.body['id'])?.config.bot_token).toEqual({ secret: 'bot' });
  });

  it('the secret of a company bot is in use (T-370): the secrets API refuses delete, rename, retype and a non-token value, naming the channel', async () => {
    const secretId = await secret('bot-in-use', 'token', BOT_TOKEN);
    const created = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'telegram', name: 'Busy bot', config: { chat_id: '-100450', bot_token: { secret: 'bot-in-use' } } } });
    expect(created.status).toBe(201);
    const channelId = created.body['id'] as string;
    // the uses the secrets module reads (usage.ts channelUses)
    expect(await db.tenant(a.orgId, (s) => channelsNamingSecret(s, 'bot-in-use', 5))).toEqual({ named: [{ id: channelId, name: 'Busy bot', type: 'telegram' }], webhooks: 0, telegrams: 1 });
    expect(await db.tenant(b.orgId, (s) => channelsNamingSecret(s, 'bot-in-use', 5))).toEqual({ named: [], webhooks: 0, telegrams: 0 });
    const message = 'notification channels use this secret: "Busy bot" (telegram); change them first';
    const removed = await call(`/api/v1/secrets/${secretId}`, owner, { method: 'DELETE' });
    expect(removed.status).toBe(409);
    expect(errorOf(removed)).toEqual({ code: 'conflict', message });
    const renamed = await call(`/api/v1/secrets/${secretId}`, owner, { method: 'PATCH', body: { name: 'bot-in-use-2' } });
    expect(renamed.status).toBe(409);
    expect(errorOf(renamed)).toEqual({ code: 'conflict', message, field: 'body.name' });
    const retyped = await call(`/api/v1/secrets/${secretId}`, owner, { method: 'PATCH', body: { type: 'password' } });
    expect(retyped.status).toBe(409);
    expect(errorOf(retyped)).toEqual({ code: 'conflict', message, field: 'body.type' });
    const rotated = await call(`/api/v1/secrets/${secretId}`, owner, { method: 'PATCH', body: { values: [{ env_id: null, value: 'not-a-bot-token-2' }] } });
    expect(rotated.status).toBe(400);
    expect(errorOf(rotated)).toMatchObject({ code: 'validation_failed', field: 'body.values.0.value' });
    for (const answer of [removed, renamed, retyped, rotated]) {
      expect(JSON.stringify(answer.body)).not.toContain(BOT_TOKEN);
      expect(JSON.stringify(answer.body)).not.toContain('-100450');
      expect(JSON.stringify(answer.body)).not.toContain('not-a-bot-token-2');
    }
    expect(logs.join('\n')).not.toContain(BOT_TOKEN);
    // the channel gone (T-345 delete), the secret is free again
    expect((await call(`/api/v1/channels/${channelId}`, owner, { method: 'DELETE' })).status).toBe(204);
    expect((await call(`/api/v1/secrets/${secretId}`, owner, { method: 'DELETE' })).status).toBe(204);
  });

  it('a test sends with the stored secret outside the transaction and answers {ok}; an unknown channel is 404', async () => {
    tests.length = 0;
    const answer = await call(`/api/v1/channels/${hookId}/test`, owner, { method: 'POST' });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ ok: true, error: null });
    expect(tests).toEqual([{ request: expect.objectContaining({ type: 'webhook', url: 'https://hooks.example.com/x' }) as unknown, secret: LONG_SECRET }]);
    expect((await call(`/api/v1/channels/${randomUUID()}/test`, owner, { method: 'POST' })).status).toBe(404);
    expect((await call(`/api/v1/channels/${hookId}/test`, viewer, { method: 'POST' })).status).toBe(403);
  });

  it('a company Telegram bot: setWebhook after the create commits and again on a test, with the keyring secret (T-301); no token in logs', async () => {
    registered.length = 0;
    const created = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'telegram', name: 'Bot', config: { chat_id: '-100200', bot_token: { secret: 'bot' } } } });
    expect(created.status).toBe(201);
    const id = created.body['id'] as string;
    await expect.poll(() => registered.length).toBe(1);
    expect(registered[0]?.path).toBe(`/bot${BOT_TOKEN}/setWebhook`);
    const secretToken = registered[0]?.body['secret_token'];
    expect(registered[0]?.body).toEqual({ url: `${PUBLIC}/api/v1/telegram/webhook/${id}`, secret_token: secretToken, allowed_updates: ['callback_query', 'message'] });
    // the secret is the one the webhook gate accepts for this channel, and only for it; it does not depend on TELEGRAM_WEBHOOK_SECRET
    const gate = { sharedBotSecret: MASTER, keyring: KEYRING };
    const header = { 'x-telegram-bot-api-secret-token': String(secretToken) };
    expect(webhookAllowed({ url: `/api/v1/telegram/webhook/${id}`, headers: header }, gate)).toBe(true);
    expect(webhookAllowed({ url: `/api/v1/telegram/webhook/${id}`, headers: header }, { ...gate, sharedBotSecret: null })).toBe(true);
    expect(webhookAllowed({ url: `/api/v1/telegram/webhook/${randomUUID()}`, headers: header }, gate)).toBe(false);
    expect(webhookAllowed({ url: '/api/v1/telegram/webhook/shared', headers: header }, gate)).toBe(false);
    const tested = await call(`/api/v1/channels/${id}/test`, owner, { method: 'POST' });
    expect(tested.body).toEqual({ ok: true, error: null });
    expect(registered).toHaveLength(2);
    // a channel of the shared bot registers nothing
    const shared = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'telegram', name: 'Shared', config: { chat_id: '-100300' } } });
    expect(shared.status).toBe(201);
    expect(registered).toHaveLength(2);
    // T-372: a test of a shared-bot channel sends nothing anywhere and says that its chat is not confirmed yet
    tests.length = 0;
    const sharedTest = await call(`/api/v1/channels/${shared.body['id'] as string}/test`, owner, { method: 'POST' });
    expect(sharedTest.body).toEqual({ ok: false, error: TEST_ERRORS.chatUnconfirmed });
    expect(tests).toEqual([]);
    expect(registered).toHaveLength(2);
    const lines = logs.join('\n');
    expect(lines).not.toContain(BOT_TOKEN);
    expect(lines).not.toContain(String(secretToken));
  });

  it('the registrar: a closed port is unreachable; a token not of the BotFather form is refused without a request', async () => {
    const closed = new HttpTelegramBots({ keyring: KEYRING, publicOrigin: PUBLIC, apiOrigin: 'http://127.0.0.1:1' });
    const result = await closed.register(randomUUID(), { expose: () => BOT_TOKEN } as never, AbortSignal.timeout(5_000));
    expect(result).toEqual({ ok: false, reason: 'unreachable' });
    expect(await closed.register(randomUUID(), { expose: () => 'not-a-token' } as never, AbortSignal.timeout(5_000))).toEqual({ ok: false, reason: 'refused' });
  });

  describe('a Telegram that refuses the bot token', () => {
    const NOT_REGISTERED = 'alerting.telegram_webhook_not_registered';
    const notRegistered = (): string[] => logs.filter((line) => line.includes(NOT_REGISTERED));
    afterEach(() => {
      telegramAnswer = TELEGRAM_OK;
    });

    it('a create still answers 201 and keeps its row; setWebhook ran after the COMMIT; exactly one log line, by class, no token', async () => {
      telegramAnswer = { status: 401, body: '{"ok":false,"error_code":401,"description":"Unauthorized"}' };
      const logged = notRegistered().length;
      const sent = registered.length;
      const created = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'telegram', name: 'Refused bot', config: { chat_id: '-100600', bot_token: { secret: 'bot' } } } });
      expect(created.status).toBe(201);
      const id = created.body['id'] as string;
      expect(await db.tenant(a.orgId, (s) => s.query('SELECT id, name FROM notification_channels WHERE id = $1', [id]))).toEqual([{ id, name: 'Refused bot' }]);
      await expect.poll(() => notRegistered().length).toBe(logged + 1);
      expect(registered).toHaveLength(sent + 1);
      // the row was already visible to another connection when Telegram was asked: the call ran after the COMMIT
      expect(registered[sent]).toMatchObject({ path: `/bot${BOT_TOKEN}/setWebhook`, seenChatId: '-100600' });
      expect(JSON.parse(notRegistered().at(-1) ?? '{}')).toMatchObject({ event: NOT_REGISTERED, fields: { orgId: a.orgId, channelId: id, reason: 'refused' } });
      // another request later: still one line and one setWebhook for this create
      expect((await call('/api/v1/channels', owner)).status).toBe(200);
      expect(notRegistered()).toHaveLength(logged + 1);
      expect(registered).toHaveLength(sent + 1);
      expect(logs.join('\n')).not.toContain(BOT_TOKEN);
    });

    it('the test of a company bot says the token was refused, or that Telegram could not be reached; never "not available yet"', async () => {
      // one channel per answer: a test of a channel holds its cooldown whatever the outcome (TEST_COOLDOWN)
      const bot = async (name: string): Promise<string> => {
        const created = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'telegram', name, config: { chat_id: '-100710', bot_token: { secret: 'bot' } } } });
        expect(created.status).toBe(201);
        const id = created.body['id'] as string;
        await expect.poll(() => registered.some((r) => r.body['url'] === `${PUBLIC}/api/v1/telegram/webhook/${id}`)).toBe(true);
        return id;
      };
      const [first, second, third] = [await bot('Tested bot 1'), await bot('Tested bot 2'), await bot('Tested bot 3')];
      messages.length = 0;
      telegramAnswer = { status: 401, body: '{"ok":false,"error_code":401,"description":"Unauthorized"}' };
      const refused = await call(`/api/v1/channels/${first}/test`, owner, { method: 'POST' });
      expect(refused).toEqual({ status: 200, body: { ok: false, error: TEST_ERRORS.botRefused } });
      telegramAnswer = { status: 502, body: 'Bad Gateway' };
      const down = await call(`/api/v1/channels/${second}/test`, owner, { method: 'POST' });
      expect(down).toEqual({ status: 200, body: { ok: false, error: TEST_ERRORS.botUnreachable } });
      // a 2xx whose JSON is not `ok: true` is not a registration either (telegram.ts: not a 4xx, so `unreachable`)
      telegramAnswer = { status: 200, body: '{"ok":false}' };
      const notOk = await call(`/api/v1/channels/${third}/test`, owner, { method: 'POST' });
      expect(notOk.body).toEqual({ ok: false, error: TEST_ERRORS.botUnreachable });
      // no test message went out when the registration failed
      expect(messages).toEqual([]);
      expect(JSON.stringify([refused, down, notOk])).not.toContain(BOT_TOKEN);
    });

    it('a PATCH that sends a config registers again after its COMMIT; a PATCH of the name alone or a refused one does not', async () => {
      const created = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'telegram', name: 'Moved bot', config: { chat_id: '-100800', bot_token: { secret: 'bot' } } } });
      expect(created.status).toBe(201);
      const id = created.body['id'] as string;
      const forThis = (): typeof registered => registered.filter((r) => r.body['url'] === `${PUBLIC}/api/v1/telegram/webhook/${id}`);
      await expect.poll(() => forThis().length).toBe(1);
      expect(forThis()[0]?.seenChatId).toBe('-100800');
      const renamed = await call(`/api/v1/channels/${id}`, owner, { method: 'PATCH', body: { type: 'telegram', name: 'Moved bot 2' } });
      expect(renamed.status).toBe(200);
      const bad = await call(`/api/v1/channels/${id}`, owner, { method: 'PATCH', body: { type: 'telegram', config: { chat_id: '-100802', bot_token: { secret: 'bad-bot' } } } });
      expect(bad.status).toBe(400);
      telegramAnswer = { status: 401, body: '{"ok":false,"error_code":401,"description":"Unauthorized"}' };
      const logged = notRegistered().length;
      const moved = await call(`/api/v1/channels/${id}`, owner, { method: 'PATCH', body: { type: 'telegram', config: { chat_id: '-100801', bot_token: { secret: 'bot' } } } });
      expect(moved.status).toBe(200);
      await expect.poll(() => forThis().length).toBe(2);
      // another connection already read the NEW chat id when Telegram was asked: the PATCH had committed
      expect(forThis()[1]).toMatchObject({ path: `/bot${BOT_TOKEN}/setWebhook`, seenChatId: '-100801' });
      await expect.poll(() => notRegistered().length).toBe(logged + 1);
      expect(JSON.parse(notRegistered().at(-1) ?? '{}')).toMatchObject({ fields: { channelId: id, reason: 'refused' } });
      // the refusal does not undo the change
      const [row] = await db.tenant(a.orgId, (s) => s.query("SELECT name, config->>'chat_id' AS chat_id FROM notification_channels WHERE id = $1", [id]));
      expect(row).toEqual({ name: 'Moved bot 2', chat_id: '-100801' });
      expect(forThis()).toHaveLength(2);
    });
  });
});

interface PgClient {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}

/** Waits until `n` sessions of this database wait for a lock (at most 15 s), on a connection of its own. */
async function waitForLockWaits(n: number): Promise<void> {
  const { Client } = createRequire(`${DATABASE_PACKAGE}package.json`)('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: url('dozor_app') });
  await client.connect();
  try {
    const until = Date.now() + 15_000;
    for (;;) {
      const { rows } = await client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      if (Number(rows[0]?.['n'] ?? 0) >= n) return;
      if (Date.now() > until) throw new Error(`fewer than ${String(n)} sessions ever waited for a lock`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await client.end();
  }
}

describe('channel test sends (T-333)', () => {
  const verified = async (p: Person): Promise<void> => {
    await db.user(p.userId, (s) => s.query('UPDATE users SET email_verified_at = now() WHERE id = $1', [p.userId]));
  };
  const pushChannel = async (org: Company, type = 'push'): Promise<string> => {
    const id = randomUUID();
    const config = type === 'email' ? '{"addresses":["x@example.invalid"]}' : '{}';
    await db.tenant(org.orgId, (s) => s.query('INSERT INTO notification_channels (org_id, id, type, name, config, enabled) VALUES ($1, $2, $3, $4, $5::jsonb, true)', [org.orgId, id, type, `t-${id.slice(0, 8)}`, config]));
    return id;
  };
  const phone = async (org: Company, p: Person): Promise<void> => {
    await db.tenant(org.orgId, { userId: p.userId }, (s) =>
      s.query("INSERT INTO devices (user_id, id, platform, push_token, critical_allowed) VALUES ($1, $2, 'ios', $3, true)", [p.userId, randomUUID(), `tok-${p.userId}`]),
    );
  };
  const testRows = (channelId: string, org: Company = a): Promise<Record<string, unknown>[]> =>
    db.tenant(org.orgId, (s) =>
      s.query("SELECT kind, payload, max_attempts FROM outbox WHERE org_id = $1 AND payload->>'source' = 'channel_test' AND payload->>'channelId' = $2 ORDER BY id", [org.orgId, channelId]),
    );
  const create = async (body: Record<string, unknown>, org: Company = a, who: Person = owner): Promise<string> => {
    const created = await call('/api/v1/channels', who, { method: 'POST', org: org.orgId, body });
    expect(created.status).toBe(201);
    return created.body['id'] as string;
  };
  const test = (id: string, who: Person = owner, org: Company = a) => call(`/api/v1/channels/${id}/test`, who, { method: 'POST', org: org.orgId });

  it('email: only the addresses that are the verified sign-in email of a current member, compared without case; strangers never', async () => {
    const [anna, boris, outsider] = await Promise.all([createPerson(db), createPerson(db), createPerson(db)]);
    await addMember(db, a, anna, 'engineer');
    await addMember(db, a, boris, 'viewer');
    await addMember(db, b, outsider, 'admin');
    await verified(anna);
    await verified(outsider);
    // boris is a member whose email is not verified; outsider is verified but a member of another company
    const config = { addresses: [anna.email.toUpperCase(), boris.email, outsider.email, 'stranger@example.invalid'] };
    expect(await db.tenant(a.orgId, (t) => memberSignInAddresses(t, config))).toEqual({ to: [anna.email], skipped: true });
    expect(await db.tenant(a.orgId, (t) => memberSignInAddresses(t, { addresses: [anna.email] }))).toEqual({ to: [anna.email], skipped: false });
    expect(await db.tenant(b.orgId, (t) => memberSignInAddresses(t, config))).toEqual({ to: [outsider.email], skipped: true });
    expect(await db.tenant(a.orgId, (t) => memberSignInAddresses(t, { addresses: ['stranger@example.invalid'] }))).toEqual({ to: [], skipped: true });
    expect(await db.tenant(a.orgId, (t) => memberSignInAddresses(t, { url: 'https://x' }))).toBeNull();
    // a member who left is no longer a target
    await db.tenant(a.orgId, (s) => s.query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [a.orgId, anna.userId]));
    expect(await db.tenant(a.orgId, (t) => memberSignInAddresses(t, { addresses: [anna.email] }))).toEqual({ to: [], skipped: true });
  });

  it('push: one row for the phones of the caller, refused without a phone, once per cooldown per caller; nothing for another channel', async () => {
    const [caller, colleague] = await Promise.all([createPerson(db), createPerson(db)]);
    await addMember(db, a, caller, 'admin');
    await addMember(db, a, colleague, 'admin');
    const channelId = await pushChannel(a);
    expect(await db.tenant(a.orgId, (t) => queuePushTest(t, channelId, caller.userId))).toEqual({ ok: false, error: TEST_ERRORS.pushNoDevice });
    expect(await testRows(channelId)).toEqual([]);
    await phone(a, caller);
    await phone(a, colleague);
    expect(await db.tenant(a.orgId, (t) => queuePushTest(t, channelId, caller.userId))).toEqual({ ok: true, error: null });
    expect(await db.tenant(a.orgId, (t) => queuePushTest(t, channelId.toUpperCase(), caller.userId))).toEqual({ ok: false, error: TEST_ERRORS.cooldown });
    expect(await db.tenant(a.orgId, (t) => queuePushTest(t, channelId, colleague.userId))).toEqual({ ok: true, error: null });
    const rows = await testRows(channelId);
    expect(rows).toEqual([
      { kind: 'notify', payload: pushTestPayload(channelId, caller.userId), max_attempts: PUSH_TEST.maxAttempts },
      { kind: 'notify', payload: pushTestPayload(channelId, colleague.userId), max_attempts: PUSH_TEST.maxAttempts },
    ]);
    // not a push channel, an unknown one, one of another company: null (the caller answers 404), nothing written
    const emailChannel = await pushChannel(a, 'email');
    const other = await pushChannel(b);
    for (const id of [emailChannel, randomUUID(), other]) expect(await db.tenant(a.orgId, (t) => queuePushTest(t, id, caller.userId))).toBeNull();
    expect(await testRows(emailChannel)).toEqual([]);
  });

  it('push: two tests of one caller at once queue on the channel row lock and write one row (without the lock both would pass)', async () => {
    const caller = await createPerson(db);
    await addMember(db, a, caller, 'admin');
    await phone(a, caller);
    const channelId = await pushChannel(a);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (): void => undefined;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // another writer holds the channel row (as a PATCH does) while both tests start
    const holder = db.tenant(a.orgId, async (s) => {
      await s.query('SELECT id FROM notification_channels WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [a.orgId, channelId]);
      locked();
      await held;
    });
    await isLocked;
    const running = [1, 2].map(() => db.tenant(a.orgId, (t) => queuePushTest(t, channelId, caller.userId)));
    try {
      // both wait for the channel row before they read the cooldown: a queuePushTest without the lock never waits, and this throws
      await waitForLockWaits(2);
    } finally {
      release();
      await holder;
    }
    const answers = await Promise.all(running);
    expect(answers.filter((r) => r?.ok === true)).toHaveLength(1);
    expect(answers.filter((r) => r?.error === TEST_ERRORS.cooldown)).toHaveLength(1);
    expect(await testRows(channelId)).toHaveLength(1);
  });

  it('telegram through the API: the company bot sends the fixed text to the saved chat and topic; the shared bot nothing; no token or chat in the logs', async () => {
    messages.length = 0;
    const id = await create({ type: 'telegram', name: 'Ops bot', config: { chat_id: '-100700', topic_id: 5, bot_token: { secret: 'bot' } } });
    // the registration after the create runs after its COMMIT: wait for it, so the count below is the test's own
    await expect.poll(() => registered.some((r) => r.body['url'] === `${PUBLIC}/api/v1/telegram/webhook/${id}`)).toBe(true);
    const registeredBefore = registered.length;
    expect((await test(id)).body).toEqual({ ok: true, error: null });
    expect(messages).toEqual([
      { path: `/bot${BOT_TOKEN}/sendMessage`, body: { chat_id: '-100700', message_thread_id: 5, text: TELEGRAM_TEST_TEXT, link_preview_options: { is_disabled: true } } },
    ]);
    expect(registered.length).toBe(registeredBefore + 1);
    // the cooldown of the channel (TEST_COOLDOWN): a looped test reaches Telegram no more, neither setWebhook nor sendMessage, from any admin
    for (const who of [owner, admin, owner]) expect((await test(id, who)).body).toEqual({ ok: false, error: TEST_ERRORS.cooldown });
    expect(messages).toHaveLength(1);
    expect(registered.length).toBe(registeredBefore + 1);
    // the chat refused (the bot was removed from it): the reason, nothing of Telegram's answer
    const kicked = await create({ type: 'telegram', name: 'Kicked bot', config: { chat_id: '-100702', bot_token: { secret: 'bot' } } });
    sendAnswer = { status: 403, body: '{"ok":false,"description":"Forbidden: bot was kicked from the group chat -100702"}' };
    try {
      expect((await test(kicked)).body).toEqual({ ok: false, error: TEST_ERRORS.chatRefused });
    } finally {
      sendAnswer = { status: 200, body: '{"ok":true,"result":{}}' };
    }
    // a chat id the worker would not send to: nothing sent
    const odd = await create({ type: 'telegram', name: 'Odd chat', config: { chat_id: 'general', bot_token: { secret: 'bot' } } });
    expect((await test(odd)).body).toEqual({ ok: false, error: TEST_ERRORS.chatMalformed });
    // T-372: the shared bot sends no test; an unconfirmed chat says so (the test of every channel: last test below)
    const shared = await create({ type: 'telegram', name: 'Shared chat', config: { chat_id: '-100701' } });
    expect((await test(shared)).body).toEqual({ ok: false, error: TEST_ERRORS.chatUnconfirmed });
    expect(messages.filter((m) => m.body['chat_id'] === '-100701')).toEqual([]);
    expect(messages.filter((m) => m.body['chat_id'] === 'general')).toEqual([]);
    const lines = logs.join('\n');
    expect(lines).not.toContain(BOT_TOKEN);
    expect(lines).not.toContain('-100700');
  });

  it('an event test reads the tenant email template or the editor default; rejected requests never send', async () => {
    const recipient = await createPerson(db);
    await addMember(db, a, recipient, 'engineer');
    await verified(recipient);
    const channel = (name: string) => create({ type: 'email', name, config: { addresses: [recipient.email] } });
    const preview = (id: string, event: string, who: Person = owner) => call(`/api/v1/channels/${id}/test?event=${event}`, who, { method: 'POST' });
    const id = await channel('Event test');
    const push = await pushChannel(a);
    mailed.length = 0;
    expect((await preview(id, 'unknown')).status).toBe(400);
    expect((await preview(id, 'critical', viewer)).status).toBe(403);
    expect((await preview(id, 'digest')).status).toBe(400);
    expect((await preview(push, 'critical')).status).toBe(400);
    expect(await testRows(push)).toEqual([]);
    expect(mailed).toHaveLength(0);

    const save = (org: Company, body: string) => db.tenant(org.orgId, (t) =>
      t.query("INSERT INTO message_templates (org_id, event, channel, body) VALUES ($1, 'escalation', 'email', $2)", [org.orgId, body]),
    );
    await save(b, 'other-company');
    expect((await preview(id, 'escalation')).body).toEqual({ ok: true, error: null });
    expect(mailed[0]?.html).toContain('gateway');
    expect(mailed[0]?.html).not.toContain('other-company');
    await save(a, '<p>our-company {{check.error}}</p>');
    expect((await preview(await channel('Saved event'), 'escalation')).body).toEqual({ ok: true, error: null });
    expect(mailed[1]?.html).toContain('<p>our-company HTTP 503 &lt;upstream timeout&gt;</p>');
    expect(mailed[1]?.text).toBe(mailed[0]?.text);
  });

  it('email through the API: only the verified sign-in email of a member gets the test, a stranger never; the cooldown per channel; no address in the logs', async () => {
    const [vera, unverified, stranger] = await Promise.all([createPerson(db), createPerson(db), createPerson(db)]);
    await addMember(db, a, vera, 'engineer');
    await addMember(db, a, unverified, 'engineer');
    await verified(vera);
    await verified(stranger);
    mailed.length = 0;
    const id = await create({ type: 'email', name: 'Mail', config: { addresses: [vera.email.toUpperCase(), unverified.email, stranger.email, 'nobody@example.invalid'] } });
    expect((await test(id)).body).toEqual({ ok: false, error: TEST_ERRORS.emailSomeSkipped });
    expect(mailed.map((m) => m.to)).toEqual([vera.email]);
    // the cooldown of the channel: nothing more within it, from any admin
    expect((await test(id, admin)).body).toEqual({ ok: false, error: TEST_ERRORS.cooldown });
    expect(mailed).toHaveLength(1);
    // a channel with no member address sends nothing and takes no cooldown
    const strangers = await create({ type: 'email', name: 'Strangers', config: { addresses: [stranger.email] } });
    expect((await test(strangers)).body).toEqual({ ok: false, error: TEST_ERRORS.emailNoMember });
    const members = await create({ type: 'email', name: 'Members', config: { addresses: [vera.email] } });
    expect((await test(members)).body).toEqual({ ok: true, error: null });
    expect(mailed.map((m) => m.to)).toEqual([vera.email, vera.email]);
    const lines = logs.join('\n');
    for (const address of [vera.email, unverified.email, stranger.email]) expect(lines).not.toContain(address);
  });

  it('push through the API: one queued row for the caller\'s own phones, never another member\'s; refused without a phone; the cooldown', async () => {
    const [caller, colleague] = await Promise.all([createPerson(db), createPerson(db)]);
    await addMember(db, a, caller, 'admin');
    await addMember(db, a, colleague, 'admin');
    await phone(a, colleague);
    const id = await create({ type: 'push', name: 'Phones', config: {} });
    expect((await test(id, caller)).body).toEqual({ ok: false, error: TEST_ERRORS.pushNoDevice });
    expect(await testRows(id)).toEqual([]);
    await phone(a, caller);
    expect((await test(id, caller)).body).toEqual({ ok: true, error: null });
    expect((await test(id, caller)).body).toEqual({ ok: false, error: TEST_ERRORS.cooldown });
    expect(await testRows(id)).toEqual([{ kind: 'notify', payload: pushTestPayload(id, caller.userId), max_attempts: PUSH_TEST.maxAttempts }]);
    expect(logs.join('\n')).not.toContain(`tok-${caller.userId}`);
  });

  it('company isolation: another company cannot test, or queue a push on, a channel of this one', async () => {
    const id = await create({ type: 'push', name: 'Phones of A', config: {} });
    await phone(b, bOwner);
    const answer = await test(id, bOwner, b);
    expect(answer.status).toBe(404);
    expect(await testRows(id)).toEqual([]);
    expect(await testRows(id, b)).toEqual([]);
    // a member of A only cannot act in B at all (the foundation does not tell a company it is not a member of exists)
    expect((await test(id, admin, b)).status).toBe(404);
    expect(await testRows(id, b)).toEqual([]);
  });

  it('the test of every channel runs each type: company bot, member email, push to the caller; the shared bot sends nothing', async () => {
    await secret('bot', 'token', BOT_TOKEN, b, bOwner);
    await verified(bOwner);
    messages.length = 0;
    mailed.length = 0;
    const bot = await create({ type: 'telegram', name: 'B bot', config: { chat_id: '-100900', bot_token: { secret: 'bot' } } }, b, bOwner);
    const mail = await create({ type: 'email', name: 'B mail', config: { addresses: [bOwner.email] } }, b, bOwner);
    const push = await create({ type: 'push', name: 'B phones', config: {} }, b, bOwner);
    const shared = await create({ type: 'telegram', name: 'B shared', config: { chat_id: '-100901' } }, b, bOwner);
    // a bot tested alone just before: its cooldown holds in the test of every channel too
    const early = await create({ type: 'telegram', name: 'B early bot', config: { chat_id: '-100902', bot_token: { secret: 'bot' } } }, b, bOwner);
    expect((await test(early, bOwner, b)).body).toEqual({ ok: true, error: null });
    const all = await call('/api/v1/channels/test', bOwner, { method: 'POST', org: b.orgId });
    expect(all.status).toBe(200);
    const results = all.body['results'] as { channel_id: string }[];
    for (const channelId of [bot, mail, push]) expect(results.find((r) => r.channel_id === channelId)).toEqual({ channel_id: channelId, ok: true, error: null });
    expect(results.find((r) => r.channel_id === shared)).toEqual({ channel_id: shared, ok: false, error: TEST_ERRORS.chatUnconfirmed });
    expect(results.find((r) => r.channel_id === early)).toEqual({ channel_id: early, ok: false, error: TEST_ERRORS.cooldown });
    expect(messages.map((m) => m.body['chat_id'])).toEqual(['-100902', '-100900']);
    // and the test of every channel holds the cooldown of each bot it reached: a single test right after is refused
    expect((await test(bot, bOwner, b)).body).toEqual({ ok: false, error: TEST_ERRORS.cooldown });
    expect(messages).toHaveLength(2);
    expect(mailed.map((m) => m.to)).toEqual([bOwner.email]);
    expect(await testRows(push, b)).toEqual([{ kind: 'notify', payload: pushTestPayload(push, bOwner.userId), max_attempts: PUSH_TEST.maxAttempts }]);
  });
});

describe('routes', () => {
  it('replaces the matrix with channels of the company only; the answer is what is stored; audited', async () => {
    const [hook] = await db.tenant(a.orgId, (s) => s.query("SELECT id FROM notification_channels WHERE type = 'webhook'"));
    const channelId = String(hook?.['id']);
    const foreign = await call('/api/v1/routes', owner, { method: 'PUT', body: { routes: [{ event: 'critical', channel_id: randomUUID() }] } });
    expect(errorOf(foreign)).toMatchObject({ code: 'validation_failed', field: 'body.routes.0.channel_id' });
    const twice = await call('/api/v1/routes', owner, { method: 'PUT', body: { routes: [{ event: 'critical', channel_id: channelId }, { event: 'critical', channel_id: channelId }] } });
    expect(errorOf(twice)).toMatchObject({ code: 'validation_failed', field: 'body.routes.1' });
    const put = await call('/api/v1/routes', owner, { method: 'PUT', body: { routes: [{ event: 'warning', channel_id: channelId }, { event: 'critical', channel_id: channelId }] } });
    expect(put.status).toBe(200);
    const read = await call('/api/v1/routes', viewer);
    expect(read.body).toEqual(put.body);
    expect((read.body['routes'] as unknown[]).length).toBe(2);
    const narrowed = await call('/api/v1/routes', owner, { method: 'PUT', body: { routes: [{ event: 'critical', channel_id: channelId }] } });
    expect(narrowed.body).toEqual({ routes: [{ event: 'critical', channel_id: channelId }] });
    expect(await db.tenant(a.orgId, (s) => s.query('SELECT event FROM routes'))).toEqual([{ event: 'critical' }]);
    expect(await audits('routes')).toBe(2);
    expect((await call('/api/v1/routes', viewer, { method: 'PUT', body: { routes: [] } })).status).toBe(403);
  });
});

describe('templates', () => {
  let english: Person;
  beforeAll(async () => {
    english = await createPerson(db);
    await addMember(db, a, english, 'viewer');
    await db.user(english.userId, ({ models, transaction }) => models.User.update({ locale: 'en' }, { where: { id: english.userId }, transaction }));
  });

  it('GET of a template never saved: the built-in default in the language of the caller (users.locale), updated_at null (T-334)', async () => {
    const ru = await call('/api/v1/templates/critical/telegram', viewer);
    expect(ru.status).toBe(200);
    expect(ru.body).toEqual({ event: 'critical', channel: 'telegram', body: defaultTemplate('critical', 'telegram', 'ru'), updated_at: null });
    expect(ru.body['body']).toMatch(/^<b>Критический инцидент/);
    const en = await call('/api/v1/templates/critical/telegram', english);
    expect(en.body).toEqual({ event: 'critical', channel: 'telegram', body: defaultTemplate('critical', 'telegram', 'en'), updated_at: null });
    expect(en.body['body']).toMatch(/^<b>Critical incident/);
    const push = await call('/api/v1/templates/recovery/push', english);
    expect(push.body).toEqual({ event: 'recovery', channel: 'push', body: defaultTemplate('recovery', 'push', 'en'), updated_at: null });
  });

  it('GET of a webhook or digest template never saved: an empty body (no default exists), updated_at null', async () => {
    for (const who of [viewer, english]) {
      expect((await call('/api/v1/templates/warning/webhook', who)).body).toEqual({ event: 'warning', channel: 'webhook', body: '', updated_at: null });
      expect((await call('/api/v1/templates/digest/email', who)).body).toEqual({ event: 'digest', channel: 'email', body: '', updated_at: null });
    }
  });

  it('saved through normaliseTemplate: CRLF and CR become LF; stored as answered', async () => {
    const put = await call('/api/v1/templates/critical/telegram', owner, { method: 'PUT', body: { body: '{{service.name}}\r\nfailed\rnow' } });
    expect(put.status).toBe(200);
    expect(put.body['body']).toBe('{{service.name}}\nfailed\nnow');
    const [row] = await db.tenant(a.orgId, (s) => s.query("SELECT body FROM message_templates WHERE event = 'critical' AND channel = 'telegram'"));
    expect(row?.['body']).toBe('{{service.name}}\nfailed\nnow');
    const again = await call('/api/v1/templates/critical/telegram', owner, { method: 'PUT', body: { body: 'v2 {{env.name}}' } });
    expect(again.body['body']).toBe('v2 {{env.name}}');
    expect(typeof again.body['updated_at']).toBe('string');
    expect(await audits('message_template')).toBe(2);
  });

  it('a template core cannot render, or one for a webhook, is refused', async () => {
    const unknown = await call('/api/v1/templates/warning/email', owner, { method: 'PUT', body: { body: 'hello {{no.such}}' } });
    expect(errorOf(unknown)).toMatchObject({ code: 'validation_failed', field: 'body.body' });
    const webhook = await call('/api/v1/templates/warning/webhook', owner, { method: 'PUT', body: { body: 'x {{env.name}}' } });
    expect(errorOf(webhook)).toMatchObject({ code: 'validation_failed', field: 'params.channel' });
  });

  it('a saved template is answered unchanged with its updated_at, to every caller; another company still sees the default', async () => {
    const put = await call('/api/v1/templates/warning/email', owner, { method: 'PUT', body: { body: '<p>{{check.title}}</p>' } });
    expect(put.status).toBe(200);
    const expected = { event: 'warning', channel: 'email', body: '<p>{{check.title}}</p>', updated_at: put.body['updated_at'] };
    expect(typeof expected.updated_at).toBe('string');
    expect((await call('/api/v1/templates/warning/email', viewer)).body).toEqual(expected);
    expect((await call('/api/v1/templates/warning/email', english)).body).toEqual(expected);
    const other = await call('/api/v1/templates/warning/email', bOwner, { org: b.orgId });
    expect(other.body).toEqual({ event: 'warning', channel: 'email', body: defaultTemplate('warning', 'email', 'ru'), updated_at: null });
  });
});

describe('personal notification rules', () => {
  const rule = (delay: number, severity = 'critical') => ({ severity, steps: [{ channel: 'push', delay_s: 0 }, { channel: 'telegram', delay_s: delay }], quiet_hours: null, only_on_shift: false });

  it('the limits of Q-52 are checked on save: a step delay over 60 min is refused, 60 min is accepted', async () => {
    const over = await call('/api/v1/me/notification-rules', viewer, { method: 'PUT', body: { rules: [rule(3601)] } });
    expect(errorOf(over)).toMatchObject({ code: 'validation_failed', field: 'body.rules.0.steps.1.delay_s' });
    const ok = await call('/api/v1/me/notification-rules', viewer, { method: 'PUT', body: { rules: [rule(3600), { ...rule(60, 'warning'), quiet_hours: { from: '22:00', to: '08:00' } }] } });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ recovery: true, rules: [rule(3600), { ...rule(60, 'warning'), quiet_hours: { from: '22:00', to: '08:00' } }] });
  });

  it('one rule per severity; an empty quiet window is refused', async () => {
    const twice = await call('/api/v1/me/notification-rules', viewer, { method: 'PUT', body: { rules: [rule(1), rule(2)] } });
    expect(errorOf(twice)).toMatchObject({ code: 'validation_failed', field: 'body.rules.1.severity' });
    const empty = await call('/api/v1/me/notification-rules', viewer, { method: 'PUT', body: { rules: [{ ...rule(1), quiet_hours: { from: '22:00', to: '22:00' } }] } });
    expect(errorOf(empty)).toMatchObject({ code: 'validation_failed', field: 'body.rules.0.quiet_hours' });
  });

  it('each member reads and writes only their own rules; the worker reads delay_s (rows as stored)', async () => {
    const mine = await call('/api/v1/me/notification-rules', owner);
    expect(mine.body).toEqual({ recovery: true, rules: [] });
    const [row] = await db.tenant(a.orgId, (s) => s.query("SELECT steps FROM user_rules WHERE user_id = $1 AND severity = 'critical'", [viewer.userId]));
    expect(row?.['steps']).toEqual([{ channel: 'push', delay_s: 0 }, { channel: 'telegram', delay_s: 3600 }]);
    const cleared = await call('/api/v1/me/notification-rules', viewer, { method: 'PUT', body: { rules: [] } });
    expect(cleared.body).toEqual({ recovery: true, rules: [] });
    expect(await audits('user_rules')).toBe(2);
  });

  it('a member limited to some environments keeps personal rules too (T-311), and reads only their own', async () => {
    const put = await call('/api/v1/me/notification-rules', viewer, { method: 'PUT', body: { rules: [rule(30)] } });
    expect(put.status).toBe(200);
    const empty = await call('/api/v1/me/notification-rules', limited);
    expect(empty).toEqual({ status: 200, body: { recovery: true, rules: [] } });
    const mine = await call('/api/v1/me/notification-rules', limited, { method: 'PUT', body: { rules: [rule(120, 'warning')] } });
    expect(mine).toEqual({ status: 200, body: { recovery: true, rules: [rule(120, 'warning')] } });
    expect((await call('/api/v1/me/notification-rules', limited)).body).toEqual({ recovery: true, rules: [rule(120, 'warning')] });
    // the rules of the viewer are untouched and never shown to the limited member
    expect((await call('/api/v1/me/notification-rules', viewer)).body).toEqual({ recovery: true, rules: [rule(30)] });
    const rows = await db.tenant(a.orgId, (s) => s.query('SELECT user_id FROM user_rules WHERE user_id = $1', [limited.userId]));
    expect(rows).toHaveLength(1);
    const audit = await db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.count({ where: { objectType: 'user_rules', objectId: limited.userId }, transaction }));
    expect(audit).toBe(1);
    // company-wide reading is still closed to them
    expect(errorOf(await call('/api/v1/routes', limited))['code']).toBe('env_scope_denied');
  });

  describe('personal settings action (T-332): a limited member uses it, nobody reaches another person\'s rules', () => {
    /** A viewer limited to one environment and a viewer limited to none (an empty list): both are limited members. */
    let scopedViewer: Person;
    let noEnvViewer: Person;
    const rowsOf = (person: Person): Promise<Record<string, unknown>[]> =>
      db.tenant(a.orgId, (s) => s.query('SELECT severity, steps FROM user_rules WHERE user_id = $1 ORDER BY severity', [person.userId]));
    beforeAll(async () => {
      [scopedViewer, noEnvViewer] = await Promise.all([createPerson(db), createPerson(db)]);
      await addMember(db, a, scopedViewer, 'viewer', [a.envId]);
      await addMember(db, a, noEnvViewer, 'viewer', []);
    });

    it('a viewer limited to some environments, or to none, reads and writes their own rules; company-wide reading stays closed', async () => {
      for (const person of [scopedViewer, noEnvViewer]) {
        expect(await call('/api/v1/me/notification-rules', person)).toEqual({ status: 200, body: { recovery: true, rules: [] } });
        expect(await call('/api/v1/me/notification-rules', person, { method: 'PUT', body: { rules: [rule(45, 'warning')] } })).toEqual({ status: 200, body: { recovery: true, rules: [rule(45, 'warning')] } });
        expect(await call('/api/v1/me/notification-rules', person)).toEqual({ status: 200, body: { recovery: true, rules: [rule(45, 'warning')] } });
        expect(await rowsOf(person)).toHaveLength(1);
        expect(errorOf(await call('/api/v1/routes', person))['code']).toBe('env_scope_denied');
      }
    });

    it('naming another person is refused: a user_id in the body or the query is an unknown field; their rows stay as they were', async () => {
      await call('/api/v1/me/notification-rules', viewer, { method: 'PUT', body: { rules: [rule(30)] } });
      const before = await rowsOf(viewer);
      expect(before).toHaveLength(1);
      for (const who of [admin, scopedViewer]) {
        const put = await call('/api/v1/me/notification-rules', who, { method: 'PUT', body: { user_id: viewer.userId, rules: [rule(5, 'warning')] } });
        expect(put.status).toBe(400);
        expect(errorOf(put)).toMatchObject({ code: 'validation_failed', field: 'body.user_id' });
        const get = await call(`/api/v1/me/notification-rules?user_id=${viewer.userId}`, who);
        expect(get.status).toBe(400);
        expect(errorOf(get)).toMatchObject({ code: 'validation_failed', field: 'query.user_id' });
        expect(JSON.stringify(get.body)).not.toContain('"delay_s":30');
      }
      expect(await rowsOf(viewer)).toEqual(before);
    });

    it('an owner and an admin of every environment read and replace only their own rules, never a member\'s', async () => {
      await call('/api/v1/me/notification-rules', viewer, { method: 'PUT', body: { rules: [rule(30)] } });
      const viewerRows = await rowsOf(viewer);
      expect(await call('/api/v1/me/notification-rules', owner, { method: 'PUT', body: { rules: [rule(600)] } })).toEqual({ status: 200, body: { recovery: true, rules: [rule(600)] } });
      expect(await call('/api/v1/me/notification-rules', admin, { method: 'PUT', body: { rules: [] } })).toEqual({ status: 200, body: { recovery: true, rules: [] } });
      expect((await call('/api/v1/me/notification-rules', admin)).body).toEqual({ recovery: true, rules: [] });
      expect((await call('/api/v1/me/notification-rules', owner)).body).toEqual({ recovery: true, rules: [rule(600)] });
      expect(await rowsOf(viewer)).toEqual(viewerRows);
      expect((await call('/api/v1/me/notification-rules', viewer)).body).toEqual({ recovery: true, rules: [rule(30)] });
    });

    it('another company is never reached: a non-member asking with this company gets 404 (hidden) and writes nothing; its own company shows only its own', async () => {
      const readA = await call('/api/v1/me/notification-rules', bOwner, { org: a.orgId });
      expect(readA.status).toBe(404);
      expect(errorOf(readA)['code']).toBe('not_found');
      expect(readA.body['rules']).toBeUndefined();
      const writeA = await call('/api/v1/me/notification-rules', bOwner, { org: a.orgId, method: 'PUT', body: { rules: [rule(7)] } });
      expect(writeA.status).toBe(404);
      expect(await rowsOf(bOwner)).toEqual([]);
      // a member of A asking with B, where they are no member, gets nothing of B either
      expect((await call('/api/v1/me/notification-rules', scopedViewer, { org: b.orgId })).status).toBe(404);
      // B's owner keeps rules in B only; A's members never see them, and B never sees A's
      expect(await call('/api/v1/me/notification-rules', bOwner, { org: b.orgId, method: 'PUT', body: { rules: [rule(9)] } })).toEqual({ status: 200, body: { recovery: true, rules: [rule(9)] } });
      expect((await call('/api/v1/me/notification-rules', bOwner, { org: b.orgId })).body).toEqual({ recovery: true, rules: [rule(9)] });
      expect((await call('/api/v1/me/notification-rules', scopedViewer)).body).toEqual({ recovery: true, rules: [rule(45, 'warning')] });
      const bRows = await db.tenant(b.orgId, (s) => s.query('SELECT user_id FROM user_rules'));
      expect(bRows).toEqual([{ user_id: bOwner.userId }]);
    });
  });

  describe('the M5 Recovery switch (T-416)', () => {
    const PATH = '/api/v1/me/notification-rules';
    let first: Person;
    let second: Person;
    const stored = (person: Person, org: Company = a): Promise<Record<string, unknown>[]> =>
      db.tenant(org.orgId, (s) => s.query('SELECT notify_recovery FROM user_notification_settings WHERE user_id = $1', [person.userId]));
    const auditsOf = (person: Person) =>
      db.tenant(a.orgId, ({ models, transaction }) => models.AuditLog.findAll({ where: { objectType: 'user_rules', objectId: person.userId }, order: [['id', 'ASC']], transaction }));
    beforeAll(async () => {
      [first, second] = await Promise.all([createPerson(db), createPerson(db)]);
      await addMember(db, a, first, 'engineer');
      await addMember(db, a, second, 'viewer', [a.envId]);
    });

    it('a member who never chose reads the interim default (true); nothing is stored by reading', async () => {
      expect(await call(PATH, first)).toEqual({ status: 200, body: { rules: [], recovery: true } });
      expect(await stored(first)).toEqual([]);
    });

    it('PUT stores the switch, GET answers it, the audit carries it before (null: never chose) and after', async () => {
      const off = await call(PATH, first, { method: 'PUT', body: { rules: [rule(30)], recovery: false } });
      expect(off).toEqual({ status: 200, body: { rules: [rule(30)], recovery: false } });
      expect(await stored(first)).toEqual([{ notify_recovery: false }]);
      expect(await call(PATH, first)).toEqual({ status: 200, body: { rules: [rule(30)], recovery: false } });
      const [audit] = await auditsOf(first);
      expect(audit?.diff).toMatchObject({ before: { rules: [], recovery: null }, after: { rules: [rule(30)], recovery: false } });
    });

    it('a PUT without `recovery` (a client of before T-392) keeps the stored switch; a later one changes it', async () => {
      const kept = await call(PATH, first, { method: 'PUT', body: { rules: [] } });
      expect(kept).toEqual({ status: 200, body: { rules: [], recovery: false } });
      expect(await stored(first)).toEqual([{ notify_recovery: false }]);
      const on = await call(PATH, first, { method: 'PUT', body: { rules: [], recovery: true } });
      expect(on).toEqual({ status: 200, body: { rules: [], recovery: true } });
      expect(await stored(first)).toEqual([{ notify_recovery: true }]);
      const rows = await auditsOf(first);
      // the diff holds the keys that changed: the kept switch is not in the second entry, the third holds the switch only
      expect(rows.map((row) => row.diff)).toEqual([
        { before: { rules: [], recovery: null }, after: { rules: [rule(30)], recovery: false } },
        { before: { rules: [rule(30)] }, after: { rules: [] } },
        { before: { recovery: false }, after: { recovery: true } },
      ]);
    });

    it('a switch that is not a boolean is refused and changes nothing', async () => {
      for (const recovery of ['false', null, 0]) {
        const refused = await call(PATH, first, { method: 'PUT', body: { rules: [], recovery } });
        expect(refused.status).toBe(400);
        expect(errorOf(refused)).toMatchObject({ code: 'validation_failed', field: 'body.recovery' });
      }
      expect(await stored(first)).toEqual([{ notify_recovery: true }]);
    });

    it('one switch per member and company: another member, a limited member and another company are not touched', async () => {
      expect((await call(PATH, second, { method: 'PUT', body: { rules: [], recovery: false } })).body).toEqual({ rules: [], recovery: false });
      expect(await stored(second)).toEqual([{ notify_recovery: false }]);
      expect(await stored(first)).toEqual([{ notify_recovery: true }]);
      // the owner of B in B: a switch of their own, never visible from A
      expect((await call(PATH, bOwner, { org: b.orgId, method: 'PUT', body: { rules: [], recovery: false } })).body).toEqual({ rules: [], recovery: false });
      expect(await stored(bOwner, b)).toEqual([{ notify_recovery: false }]);
      const seenFromA = await db.tenant(a.orgId, (s) => s.query('SELECT user_id FROM user_notification_settings WHERE user_id = $1', [bOwner.userId]));
      expect(seenFromA).toEqual([]);
      const seenFromB = await db.tenant(b.orgId, (s) => s.query('SELECT user_id FROM user_notification_settings'));
      expect(seenFromB).toEqual([{ user_id: bOwner.userId }]);
    });

    it('a removal of the membership that commits while the PUT waits writes nothing and is never a foreign-key conflict', async () => {
      const leaving = await createPerson(db);
      await addMember(db, a, leaving, 'viewer');
      const pending = <T>(promise: Promise<T>): Promise<'pending' | 'done'> =>
        Promise.race([promise.then(() => 'done' as const, () => 'done' as const), new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 500))]);
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      let deleted: () => void = () => undefined;
      const deletedRow = new Promise<void>((resolve) => (deleted = resolve));
      const remover = db.tenant(a.orgId, async ({ query }) => {
        await query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [a.orgId, leaving.userId]);
        deleted();
        await held;
      });
      await deletedRow;
      const put = call(PATH, leaving, { method: 'PUT', body: { rules: [rule(30)], recovery: false } });
      // the request waits on the membership row (the share lock of the rights of a change, then FOR KEY SHARE before any write)
      expect(await pending(put)).toBe('pending');
      release();
      await remover;
      const answer = await put;
      // no member any more: the answer of any non-member (hidden company), never 409 from a foreign key of user_rules
      expect(answer.status).toBe(404);
      expect(errorOf(answer)['code']).toBe('not_found');
      expect(await stored(leaving)).toEqual([]);
      expect(await db.tenant(a.orgId, (s) => s.query('SELECT 1 FROM user_rules WHERE user_id = $1', [leaving.userId]))).toEqual([]);
    });

    it('the switch goes with the membership: a member who leaves takes it along', async () => {
      const leaving = await createPerson(db);
      await addMember(db, a, leaving, 'viewer');
      expect((await call(PATH, leaving, { method: 'PUT', body: { rules: [], recovery: false } })).status).toBe(200);
      expect(await stored(leaving)).toHaveLength(1);
      await db.tenant(a.orgId, (s) => s.query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [a.orgId, leaving.userId]));
      expect(await stored(leaving)).toEqual([]);
    });
  });
});
