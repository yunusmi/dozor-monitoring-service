// Account notices (T-427) against the database of the slot (DOZOR_IT_SLOT): the rows the API writes (ownership_email: the two letters of
// a transfer, as apps/api/src/modules/orgs/ownership-mail.ts writes them in the transaction of the transfer, T-420; telegram_moved_email:
// the payload T-425 will write) are sent by the real relay, take and sender; two consumers get every claim twice. The CHECKs of migration
// 0004-20 refuse every other shape when the app writes it. The broker is replaced by a list, the mailer by a recorder that can be down.
import { randomUUID } from 'node:crypto';
import { DbError, uuidv7 } from '@dozor/database/client';
import { type MailMessage, MailerError, type SendResult } from '@dozor/mailer/mailer';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany, type System, systemDatabase } from '../../integration/support.ts';
import { DeliveryConsumer, type MessageHandler } from '../core/consumer.ts';
import { memoryLogger } from '../core/fakes.test-support.ts';
import { OutboxRelay } from '../core/relay.ts';
import { type AccountRunner, AccountMailSender } from './mail.ts';

let app: App;
let system: System;
// The AppDatabase of the worker is the runner of the sender.
const runnerOf = (database: App): AccountRunner => database;

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});

afterAll(async () => {
  // the rows this file left pending (the CHECK tests) are nobody else's business
  await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE status = 'pending' AND kind IN ('ownership_email', 'telegram_moved_email')"));
  await app.close();
  await system.close();
});

beforeEach(async () => {
  // Rows of earlier tests and runs in this slot are final: the relay of a test sees only its own.
  await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE status = 'pending'"));
});

interface Person {
  readonly id: string;
  readonly address: string;
}

/** An account (verified address unless `verified` is false), a member of `c` with `role` when given. */
async function person(c: Company | null, role: 'owner' | 'admin' | null, options: { name?: string | null; verified?: boolean; locale?: 'ru' | 'en' } = {}): Promise<Person> {
  const id = uuidv7();
  const address = `acct-${randomUUID().slice(0, 8)}@example.test`;
  await app.user(id, ({ query }) =>
    query('INSERT INTO users (id, email, email_verified_at, name, locale, timezone) VALUES ($1, $2, $3, $4, $5, $6)', [
      id,
      address,
      options.verified === false ? null : new Date(Date.now() - 86_400_000),
      options.name === undefined ? `Person ${id.slice(-4)}` : options.name,
      options.locale ?? 'ru',
      'Europe/Moscow',
    ]),
  );
  if (c !== null && role !== null) {
    await app.tenant(c.orgId, { userId: id }, ({ query }) =>
      query(`INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, $3, 'all', '{}')`, [c.orgId, id, role]),
    );
  }
  return { id, address };
}

/** Writes one outbox row of `kind` in the scope of the company, as the API does; the id of the row, or the constraint that refused it. */
async function write(c: Company, kind: string, payload: unknown): Promise<string> {
  return app
    .tenant(c.orgId, async ({ query }) => {
      const [row] = await query('INSERT INTO outbox (org_id, kind, payload) VALUES ($1, $2, $3::jsonb) RETURNING id', [c.orgId, kind, JSON.stringify(payload)]);
      return String(row?.['id']);
    })
    .catch((error: unknown) => {
      if (error instanceof DbError && error.code === 'check_violation') return `refused ${String(error.constraint)}`;
      throw error;
    });
}

/** The two letters of a transfer from `previous` to `next`, as ownershipLetters + ownershipPayload of the API build them, in one transaction. */
async function transferLetters(c: Company, previous: Person, next: Person, locales: { previous: 'ru' | 'en'; next: 'ru' | 'en' } = { previous: 'ru', next: 'ru' }): Promise<string[]> {
  const ids = { previousOwnerId: previous.id, newOwnerId: next.id };
  return app.tenant(c.orgId, async ({ query }) => {
    const rows: string[] = [];
    for (const letter of [
      { v: 1, recipient: 'previous_owner', ...ids, locale: locales.previous },
      { v: 1, recipient: 'new_owner', ...ids, locale: locales.next },
    ]) {
      const [row] = await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'ownership_email', $2::jsonb) RETURNING id", [c.orgId, JSON.stringify(letter)]);
      rows.push(String(row?.['id']));
    }
    return rows;
  });
}

