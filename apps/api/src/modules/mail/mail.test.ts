// One SMTP mailer per API process (T-251): sign-in mail and the mail of status page subscriptions share the transport of the mail module,
// which is made once and closed once at shutdown. No database and no mail server: the transport is a recorder.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import type { MailerConfig, MailMessage, SendResult } from '@dozor/mailer/mailer';
import { afterEach, describe, expect, it } from 'vitest';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { defineAuthCore } from '../auth/core.ts';
import type { AuthMailer } from '../auth/mail.ts';
import { authCore } from '../auth/module.ts';
import { PROCESS_MAILER_SLOTS as AUTH_PROCESS_MAILER_SLOTS, authSettingsFromEnv } from '../auth/settings.ts';
import { AUTH_MAIL } from '../auth/tokens.ts';
import type { SubscriptionMailer } from '../public/mail.ts';
import { apiModule as publicApiModule, publicModule } from '../public/module.ts';
import { SUBSCRIPTION_MAILER } from '../public/public.controller.ts';
import { publicSettingsFromEnv } from '../public/settings.ts';
import { defineMailModule, mailDomain, mailerConfig, PROCESS_MAILER_SLOTS as MAILER_PROCESS_MAILER_SLOTS, ProcessMailer } from './mailer.ts';
import { checkMailerShares, checkProcessMailerShares, type MailerShare, PROCESS_MAILER_SLOTS } from './shares.ts';
import { apiModule, processMail } from './module.ts';

const PASSWORD = 'smtp-secret-pa55word';
const settings = authSettingsFromEnv({ SMTP_URL: `smtp://mailer:${PASSWORD}@smtp.example.com:587`, MAIL_FROM: 'noreply@mail.dozor.example' });
const smtp = settings.smtp;
if (smtp === null) throw new Error('the test settings have SMTP');

/** A factory of recording transports: every mailer it made, what each sent, how often each was closed. */
function transports() {
  const made: { config: MailerConfig; sent: MailMessage[]; closed: number }[] = [];
  const make = (config: MailerConfig) => {
    const one = { config, sent: [] as MailMessage[], closed: 0 };
    made.push(one);
    return {
      send: (message: MailMessage): Promise<SendResult> => {
        one.sent.push(message);
        return Promise.resolve({ status: 'sent', messageId: message.messageId, kind: message.kind });
      },
      close: (): Promise<void> => {
        one.closed += 1;
        return Promise.resolve();
      },
    };
  };
  return { made, make };
}

const database = { models: {}, close: () => Promise.resolve() } as unknown as ApiDatabase;
let app: INestApplication | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

