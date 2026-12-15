// The Telegram channel started by startWorker (T-300) against the dev stand, with a fake Telegram (deps.telegramFetch: nothing leaves the
// process): the incident engine writes a notify row, the relay and the fan-out turn it into one telegram delivery for the channel with a
// bot of its own, and the TelegramSender sends it with that bot (its token decrypted from the company's secret) to the chat and topic of
// the channel. INTERIM Q-114: the channel of the shared bot routed next to it gets nothing (reported as a code in the fan-out problems),
// the shared token set in TELEGRAM_BOT_TOKEN is never used (a delivery to that channel that reaches the sender anyway fails with
// telegram.no_shared_bot: the composition gives the sender no shared token). A chat that refuses marks the X8 banner (telegram_chat_problems) and the
// delivery waits for the next try. T-301: the «Беру» button is signed under the keyring of the worker (ENCRYPTION_KEY), which the API
// shares; TELEGRAM_CALLBACK_KEYS is no longer read by the worker (set here on purpose, it changes nothing).
import { randomBytes } from 'node:crypto';
import { encrypt } from '@dozor/crypto/envelope';
import { decodeTelegramCallback, verifyTelegramCallback } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.ts';
import { IncidentEngine } from '../incidents/engine.ts';
import type { RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import { memoryLogger } from '../notifier/core/fakes.test-support.ts';
import { CHAT_REFUSED_RETRY_MS, type TelegramFetch } from '../notifier/telegram/index.ts';
import { ResultWriter } from '../results/writer.ts';
import type { RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { startWorker } from '../worker.ts';
import { AMQP_URL, type App, appDatabase, type Company, createCompany, DATABASE, REDIS_URL, removeAllChecks, type System, systemDatabase, waitFor } from './support.ts';

const KEY = `k1:active:${randomBytes(32).toString('base64')}`;
/** The T-053 variable, still set in some environments: the worker of T-301 ignores it (never signs with it, never logs it). */
const CALLBACK_KEY = randomBytes(32).toString('base64');
const SHARED = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ';
const COMPANY = '987654321:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsawZ';
const COMPANY_CHAT = '-1001234567890';
const SHARED_CHAT = '-1009876543210';

let app: App;
let system: System;
beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
afterAll(async () => {
  await app.close();
  await system.close();
});
beforeEach(async () => {
  // rows of earlier runs in this slot are final: only the rows of the test are delivered
  await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE status = 'pending'"));
  await removeAllChecks(app, system);
});

const env = (over: Record<string, string> = {}) => ({
  DATABASE_URL: `postgresql://dozor_app:dev-only-app@127.0.0.1:54329/${DATABASE}`,
  DATABASE_SYSTEM_URL: `postgresql://dozor_system:dev-only-system@127.0.0.1:54329/${DATABASE}`,
  AMQP_URL,
  REDIS_URL,
  WORKER_SCHEDULER: 'off',
  WORKER_NOTIFIER: 'on',
  NOTIFIER_EMAIL: 'off',
  NOTIFIER_WEBHOOK: 'off',
  NOTIFIER_TELEGRAM: 'on',
  ENCRYPTION_KEY: KEY,
  TELEGRAM_CALLBACK_KEYS: CALLBACK_KEY,
  // set on purpose: while Q-114 is open it must never be used
  TELEGRAM_BOT_TOKEN: SHARED,
  PUBLIC_URL: 'https://app.dozor.example',
  ...over,
});

interface Call {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

/** A fake Bot API: keeps every request and answers with `answer` (changeable during the test). */
function fakeTelegram(answer: { status: number; body: unknown } = { status: 200, body: { ok: true, result: { message_id: 1 } } }) {
  const calls: Call[] = [];
  const state = { answer };
  const fetch: TelegramFetch = (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
    return Promise.resolve(new Response(JSON.stringify(state.answer.body), { status: state.answer.status }));
  };
  return { calls, state, fetch };
}

const INTERVAL_MS = 30_000;
const fail: RunResult = { outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null };

function jobOf(c: Company, checkId: string, location: 'fra' | 'hel', slotAt: number): RunJob {
  return { v: 1, key: runKey(c.orgId, checkId, c.envId, location, slotAt), orgId: c.orgId, checkId, envId: c.envId, location, kind: 'http', slotAt, expiresAt: slotAt + INTERVAL_MS, timeoutMs: 2_000 };
}

/**
 * A company with two telegram channels routed for critical messages: one with a bot of its own (the secret `telegram-bot-token`, its common
 * value encrypted with the keyring of the worker) and one of the shared Dozor bot. Its check opens an incident: one notify row.
 */
async function openedIncident(): Promise<{ c: Company; companyBot: string; sharedBot: string }> {
  const c = await createCompany(app, 1);
  const check = c.checkIds[0]!;
  const companyBot = uuidv7();
  const sharedBot = uuidv7();
  const secretId = uuidv7();
  const keyring = parseKeyring(KEY);
  await app.tenant(c.orgId, async ({ query }) => {
    await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, check, new Date(Date.now() + 3_600_000)]);
    await query("INSERT INTO secrets (org_id, id, name, type) VALUES ($1, $2, 'telegram-bot-token', 'token')", [c.orgId, secretId]);
    const valueEnc = encrypt(keyring, { purpose: 'secret-value', orgId: c.orgId, secretId, environmentId: null }, new Secret(COMPANY));
    await query('INSERT INTO secret_values (org_id, id, secret_id, env_id, value_enc) VALUES ($1, $2, $3, NULL, $4)', [c.orgId, uuidv7(), secretId, valueEnc]);
    await query("INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'telegram', 'On call', $3::jsonb)", [
      c.orgId,
      companyBot,
      JSON.stringify({ chat_id: COMPANY_CHAT, topic_id: 7, bot_token: { secret: 'telegram-bot-token' } }),
    ]);
    await query("INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'telegram', 'Shared', $3::jsonb)", [
      c.orgId,
      sharedBot,
      JSON.stringify({ chat_id: SHARED_CHAT }),
    ]);
    await query("INSERT INTO routes (org_id, event, channel_id) VALUES ($1, 'critical', $2), ($1, 'critical', $3)", [c.orgId, companyBot, sharedBot]);
  });
  const base = Math.floor((Date.now() - 3_600_000) / INTERVAL_MS) * INTERVAL_MS;
  let clock = 0;
  const writer = new ResultWriter(app, { engine: new IncidentEngine({ logger: silentLogger }), now: () => clock });
  for (const n of [0, 1]) {
    const at = base + n * INTERVAL_MS;
    clock = at + 1_000;
    for (const location of ['fra', 'hel'] as const) await writer.write(jobOf(c, check, location, at), fail, new Date(at + 100));
  }
  const parents = await app.tenant(c.orgId, async ({ query }) => query("SELECT id FROM outbox WHERE kind = 'notify' ORDER BY id"));
  expect(parents).toHaveLength(1);
  return { c, companyBot, sharedBot };
}

const rowsOf = async (c: Company) =>
  app.tenant(c.orgId, async ({ query }) => query('SELECT id, status, payload, attempts, next_retry_at FROM outbox ORDER BY id'));
const bannerOf = async (c: Company) => app.tenant(c.orgId, async ({ query }) => query('SELECT channel_id, problem FROM telegram_chat_problems'));

describe('Telegram wiring (T-300)', () => {
  it('a telegram channel with its own bot gets the message from that bot; the shared bot channel nothing (INTERIM Q-114)', async () => {
    const { c, companyBot } = await openedIncident();
    const telegram = fakeTelegram();
    const logger = memoryLogger();
    const worker = await startWorker(loadConfig(env()), { logger, runner: null, relayTickMs: 50, telegramFetch: telegram.fetch });
    try {
      await waitFor(async () => {
        const all = await rowsOf(c);
        return all.length === 2 && all.every((row) => row['status'] === 'sent');
      }, 20_000, 'the notify row and its telegram delivery to be sent').catch(async (error: unknown) => {
        const seen = (await rowsOf(c)).map((row) => row['status']);
        throw new Error(`${error instanceof Error ? error.message : 'timeout'}: ${JSON.stringify({ seen, events: logger.events() })}`);
      });
      const child = (await rowsOf(c))[1]?.['payload'];
      expect(child).toMatchObject({ source: 'delivery', channel: 'telegram', target: { type: 'channel', channelId: companyBot } });
      // one request, with the company bot, to the chat and topic of the channel, with «Беру» and «Открыть»
      expect(telegram.calls).toHaveLength(1);
      expect(telegram.calls[0]?.url).toBe(`https://api.telegram.org/bot${COMPANY}/sendMessage`);
      expect(telegram.calls[0]?.body).toMatchObject({ chat_id: COMPANY_CHAT, message_thread_id: 7, parse_mode: 'HTML' });
      const keyboard = (telegram.calls[0]?.body['reply_markup'] as { inline_keyboard: { text: string; callback_data?: string }[][] }).inline_keyboard[0] ?? [];
      expect(keyboard.map((button) => button.text)).toEqual(['Беру', 'Открыть']);
      // T-301: the button verifies under the keyring the API has, as a chat button of this company, and not under the legacy key
      const claim = decodeTelegramCallback(keyboard[0]?.callback_data);
      expect(claim).toMatchObject({ format: 'keyring', kind: 'chat', orgId: c.orgId });
      expect(claim !== null && verifyTelegramCallback(parseKeyring(KEY), claim, null)).toBe(true);
      expect(claim !== null && verifyTelegramCallback(parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`), claim, null, [Buffer.from(CALLBACK_KEY, 'base64')])).toBe(false);
      expect(telegram.calls.some((call) => call.url.includes(SHARED) || call.body['chat_id'] === SHARED_CHAT)).toBe(false);
      // the shared bot channel is reported as a code (the policy of the test company has no on-call targets: that is the other code);
      // the start says the shared bot is off
      const problems = logger.lines.find((line) => line.event === 'notifier.fanout_problems')?.fields['problems'];
      expect(problems).toEqual(['notifier.nobody.no_targets', 'notifier.telegram_shared_bot_channel']);
      expect(logger.lines.find((line) => line.event === 'notifier.telegram_shared_bot_off')).toMatchObject({ level: 'warn', fields: { question: 'Q-114', use: 'none' } });
      expect(logger.lines.find((line) => line.event === 'worker.started')?.fields['notifier']).toMatchObject({ telegram: true, email: false, webhook: false });
      expect(await bannerOf(c)).toEqual([]);
      // the log carries keys and codes only: no token, no chat, no title
      const logged = JSON.stringify(logger.lines);
      for (const secret of [SHARED, COMPANY, COMPANY_CHAT, SHARED_CHAT, 'gateway', CALLBACK_KEY]) expect(logged).not.toContain(secret);
    } finally {
      await worker.close(1_000);
    }
  });

  it('a delivery to the shared bot channel that reaches the sender anyway fails (telegram.no_shared_bot): the second Q-114 guard', async () => {
    // A row the fan-out would not write today (an older fan-out, or a channel that lost its own bot after the fan-out): the sender is
    // the second line, it got no shared token from the composition (sharedBotTokenFor), although TELEGRAM_BOT_TOKEN is set.
    const { c, sharedBot } = await openedIncident();
    await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE org_id = $1 AND status = 'pending'", [c.orgId]));
    const id = await app.tenant(c.orgId, async ({ query }) => {
      const [incident] = await query('SELECT id FROM incidents');
      const incidentId = String(incident?.['id']);
      const payload = {
        v: 1,
        source: 'delivery',
        parent: '1',
        key: `shared-${incidentId}`,
        channel: 'telegram',
        event: 'critical',
        subject: { type: 'incident', incidentId, envId: c.envId, severity: 'critical', reason: 'opened', audience: 'step0' },
        target: { type: 'channel', channelId: sharedBot },
        cancelOnAck: false,
      };
      const [row] = await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb) RETURNING id", [c.orgId, JSON.stringify(payload)]);
      return String(row?.['id']);
    });
    const statusOf = async () => (await rowsOf(c)).find((row) => String(row['id']) === id)?.['status'];
    const telegram = fakeTelegram();
    const logger = memoryLogger();
    const worker = await startWorker(loadConfig(env()), { logger, runner: null, relayTickMs: 50, telegramFetch: telegram.fetch });
    try {
      await waitFor(async () => (await statusOf()) !== 'pending', 20_000, 'the shared bot delivery to be decided').catch((error: unknown) => {
        throw new Error(`${error instanceof Error ? error.message : 'timeout'}: ${JSON.stringify(logger.events())}`);
      });
      expect(await statusOf()).toBe('failed');
      expect(logger.lines.find((line) => line.event === 'notifier.telegram_unusable')?.fields['reason']).toBe('telegram.no_shared_bot');
      expect(telegram.calls).toEqual([]);
      const logged = JSON.stringify(logger.lines);
      for (const secret of [SHARED, COMPANY, COMPANY_CHAT, SHARED_CHAT, 'gateway', CALLBACK_KEY]) expect(logged).not.toContain(secret);
    } finally {
      await worker.close(1_000);
    }
  });

  it('a chat that refuses marks the X8 banner of its channel and the delivery waits for the next try (15 min)', async () => {
    const { c, companyBot } = await openedIncident();
    const telegram = fakeTelegram({ status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot was kicked from the supergroup chat' } });
    const logger = memoryLogger();
    const worker = await startWorker(loadConfig(env()), { logger, runner: null, relayTickMs: 50, telegramFetch: telegram.fetch });
    try {
      await waitFor(async () => (await bannerOf(c)).length === 1, 20_000, 'the banner of the refusing chat').catch((error: unknown) => {
        throw new Error(`${error instanceof Error ? error.message : 'timeout'}: ${JSON.stringify(logger.events())}`);
      });
      expect(await bannerOf(c)).toEqual([{ channel_id: companyBot, problem: 'bot_removed' }]);
      await waitFor(async () => (await rowsOf(c))[1]?.['attempts'] === 1, 10_000, 'the attempt to be written');
      const child = (await rowsOf(c))[1];
      expect(child?.['status']).toBe('pending');
      const next = child?.['next_retry_at'];
      expect(next instanceof Date ? next.getTime() - Date.now() : Number.NaN).toBeGreaterThan(CHAT_REFUSED_RETRY_MS - 60_000);
      expect(telegram.calls).toHaveLength(1);
      expect(logger.events()).toContain('notifier.telegram_chat_refused');
      expect(JSON.stringify(logger.lines)).not.toContain(COMPANY_CHAT);
    } finally {
      await worker.close(1_000);
    }
  });

  it('NOTIFIER_TELEGRAM=off: the delivery is written but waits for an instance with the sender; nothing is sent', async () => {
    const { c } = await openedIncident();
    const telegram = fakeTelegram();
    const logger = memoryLogger();
    const worker = await startWorker(loadConfig(env({ NOTIFIER_TELEGRAM: 'off' })), { logger, runner: null, relayTickMs: 50, telegramFetch: telegram.fetch });
    try {
      await waitFor(() => Promise.resolve(logger.events().includes('notifier.no_sender')), 20_000, 'the delivery to find no sender here');
      const rows = await rowsOf(c);
      expect(rows.map((row) => row['status'])).toEqual(['sent', 'pending']);
      expect(rows[1]?.['payload']).toMatchObject({ channel: 'telegram' });
      expect(telegram.calls).toEqual([]);
      expect(logger.events()).not.toContain('notifier.telegram_shared_bot_off');
    } finally {
      await worker.close(1_000);
    }
  });
});
