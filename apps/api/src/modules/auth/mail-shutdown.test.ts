// T-434 round 2: the work after the answer (deferred.ts) drains at shutdown BEFORE the mailer of the process is closed, so a reset link
// queued when the process stops still leaves. The real mail module (modules/mail) with a recording transport; no database, no server.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import type { MailMessage, SendResult } from '@dozor/mailer/mailer';
import { afterEach, describe, expect, it } from 'vitest';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { defineMailModule, type MailerFactory } from '../mail/mailer.ts';
import { defineAuthCore } from './core.ts';
import type { DeferredWork } from './deferred.ts';
import type { AuthMailGate } from './mail-gate.ts';
import { authSettingsFromEnv } from './settings.ts';
import { DEFERRED_WORK, MAIL_GATE } from './tokens.ts';

const settings = authSettingsFromEnv({ SMTP_URL: 'smtp://smtp.example.com:587', MAIL_FROM: 'noreply@mail.dozor.example' });
const smtp = settings.smtp;
if (smtp === null) throw new Error('the test settings have SMTP');

const database = { models: {}, close: () => Promise.resolve() } as unknown as ApiDatabase;
let app: INestApplication | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

describe('shutdown order (T-434 round 2)', () => {
  it('a job queued when the process stops delivers its mail before the mailer of the process is closed', async () => {
    const events: string[] = [];
    const make = (): ReturnType<MailerFactory> => ({
      send: (message: MailMessage): Promise<SendResult> => {
        events.push(`send:${message.kind}`);
        return Promise.resolve({ status: 'sent', messageId: message.messageId, kind: message.kind });
      },
      close: (): Promise<void> => {
        events.push('close');
        return Promise.resolve();
      },
    });
    // As in the process: the mail module is a module of the application itself (discovered as `mail`) AND imported by the core.
    const mail = defineMailModule(smtp, make);
    const core = defineAuthCore({ settings, mail, sessionEvents: { sessionEnded: () => undefined } });
    app = await createApi({
      database,
      keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
      logger: createLogger(() => undefined),
      modules: [
        { name: 'mail', module: mail },
        { name: 'auth-core', module: core },
      ],
      limits: { address: { limit: 1000, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 } },
    });
    const work = app.get<DeferredWork>(DEFERRED_WORK, { strict: false });
    const gate = app.get<AuthMailGate>(MAIL_GATE, { strict: false });
    // One job running (it takes a while, like a transaction) and one waiting behind it; both mail at their end.
    const job = (delayMs: number) => async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      gate.send('account', { kind: 'password_reset', to: 'owner@example.test', locale: 'ru', resetUrl: null, token: 'dz_rst_x' });
    };
    expect(work.defer('forgot', job(50))).toBe(true);
    expect(work.defer('forgot', job(10))).toBe(true);
    expect(work.defer('forgot', job(10))).toBe(true);
    await app.close();
    app = null;
    expect(events).toEqual(['send:auth', 'send:auth', 'send:auth', 'close']);
  });
});
