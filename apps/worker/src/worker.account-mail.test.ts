// The account notices in the composition of startWorker (T-427, wired by T-430), every collaborator but the senders replaced: no database,
// broker or SMTP. With NOTIFIER_EMAIL=on startNotifier gets an AccountMailSender on the one mailer of the instance, and an ownership_email or
// telegram_moved_email row taken there is sent in the scope of its company with the recipient as the acting user. With NOTIFIER_EMAIL=off
// it gets none, like the invite letters, so those rows wait for an instance that has it (startNotifier and the consumer: index.test.ts).
import { randomBytes } from 'node:crypto';
import type * as DatabaseClient from '@dozor/database/client';
import type { MailMessage, SendResult } from '@dozor/mailer/mailer';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config.ts';
import { AccountMailSender } from './notifier/account/mail.ts';
import { OWNERSHIP_KIND, readAccountMessage, TELEGRAM_MOVED_KIND } from './notifier/account/payload.ts';
import type { TakenAccountRow } from './notifier/core/consumer.ts';
import { memoryLogger } from './notifier/core/fakes.test-support.ts';
import type { NotifierDeps } from './notifier/core/index.ts';
import { InviteMailSender } from './notifier/invite/mail.ts';

const h = vi.hoisted(() => ({
  notifier: null as NotifierDeps | null,
  scopes: [] as { orgId: string; userId: string | undefined }[],
  calls: [] as string[],
}));

const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const ORG = '01890000-0000-7000-8000-000000000001';
const PREVIOUS = '01890000-0000-7000-8000-0000000000b1';
const NEXT = '01890000-0000-7000-8000-0000000000b2';
const ADDRESSES: Readonly<Record<string, string>> = { [PREVIOUS]: 'previous@example.test', [NEXT]: 'next@example.test' };
const DOMAIN = 'notify.dozor.example';

vi.mock('./amqp/broker.ts', () => ({
  Broker: class {
    onConnect(): void {}
    start(): Promise<void> {
      return Promise.resolve();
    }
    close(): Promise<void> {
      return Promise.resolve();
    }
  },
}));
vi.mock('./notifier/core/index.ts', () => ({
  startNotifier: (deps: NotifierDeps) => {
    h.notifier = deps;
    return { stop: () => Promise.resolve(), relay: { stop: () => Promise.resolve() }, consumer: { stop: () => Promise.resolve() } };
  },
}));
// The scope of a company answers the statements of notifier/account/mail.ts: a verified account, the company, the other side a member.
vi.mock('@dozor/database/client', async (importOriginal) => ({
  // the parsing of the database URLs (loadConfig) stays real
  ...(await importOriginal<typeof DatabaseClient>()),
  createAppDatabase: () => ({
    tenant: (orgId: string, options: { readonly userId?: string }, fn: (scope: { query: (sql: string, values: readonly unknown[]) => Promise<unknown[]> }) => Promise<unknown>) => {
      h.scopes.push({ orgId, userId: options.userId });
      return fn({
        query: (sql, values) => {
          const id = String(values[values.length - 1]);
          if (sql.startsWith('SELECT email, email_verified_at FROM users')) return Promise.resolve([{ email: ADDRESSES[id], email_verified_at: new Date(NOW) }]);
          if (sql.startsWith('SELECT name FROM orgs')) return Promise.resolve([{ name: 'Acme' }]);
          if (sql.startsWith('SELECT u.name, u.email FROM users u JOIN memberships')) return Promise.resolve([{ name: 'Ivan', email: ADDRESSES[id] }]);
          return Promise.reject(new Error(`unexpected statement: ${sql}`));
        },
      });
    },
    close: () => Promise.resolve(),
  }),
  createSystemDatabase: () => ({ close: () => Promise.resolve() }),
}));

const { startWorker } = await import('./worker.ts');

const env = {
  DATABASE_URL: 'postgresql://dozor_app:app@127.0.0.1:54329/dozor',
  DATABASE_SYSTEM_URL: 'postgresql://dozor_system:system@127.0.0.1:54329/dozor',
  AMQP_URL: 'amqp://user:rabbit@127.0.0.1:56729/vhost',
  REDIS_URL: 'redis://:redis@127.0.0.1:63799',
  WORKER_SCHEDULER: 'off',
  WORKER_NOTIFIER: 'on',
  NOTIFIER_WEBHOOK: 'off',
  NOTIFIER_TELEGRAM: 'off',
  ENCRYPTION_KEY: `k1:active:${randomBytes(32).toString('base64')}`,
};
const smtp = {
  NOTIFIER_MESSAGE_ID_DOMAIN: DOMAIN,
  SMTP_HOST: 'smtp.example.com',
  SMTP_PORT: '587',
  SMTP_TLS: 'starttls',
  SMTP_USER: 'mailer',
  SMTP_PASSWORD: 'smtp-password',
  SMTP_FROM: 'alerts@dozor.example',
};