/** One relay whose publishes are kept, two consumers that each process every claim twice; `down` makes the mail server fail. */
function instances() {
  const sent: MailMessage[] = [];
  const logger = memoryLogger();
  const server = { down: false, tries: 0 };
  const mailer = {
    send: (message: MailMessage): Promise<SendResult> => {
      server.tries += 1;
      if (server.down) return Promise.reject(new MailerError('timeout', { outcome: 'temporary', stage: 'connect' }));
      sent.push(message);
      return Promise.resolve({ status: 'sent', messageId: message.messageId, kind: message.kind });
    },
  };
  const consumer = () => {
    const fail: MessageHandler = { handle: () => Promise.resolve({ kind: 'failed', reason: 'not_here' }) };
    return new DeliveryConsumer({
      system,
      broker: { onConnect: () => undefined },
      logger,
      handlers: { fanout: fail, channels: {}, account: new AccountMailSender({ app: runnerOf(app), mailer, messageIdDomain: 'notify.example.test' }) },
    });
  };
  const consumers = [consumer(), consumer()];
  const bodies: Buffer[] = [];
  const relay = new OutboxRelay({
    system,
    logger,
    broker: {
      connected: true,
      publish: (messages) => {
        for (const message of messages) bodies.push(message.body);
        return Promise.resolve();
      },
    },
  });
  async function pass(): Promise<void> {
    await relay.tick();
    const batch = bodies.splice(0);
    await Promise.all(batch.flatMap((body) => consumers.flatMap((one) => [one.process(body), one.process(body)])));
  }
  return { sent, logger, server, pass };
}

const rowOf = async (c: Company, id: string): Promise<{ status: unknown; attempts: unknown }> => {
  const [row] = await app.tenant(c.orgId, async ({ query }) => query('SELECT status, attempts FROM outbox WHERE org_id = $1 AND id = $2', [c.orgId, id]));
  return { status: row?.['status'], attempts: row?.['attempts'] };
};

/** The backoff is over (see invite.integration.ts backoffOver): the attempt and its end move back by the delay and 5 s. */
const backoffOver = (id: string): Promise<unknown> =>
  system.system(async ({ query }) =>
    query(
      `UPDATE outbox SET last_attempt_at = last_attempt_at - shift, next_retry_at = next_retry_at - shift
         FROM (SELECT interval '1 millisecond' * (retry_delay_ms + 5000) AS shift FROM outbox WHERE id = $1) AS moved
        WHERE id = $1`,
      [id],
    ),
  );

describe('ownership_email through the outbox', () => {
  it('both letters of a transfer leave once each, in the language of each account, naming the other side and the company', async () => {
    const c = await createCompany(app, 0);
    const previous = await person(c, 'admin', { name: 'Иван Прежний' });
    const next = await person(c, 'owner', { name: 'Mary New', locale: 'en' });
    const [toPrevious, toNext] = await transferLetters(c, previous, next, { previous: 'ru', next: 'en' });
    const run = instances();
    await run.pass();
    expect(run.server.tries).toBe(2);
    const byAddress = new Map(run.sent.map((m) => [m.to, m]));
    expect(byAddress.get(previous.address)?.text).toBe(
      'Вы передали владение компанией «Worker IT» пользователю Mary New. Теперь вы админ. Если это были не вы — смените пароль и свяжитесь с новым владельцем.',
    );
    expect(byAddress.get(next.address)?.text).toBe('Иван Прежний transferred the ownership of "Worker IT" to you. You are the owner now.');
    expect(byAddress.get(previous.address)?.messageId).toBe(`<dozor-${String(toPrevious)}@notify.example.test>`);
    expect(byAddress.get(next.address)?.kind).toBe('auth');
    expect(await rowOf(c, String(toPrevious))).toEqual({ status: 'sent', attempts: 1 });
    expect(await rowOf(c, String(toNext))).toEqual({ status: 'sent', attempts: 1 });
    const logged = JSON.stringify(run.logger.lines);
    for (const secret of [previous.address, next.address, previous.id, next.id, 'Иван', 'Mary', 'Worker IT']) expect(logged).not.toContain(secret);
  });

  it('SMTP down: the letter waits with a backoff and leaves at the next attempt, once', async () => {
    const c = await createCompany(app, 0);
    const previous = await person(c, 'admin');
    const next = await person(c, 'owner');
    const rows = await transferLetters(c, previous, next);
    const run = instances();
    run.server.down = true;
    await run.pass();
    expect(run.sent).toEqual([]);
    expect(run.server.tries).toBe(2);
    for (const id of rows) expect(await rowOf(c, id)).toEqual({ status: 'pending', attempts: 1 });
    run.server.down = false;
    for (const id of rows) await backoffOver(id);
    await run.pass();
    expect(run.sent.map((m) => m.to).sort()).toEqual([previous.address, next.address].sort());
    for (const id of rows) expect(await rowOf(c, id)).toEqual({ status: 'sent', attempts: 2 });
  });

  it('a former owner removed from the company before the letter left still gets it; the new owner gets one without the name', async () => {
    const c = await createCompany(app, 0);
    const previous = await person(c, 'admin', { name: 'Removed Person' });
    const next = await person(c, 'owner');
    await transferLetters(c, previous, next);
    await app.tenant(c.orgId, ({ query }) => query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [c.orgId, previous.id]));
    const run = instances();
    await run.pass();
    const byAddress = new Map(run.sent.map((m) => [m.to, m.text]));
    expect(byAddress.get(previous.address)).toContain('«Worker IT»');
    expect(byAddress.get(next.address)).toBe('Бывший владелец передал вам владение компанией «Worker IT». Теперь вы владелец.');
  });

  it('a recipient without a verified address or without an account: written expired, nothing sent', async () => {
    const c = await createCompany(app, 0);
    const previous = await person(c, 'admin', { verified: false });
    const next = await person(c, 'owner');
    const unverified = await write(c, 'ownership_email', { v: 1, recipient: 'previous_owner', previousOwnerId: previous.id, newOwnerId: next.id, locale: 'ru' });
    const nobody = await write(c, 'ownership_email', { v: 1, recipient: 'new_owner', previousOwnerId: previous.id, newOwnerId: uuidv7(), locale: 'en' });
    const run = instances();
    await run.pass();
    expect(run.sent).toEqual([]);
    expect(run.server.tries).toBe(0);
    expect(await rowOf(c, unverified)).toEqual({ status: 'expired', attempts: 0 });
    expect(await rowOf(c, nobody)).toEqual({ status: 'expired', attempts: 0 });
    const reasons = run.logger.lines.filter((l) => l.event === 'notifier.cancelled').map((l) => l.fields['reason']);
    expect(reasons.sort()).toEqual(['address_unverified', 'recipient_gone']);
  });
});