async function start(modules: Parameters<typeof createApi>[0]['modules']): Promise<INestApplication> {
  app = await createApi({
    database,
    keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
    logger: createLogger(() => undefined),
    modules,
    limits: { address: { limit: 1000, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 } },
  });
  return app;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('one SMTP mailer per process (T-251)', () => {
  it('sign-in and subscription mail hold the same transport: made once, both send through it, closed once at shutdown', async () => {
    const t = transports();
    const mail = defineMailModule(smtp, t.make);
    const core = defineAuthCore({ settings, mail, sessionEvents: { sessionEnded: () => undefined } });
    const started = await start([
      { name: 'auth-core', module: core },
      { name: 'public', module: publicModule({ settings: publicSettingsFromEnv({}, smtp), mail }) },
    ]);
    expect(t.made).toHaveLength(1);
    started.get<AuthMailer>(AUTH_MAIL, { strict: false }).send({ kind: 'password_changed', to: 'a@example.test', locale: 'ru' });
    started.get<SubscriptionMailer>(SUBSCRIPTION_MAILER, { strict: false }).send({ to: 'b@example.test', pageName: 'Acme', confirmUrl: 'https://s/c', unsubscribeUrl: 'https://s/u' });
    await flush();
    expect(t.made[0]?.sent.map((m) => [m.to, m.kind])).toEqual([
      ['a@example.test', 'auth'],
      ['b@example.test', 'notification'],
    ]);
    expect(t.made[0]?.sent.map((m) => m.messageId.replace(/^<(\w+)-[^@]+@/, '<$1@'))).toEqual(['<auth@mail.dozor.example>', '<status@mail.dozor.example>']);
    await started.close();
    app = null;
    expect(t.made[0]?.closed).toBe(1);
  });

  it('two mail modules are two transports: sharing comes from importing the same class', async () => {
    const t = transports();
    const core = defineAuthCore({ settings, mail: defineMailModule(smtp, t.make), sessionEvents: { sessionEnded: () => undefined } });
    await start([
      { name: 'auth-core', module: core },
      { name: 'public', module: publicModule({ settings: publicSettingsFromEnv({}, smtp), mail: defineMailModule(smtp, t.make) }) },
    ]);
    expect(t.made).toHaveLength(2);
  });

  it('the modules of the process import the one processMail, which is discovered as `mail`', () => {
    const imports = (module: unknown): unknown[] => (Reflect.getMetadata('imports', module as object) as unknown[] | undefined) ?? [];
    expect(apiModule).toEqual({ name: 'mail', module: processMail });
    expect(imports(authCore)).toContain(processMail);
    expect(imports(publicApiModule.module)).toContain(processMail);
  });

  it('without SMTP_URL there is no transport: both senders log that mail is not configured', async () => {
    const lines: string[] = [];
    const none = authSettingsFromEnv({});
    const mail = defineMailModule(none.smtp);
    app = await createApi({
      database,
      keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
      logger: createLogger((_level, line) => void lines.push(line)),
      modules: [
        { name: 'auth-core', module: defineAuthCore({ settings: none, mail, sessionEvents: { sessionEnded: () => undefined } }) },
        { name: 'public', module: publicModule({ settings: publicSettingsFromEnv({}, null), mail }) },
      ],
      limits: { address: { limit: 1000, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 } },
    });
    app.get<AuthMailer>(AUTH_MAIL, { strict: false }).send({ kind: 'password_changed', to: 'a@example.test', locale: 'en' });
    app.get<SubscriptionMailer>(SUBSCRIPTION_MAILER, { strict: false }).send({ to: 'b@example.test', pageName: 'Acme', confirmUrl: 'https://s/c', unsubscribeUrl: 'https://s/u' });
    expect(lines.some((line) => line.includes('auth.mail_not_configured'))).toBe(true);
    expect(lines.some((line) => line.includes('status.subscription_mail_not_configured'))).toBe(true);
    expect(lines.join('\n')).not.toContain('example.test');
  });
});

describe('the process mailer', () => {
  it('one configuration: the server of SMTP_URL, the sender, the EHLO name of its domain, bounded sends; the password stays a secret', () => {
    const config = mailerConfig(smtp);
    expect(config).toMatchObject({ host: 'smtp.example.com', port: 587, tlsMode: 'starttls', from: 'noreply@mail.dozor.example', clientName: 'mail.dozor.example' });
    expect(config.limits.maxConcurrentSends).toBe(8);
    expect(config.limits.maxConcurrentSends).toBe(PROCESS_MAILER_SLOTS);
    expect(config.auth?.user).toBe('mailer');
    expect(config.auth?.password.reveal()).toBe(PASSWORD);
    expect(JSON.stringify(config)).not.toContain(PASSWORD);
    expect(mailDomain('a@b.example')).toBe('b.example');
    expect(mailDomain('nobody')).toBe('nobody');
    expect(mailDomain('nobody@')).toBe('dozor.dev');
  });

  it('T-446: the one number of mailer sends lives here; sign-in takes the same one, not a copy', () => {
    expect(PROCESS_MAILER_SLOTS).toBe(8);
    expect(AUTH_PROCESS_MAILER_SLOTS).toBe(PROCESS_MAILER_SLOTS);
    expect(MAILER_PROCESS_MAILER_SLOTS).toBe(PROCESS_MAILER_SLOTS);
  });

  it('T-450 checkProcessMailerShares: the table of the four shares, the defaults fill the mailer exactly', () => {
    expect(() => checkProcessMailerShares({ unconfirmed: 2, account: 4, status: 1, channelTest: 1 })).not.toThrow();
    expect(() => checkProcessMailerShares({ unconfirmed: 2, account: 4, status: 1, channelTest: 2 })).toThrow(
      /^STATUS_MAIL_SLOTS, AUTH_MAIL_UNCONFIRMED_SLOTS, AUTH_MAIL_ACCOUNT_SLOTS and CHANNEL_TEST_MAIL_SLOTS: together at most 8/,
    );
    expect(() => checkProcessMailerShares({ unconfirmed: 2, account: 4, status: 1, channelTest: Number.NaN })).toThrow(TypeError);
  });

  it('T-450: the shares are read without the mailer, Nest or the checkers (the settings of every sender import shares.ts)', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = async (path: string): Promise<string> => readFile(new URL(path, import.meta.url), 'utf8');
    expect(await source('./shares.ts')).not.toMatch(/^import /m);
    // The settings of sign-in and of the status pages need no mailer at run time; the public module no code of the channel tests.
    for (const path of ['../auth/settings.ts', '../public/settings.ts']) expect(await source(path)).not.toMatch(/^import (?!type ).*mail\/mailer\.ts/m);
    expect(await source('../public/module.ts')).not.toMatch(/alerting\/channel-test\.ts/);
  });

  it('T-446 checkMailerShares: shares that fill the mailer exactly pass, one send more refuses naming the variables, never a value', () => {
    const share = (variable: string, slots: number): MailerShare => ({ variable, slots });
    expect(() => checkMailerShares([share('A_SLOTS', 2), share('B_SLOTS', 4), share('C_SLOTS', 1), share('D_SLOTS', 1)])).not.toThrow();
    expect(() => checkMailerShares([share('A_SLOTS', PROCESS_MAILER_SLOTS)])).not.toThrow();
    let message = '';
    try {
      checkMailerShares([share('A_SLOTS', 3), share('B_SLOTS', 4), share('C_SLOTS', 1), share('D_SLOTS', 1)]);
    } catch (error: unknown) {
      message = error instanceof TypeError ? error.message : '';
    }
    expect(message).toBe('A_SLOTS, B_SLOTS, C_SLOTS and D_SLOTS: together at most 8, the sends of the mailer');
    expect(() => checkMailerShares([share('A_SLOTS', 9)])).toThrow(/^A_SLOTS: together at most 8/);
  });

  it.each([[Number.NaN], [0], [-1], [1.5], [Number.POSITIVE_INFINITY], [Number.MAX_SAFE_INTEGER + 2]])(
    'T-446 checkMailerShares: a share of %s is refused whatever the others (never fails open)',
    (slots) => {
      expect(() => checkMailerShares([{ variable: 'A_SLOTS', slots: 1 }, { variable: 'B_SLOTS', slots }])).toThrow(TypeError);
    },
  );

  it('T-446 checkMailerShares: no shares at all is refused too', () => {
    expect(() => checkMailerShares([])).toThrow(TypeError);
  });

  it('close is idempotent: the transport is closed once', async () => {
    const t = transports();
    const mailer = new ProcessMailer(smtp, t.make);
    await Promise.all([mailer.close(), mailer.close()]);
    await mailer.close();
    expect(t.made[0]?.closed).toBe(1);
  });
});