/** The one mailer of the instance: keeps what it sent and how often it was made and closed. */
function fakeMailer() {
  const sent: MailMessage[] = [];
  const made = vi.fn();
  const close = vi.fn(() => Promise.resolve());
  const mailer = {
    send: (message: MailMessage): Promise<SendResult> => {
      sent.push(message);
      return Promise.resolve({ status: 'sent', messageId: message.messageId, kind: message.kind });
    },
    close,
  };
  return { sent, made, close, factory: () => (made(), mailer) };
}

function row(kind: string, payload: unknown): TakenAccountRow {
  const message = readAccountMessage(kind, payload);
  if (message === null) throw new Error('not an account notice');
  return { orgId: ORG, id: '77', kind, message, attempts: 0, maxAttempts: 5, createdAtMs: NOW - 1000, dueAtMs: null, nowMs: NOW };
}

const signal = new AbortController().signal;

/** What startWorker gave startNotifier; throws when it was not called. */
function given(): NotifierDeps {
  if (h.notifier === null) throw new Error('startNotifier was not called');
  return h.notifier;
}

describe('startWorker: the account notices (T-430)', () => {
  it('NOTIFIER_EMAIL=on: startNotifier gets an AccountMailSender on the one mailer, and both kinds are sent with the Message-ID of the row', async () => {
    h.notifier = null;
    h.scopes.length = 0;
    const mail = fakeMailer();
    const worker = await startWorker(loadConfig({ ...env, NOTIFIER_EMAIL: 'on', ...smtp }), { logger: memoryLogger(), runner: null, mailer: mail.factory });
    try {
      const { accountMail, inviteMail, senders } = given();
      if (!(accountMail instanceof AccountMailSender)) throw new Error('no AccountMailSender was given to startNotifier');
      // next to the other mail of the instance: the email channel and the invite letters
      expect(senders.email).toBeDefined();
      expect(inviteMail).toBeInstanceOf(InviteMailSender);
      expect(mail.made).toHaveBeenCalledTimes(1);

      const ownership = { v: 1, recipient: 'new_owner', previousOwnerId: PREVIOUS, newOwnerId: NEXT, locale: 'en' };
      await expect(accountMail.handle(row(OWNERSHIP_KIND, ownership), signal)).resolves.toEqual({ kind: 'sent' });
      await expect(accountMail.handle(row(TELEGRAM_MOVED_KIND, { v: 1, userId: PREVIOUS, locale: 'ru' }), signal)).resolves.toEqual({ kind: 'sent' });
      expect(h.scopes).toEqual([
        { orgId: ORG, userId: NEXT },
        { orgId: ORG, userId: PREVIOUS },
      ]);
      expect(mail.sent.map((message) => ({ to: message.to, messageId: message.messageId, kind: message.kind }))).toEqual([
        { to: ADDRESSES[NEXT], messageId: `<dozor-77@${DOMAIN}>`, kind: 'auth' },
        { to: ADDRESSES[PREVIOUS], messageId: `<dozor-77@${DOMAIN}>`, kind: 'auth' },
      ]);
    } finally {
      await worker.close(10);
    }
    // the account sender shares the mailer: it closes once, with the worker
    expect(mail.close).toHaveBeenCalledTimes(1);
  });

  it('NOTIFIER_EMAIL=off: no account sender (nor an invite one), so those rows wait for an instance with e-mail; no mailer is made', async () => {
    h.notifier = null;
    const mail = fakeMailer();
    const worker = await startWorker(loadConfig({ ...env, NOTIFIER_EMAIL: 'off' }), { logger: memoryLogger(), runner: null, mailer: mail.factory });
    try {
      const { accountMail, inviteMail, senders } = given();
      expect(accountMail).toBeNull();
      expect(inviteMail).toBeNull();
      expect(senders.email).toBeUndefined();
      expect(mail.made).not.toHaveBeenCalled();
    } finally {
      await worker.close(10);
    }
  });
});