describe('telegram_moved_email through the outbox', () => {
  it('the account gets the letter at its address, also when it is not a member of the company of the row', async () => {
    const c = await createCompany(app, 0);
    const member = await person(c, 'owner', { locale: 'en' });
    const outsider = await person(null, null);
    const toMember = await write(c, 'telegram_moved_email', { v: 1, userId: member.id, locale: 'en' });
    const toOutsider = await write(c, 'telegram_moved_email', { v: 1, userId: outsider.id, locale: 'ru' });
    const run = instances();
    await run.pass();
    const byAddress = new Map(run.sent.map((m) => [m.to, m]));
    expect(byAddress.get(member.address)?.subject).toBe('Telegram disconnected from your Dozor account');
    expect(byAddress.get(outsider.address)?.text).toBe(
      'Telegram отключён от вашего аккаунта Dozor: его привязали к другому аккаунту. Если это были не вы — войдите в Dozor и привяжите Telegram заново.',
    );
    expect(await rowOf(c, toMember)).toEqual({ status: 'sent', attempts: 1 });
    expect(await rowOf(c, toOutsider)).toEqual({ status: 'sent', attempts: 1 });
  });
});

describe('the CHECKs of 0004-20 (written by the app, as the API writes)', () => {
  it('ownership_email: exactly {v, recipient, previousOwnerId, newOwnerId, locale}', async () => {
    const c = await createCompany(app, 0);
    const a = uuidv7();
    const b = uuidv7();
    const good = { v: 1, recipient: 'previous_owner', previousOwnerId: a, newOwnerId: b, locale: 'ru' };
    expect(await write(c, 'ownership_email', good)).toMatch(/^\d+$/);
    expect(await write(c, 'ownership_email', { ...good, recipient: 'new_owner', locale: 'en' })).toMatch(/^\d+$/);
    for (const bad of [
      { ...good, email: 'x@example.test' },
      { ...good, name: 'Иван' },
      { ...good, v: 2 },
      { ...good, v: '1' },
      { ...good, recipient: 'owner' },
      { ...good, recipient: null },
      { ...good, previousOwnerId: a.toUpperCase() },
      { ...good, newOwnerId: 42 },
      { ...good, newOwnerId: a },
      { ...good, locale: 'de' },
      { v: 1, recipient: 'previous_owner', previousOwnerId: a, newOwnerId: b },
      { v: 1, recipient: 'previous_owner', newOwnerId: b, locale: 'ru' },
      {},
    ]) {
      expect(await write(c, 'ownership_email', bad), JSON.stringify(bad)).toBe('refused outbox_ownership_check');
    }
  });

  it('telegram_moved_email: exactly {v, userId, locale}; no Telegram id, no address, no other account', async () => {
    const c = await createCompany(app, 0);
    const good = { v: 1, userId: uuidv7(), locale: 'en' };
    expect(await write(c, 'telegram_moved_email', good)).toMatch(/^\d+$/);
    for (const bad of [
      { ...good, telegramId: '123456789' },
      { ...good, email: 'x@example.test' },
      { ...good, otherUserId: uuidv7() },
      { ...good, v: 0 },
      { ...good, userId: 'me' },
      { ...good, locale: 'RU' },
      { v: 1, userId: good.userId },
      { v: 1, locale: 'ru' },
    ]) {
      expect(await write(c, 'telegram_moved_email', bad), JSON.stringify(bad)).toBe('refused outbox_telegram_moved_check');
    }
  });

  it('every other kind keeps its own rule: an unknown kind is refused', async () => {
    const c = await createCompany(app, 0);
    expect(await write(c, 'account_email', { v: 1 })).toBe('refused outbox_kind_check');
    expect(await write(c, 'notify', { x: 1 })).toMatch(/^\d+$/);
  });
});
