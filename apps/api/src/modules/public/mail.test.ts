// T-439: the share of subscription mail in the one mailer of the process: its own send slots, a short queue with a bounded wait, an
// hourly budget per process, and grouped drop lines without addresses. No mail server: the transport is a fake that holds every send
// until the test settles it and refuses a send as `busy` beyond the sends of the process mailer, as @dozor/mailer does.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { parseKeyring } from '@dozor/crypto/keyring';
import { BRAND_HEADER_PATH } from '@dozor/mailer/layout';
import { MailerError, type MailMessage, type SendResult } from '@dozor/mailer/mailer';
import { describe, expect, it } from 'vitest';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { deliveryOf, SmtpAuthMailer } from '../auth/mail.ts';
import { AuthMailGate } from '../auth/mail-gate.ts';
import { CHANNEL_TEST_MAIL, ProductionChannelTester, TEST_ERRORS, type TestResult } from '../alerting/channel-test.ts';
import { processChannelTestMailSlots } from '../alerting/module.ts';
import { authSettingsFromEnv, PROCESS_MAILER_SLOTS as AUTH_PROCESS_MAILER_SLOTS } from '../auth/settings.ts';
import { defineMailModule, mailerConfig, PROCESS_MAILER_SLOTS } from '../mail/mailer.ts';
import {
  type AnySubscriptionMail,
  DROP_LOG_MS,
  HOUR_MS,
  MAIL_QUEUE,
  QUEUE_WAIT_MS,
  renderSubscriptionHtml,
  renderSubscriptionMail,
  SmtpSubscriptionMailer,
  type SubscriptionMailer,
} from './mail.ts';
import { processBrandOrigin, processPublicSettings, publicModule } from './module.ts';
import { SUBSCRIPTION_MAILER } from './public.controller.ts';
import {
  checkSubscriptionMailLimits,
  MAX_SUBSCRIPTION_MAIL_PER_HOUR,
  MAX_SUBSCRIPTION_MAIL_SLOTS,
  type OtherMailShares,
  publicSettingsFromEnv,
  SUBSCRIPTION_MAIL_LIMITS,
  type SubscriptionMailLimits,
  subscriptionMailLimitsFromEnv,
} from './settings.ts';

interface Held {
  readonly message: MailMessage;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

/** A mailer of `maxConcurrentSends` sends: every accepted send is held until the test settles it. */
function fakeMailer(maxConcurrentSends = PROCESS_MAILER_SLOTS) {
  const held: Held[] = [];
  const sent: MailMessage[] = [];
  const refused: MailMessage[] = [];
  let running = 0;
  let peak = 0;
  const send = (message: MailMessage): Promise<SendResult> => {
    if (running >= maxConcurrentSends) {
      refused.push(message);
      return Promise.reject(new MailerError('busy', { outcome: 'temporary', stage: 'validate' }));
    }
    running += 1;
    peak = Math.max(peak, running);
    sent.push(message);
    return new Promise<SendResult>((resolve, reject) => {
      held.push({
        message,
        resolve: () => {
          running -= 1;
          resolve({ status: 'sent', messageId: message.messageId, kind: message.kind });
        },
        reject: (error: Error) => {
          running -= 1;
          reject(error);
        },
      });
    });
  };
  return {
    transport: { mailer: { send }, domain: 'mail.dozor.example' },
    held,
    sent,
    refused,
    running: () => running,
    peak: () => peak,
    /** Settles the oldest held send. */
    finish(error?: Error): void {
      const next = held.shift();
      if (next === undefined) throw new Error('nothing is being sent');
      if (error === undefined) next.resolve();
      else next.reject(error);
    },
  };
}

function logs() {
  const lines: string[] = [];
  const logger = createLogger((_level, line) => void lines.push(line));
  /** The fields of every line of the event. */
  const events = (name: string): Record<string, unknown>[] =>
    lines
      .map((line) => JSON.parse(line) as { event?: unknown; fields?: Record<string, unknown> })
      .filter((record) => record.event === name)
      .map((record) => record.fields ?? {});
  return { lines, logger, events };
}

class Clock {
  value = 1_000_000;
  readonly now = (): number => this.value;
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

let serial = 0;
function confirm(): AnySubscriptionMail {
  serial += 1;
  return { to: `person${serial}@example.test`, pageName: 'Acme status', confirmUrl: `https://status.example/acme/subscription?confirm=c${serial}`, unsubscribeUrl: `https://status.example/acme/subscription?unsubscribe=u${serial}` };
}
function manage(): AnySubscriptionMail {
  serial += 1;
  return { kind: 'manage', to: `known${serial}@example.test`, pageName: 'Acme status', pageUrl: 'https://status.example/acme', unsubscribeUrl: `https://status.example/acme/subscription?unsubscribe=m${serial}` };
}

function setup(limits: SubscriptionMailLimits = SUBSCRIPTION_MAIL_LIMITS, maxConcurrentSends = PROCESS_MAILER_SLOTS) {
  const fake = fakeMailer(maxConcurrentSends);
  const log = logs();
  const clock = new Clock();
  const mailer = new SmtpSubscriptionMailer(fake.transport, log.logger, { limits, now: clock.now });
  return { fake, log, clock, mailer };
}

/** The other shares of a production process (T-434 sign-in defaults: 2 unconfirmed, 4 account; T-446 channel tests: 1). */
const OTHERS: OtherMailShares = { ...authSettingsFromEnv({ NODE_ENV: 'production' }).mailLimits.slots, channelTest: CHANNEL_TEST_MAIL.slots };
/** Small other shares, so the bounds of STATUS_MAIL_SLOTS alone can be tested. */
const SMALL: OtherMailShares = { unconfirmed: 1, account: 1, channelTest: 1 };
/** The refusal of a sum over the mailer: it names the four variables. */
const OVER = /STATUS_MAIL_SLOTS, AUTH_MAIL_UNCONFIRMED_SLOTS, AUTH_MAIL_ACCOUNT_SLOTS and CHANNEL_TEST_MAIL_SLOTS: together at most 8/;

describe('settings of subscription mail (T-439, T-446)', () => {
  it('defaults: 1 of the 8 sends of the process mailer and 300 letters an hour; the four default shares fill the 8 sends exactly', () => {
    expect(OTHERS).toEqual({ unconfirmed: 2, account: 4, channelTest: 1 });
    expect(subscriptionMailLimitsFromEnv({}, OTHERS)).toEqual({ slots: 1, perHour: 300 });
    expect(subscriptionMailLimitsFromEnv({ NODE_ENV: 'production' }, OTHERS)).toEqual(SUBSCRIPTION_MAIL_LIMITS);
    expect(
      subscriptionMailLimitsFromEnv({ NODE_ENV: 'development' }, { ...authSettingsFromEnv({ NODE_ENV: 'development' }).mailLimits.slots, channelTest: CHANNEL_TEST_MAIL.slots }),
    ).toEqual(SUBSCRIPTION_MAIL_LIMITS);
    const smtp = authSettingsFromEnv({ SMTP_URL: 'smtp://smtp.example.com:587', MAIL_FROM: 'noreply@mail.dozor.example' }).smtp;
    if (smtp === null) throw new Error('the test settings have SMTP');
    expect(mailerConfig(smtp).limits.maxConcurrentSends).toBe(PROCESS_MAILER_SLOTS);
    expect(AUTH_PROCESS_MAILER_SLOTS).toBe(PROCESS_MAILER_SLOTS);
    expect(SUBSCRIPTION_MAIL_LIMITS.slots + OTHERS.unconfirmed + OTHERS.account + OTHERS.channelTest).toBe(PROCESS_MAILER_SLOTS);
    expect(processPublicSettings({ NODE_ENV: 'production' }).mailLimits).toEqual(SUBSCRIPTION_MAIL_LIMITS);
  });

  it('STATUS_MAIL_SLOTS and STATUS_MAIL_PER_HOUR override; blank is the default; the bounds are inclusive', () => {
    expect(subscriptionMailLimitsFromEnv({ STATUS_MAIL_SLOTS: '1', STATUS_MAIL_PER_HOUR: '1' }, OTHERS)).toEqual({ slots: 1, perHour: 1 });
    expect(subscriptionMailLimitsFromEnv({ STATUS_MAIL_SLOTS: ` ${MAX_SUBSCRIPTION_MAIL_SLOTS} `, STATUS_MAIL_PER_HOUR: String(MAX_SUBSCRIPTION_MAIL_PER_HOUR) }, SMALL)).toEqual({
      slots: MAX_SUBSCRIPTION_MAIL_SLOTS,
      perHour: MAX_SUBSCRIPTION_MAIL_PER_HOUR,
    });
    expect(subscriptionMailLimitsFromEnv({ STATUS_MAIL_SLOTS: '  ', STATUS_MAIL_PER_HOUR: '' }, OTHERS)).toEqual(SUBSCRIPTION_MAIL_LIMITS);
  });

  it.each<[Readonly<Record<string, string>>, string]>([
    [{ STATUS_MAIL_SLOTS: '2' }, 'status 2 (the T-439 default) + sign-in 2 + 4 + tests 1'],
    [{ STATUS_MAIL_SLOTS: '3' }, 'status 3 + sign-in 2 + 4 + tests 1'],
    [{ STATUS_MAIL_SLOTS: '4' }, 'status 4 + sign-in 2 + 4 + tests 1'],
    [{ AUTH_MAIL_UNCONFIRMED_SLOTS: '3' }, 'status 1 + sign-in 3 + 4 + tests 1'],
    [{ AUTH_MAIL_ACCOUNT_SLOTS: '5' }, 'status 1 + sign-in 2 + 5 + tests 1'],
    [{ CHANNEL_TEST_MAIL_SLOTS: '2' }, 'status 1 + sign-in 2 + 4 + tests 2'],
    [{ STATUS_MAIL_SLOTS: '1', AUTH_MAIL_UNCONFIRMED_SLOTS: '4', AUTH_MAIL_ACCOUNT_SLOTS: '4' }, 'status 1 + sign-in 4 + 4 + tests 1'],
    [{ STATUS_MAIL_SLOTS: '1', AUTH_MAIL_UNCONFIRMED_SLOTS: '1', AUTH_MAIL_ACCOUNT_SLOTS: '3', CHANNEL_TEST_MAIL_SLOTS: '4' }, 'status 1 + sign-in 1 + 3 + tests 4'],
  ])('B1, T-446: %o (%s) is more than the 8 sends of the mailer: the public and the alerting module both refuse to start', (env) => {
    expect(() => processPublicSettings({ NODE_ENV: 'production', ...env })).toThrow(OVER);
    expect(() => processChannelTestMailSlots({ NODE_ENV: 'production', ...env })).toThrow(OVER);
  });

  it('T-446: CHANNEL_TEST_MAIL_SLOTS is read and checked by the public settings too; exactly 8 together starts', () => {
    const env = { NODE_ENV: 'production', STATUS_MAIL_SLOTS: '1', AUTH_MAIL_UNCONFIRMED_SLOTS: '1', AUTH_MAIL_ACCOUNT_SLOTS: '4', CHANNEL_TEST_MAIL_SLOTS: '2' };
    expect(processPublicSettings(env).mailLimits).toEqual({ slots: 1, perHour: 300 });
    expect(processChannelTestMailSlots(env)).toBe(2);
    for (const value of ['0', '5', '-1', '1.5', 'two']) {
      expect(() => processPublicSettings({ CHANNEL_TEST_MAIL_SLOTS: value })).toThrow(/CHANNEL_TEST_MAIL_SLOTS/);
    }
  });

  it.each<[OtherMailShares]>([
    [{ unconfirmed: Number.NaN, account: 1, channelTest: 1 }],
    [{ unconfirmed: 1, account: 0, channelTest: 1 }],
    [{ unconfirmed: 1.5, account: 1, channelTest: 1 }],
    [{ unconfirmed: -10, account: 1, channelTest: 1 }],
    [{ unconfirmed: 1, account: 1, channelTest: Number.NaN }],
    [{ unconfirmed: 1, account: 1, channelTest: 0 }],
    [{ unconfirmed: 1, account: 1, channelTest: -4 }],
  ])('other shares %o that are not whole numbers of at least 1 are refused too (never fail open)', (others) => {
    expect(() => subscriptionMailLimitsFromEnv({}, others)).toThrow(TypeError);
  });

  it('M2: the process reads and checks STATUS_MAIL_* also without SMTP; the settings carry them', () => {
    expect(processPublicSettings({}).smtp).toBeNull();
    expect(processPublicSettings({}).mailLimits).toEqual(SUBSCRIPTION_MAIL_LIMITS);
    expect(processPublicSettings({ STATUS_MAIL_SLOTS: '1', STATUS_MAIL_PER_HOUR: '50' }).mailLimits).toEqual({ slots: 1, perHour: 50 });
    expect(() => processPublicSettings({ STATUS_MAIL_PER_HOUR: 'many' })).toThrow(/STATUS_MAIL_PER_HOUR/);
    expect(() => processPublicSettings({ STATUS_MAIL_SLOTS: '0' })).toThrow(/STATUS_MAIL_SLOTS/);
    // settings made without the sign-in slots carry none; the module then takes the defaults
    expect(publicSettingsFromEnv({ STATUS_MAIL_SLOTS: '9' }, null).mailLimits).toBeUndefined();
  });

  it('the module refuses limits that are out of bounds when it is made, with or without SMTP', () => {
    const settings = publicSettingsFromEnv({}, null);
    expect(() => publicModule({ settings: { ...settings, mailLimits: { slots: 0, perHour: 300 } } })).toThrow(TypeError);
    expect(() => publicModule({ settings: { ...settings, mailLimits: { slots: 2, perHour: Number.NaN } } })).toThrow(TypeError);
    expect(() => publicModule({ settings })).not.toThrow();
  });

  it.each([
    ['STATUS_MAIL_SLOTS', '0'],
    ['STATUS_MAIL_SLOTS', String(MAX_SUBSCRIPTION_MAIL_SLOTS + 1)],
    ['STATUS_MAIL_SLOTS', '8'],
    ['STATUS_MAIL_SLOTS', '-1'],
    ['STATUS_MAIL_SLOTS', '1.5'],
    ['STATUS_MAIL_SLOTS', 'two'],
    ['STATUS_MAIL_SLOTS', 'NaN'],
    ['STATUS_MAIL_PER_HOUR', '0'],
    ['STATUS_MAIL_PER_HOUR', String(MAX_SUBSCRIPTION_MAIL_PER_HOUR + 1)],
    ['STATUS_MAIL_PER_HOUR', '1e3'],
    ['STATUS_MAIL_PER_HOUR', 'Infinity'],
    ['STATUS_MAIL_PER_HOUR', '9'.repeat(40)],
  ])('%s=%s refuses to start; the message names the variable, not the value', (name, value) => {
    let message = '';
    try {
      subscriptionMailLimitsFromEnv({ [name]: value }, SMALL);
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toContain(name);
    expect(message.replace(/from \d+ to \d+/, '')).not.toContain(value);
  });

  it.each([
    { slots: Number.NaN, perHour: 300 },
    { slots: 0, perHour: 300 },
    { slots: 1.5, perHour: 300 },
    { slots: MAX_SUBSCRIPTION_MAIL_SLOTS + 1, perHour: 300 },
    { slots: 2, perHour: Number.NaN },
    { slots: 2, perHour: 0 },
    { slots: 2, perHour: Number.POSITIVE_INFINITY },
  ])('limits %o given in code are refused, also by the sender (never fail open)', (limits) => {
    expect(() => checkSubscriptionMailLimits(limits)).toThrow(TypeError);
    expect(() => new SmtpSubscriptionMailer(fakeMailer().transport, logs().logger, { limits })).toThrow(TypeError);
  });

});

describe('slots of subscription mail (T-439)', () => {
  it('at most `slots` letters are sent at once; the next one waits and goes when a slot frees', async () => {
    const { fake, mailer } = setup({ slots: 2, perHour: 300 });
    for (let i = 0; i < 5; i += 1) mailer.send(confirm());
    expect(fake.sent).toHaveLength(2);
    expect(mailer.running).toBe(2);
    expect(mailer.waiting).toBe(3);
    fake.finish();
    await flush();
    expect(fake.sent).toHaveLength(3);
    expect(mailer.running).toBe(2);
    expect(mailer.waiting).toBe(2);
    while (fake.held.length > 0) {
      fake.finish();
      await flush();
    }
    expect(fake.sent).toHaveLength(5);
    expect(fake.peak()).toBe(2);
    expect(mailer.running).toBe(0);
    expect(mailer.waiting).toBe(0);
  });

  it('a flood of subscription mail leaves the other sends of the mailer to sign-in: codes and resets are never refused as busy', async () => {
    const { fake, mailer, log } = setup();
    for (let i = 0; i < 500; i += 1) mailer.send(i % 2 === 0 ? confirm() : manage());
    const auth = new SmtpAuthMailer(fake.transport, log.logger);
    for (let i = 0; i < PROCESS_MAILER_SLOTS - SUBSCRIPTION_MAIL_LIMITS.slots; i += 1) {
      auth.send({ kind: 'verify_code', to: `user${i}@example.test`, locale: 'ru', code: '123456' });
    }
    await flush();
    expect(fake.refused).toHaveLength(0);
    expect(fake.sent.filter((m) => m.kind === 'auth')).toHaveLength(PROCESS_MAILER_SLOTS - SUBSCRIPTION_MAIL_LIMITS.slots);
    expect(fake.sent.filter((m) => m.kind === 'notification')).toHaveLength(SUBSCRIPTION_MAIL_LIMITS.slots);
    expect(log.events('auth.mail_failed')).toHaveLength(0);
  });

  it.each([
    [{}],
    [{ STATUS_MAIL_SLOTS: '4', AUTH_MAIL_UNCONFIRMED_SLOTS: '1', AUTH_MAIL_ACCOUNT_SLOTS: '2' }],
    [{ STATUS_MAIL_SLOTS: '1', AUTH_MAIL_UNCONFIRMED_SLOTS: '2', AUTH_MAIL_ACCOUNT_SLOTS: '3', CHANNEL_TEST_MAIL_SLOTS: '2' }],
    [{ STATUS_MAIL_SLOTS: '1', AUTH_MAIL_UNCONFIRMED_SLOTS: '1', AUTH_MAIL_ACCOUNT_SLOTS: '1' }],
  ])('B1, T-446: with settings the process accepts (%o), every share full at once (channel tests too) never makes the mailer refuse a send', async (env) => {
    const processEnv = { NODE_ENV: 'production', ...env };
    const signIn = authSettingsFromEnv(processEnv).mailLimits;
    const limits = processPublicSettings(processEnv).mailLimits;
    if (limits === undefined) throw new Error('the process settings carry the mail limits');
    const testSlots = processChannelTestMailSlots(processEnv);
    const { fake, mailer, log, clock } = setup(limits);
    const gate = new AuthMailGate(signIn, deliveryOf(new SmtpAuthMailer(fake.transport, log.logger)), log.logger, clock.now);
    const tester = new ProductionChannelTester({ env: {} }, { transport: fake.transport, slots: testSlots });
    const stopTests = new AbortController();
    const tests: Promise<TestResult>[] = [];
    for (let i = 0; i < 100; i += 1) {
      mailer.send(i % 2 === 0 ? confirm() : manage());
      gate.send('unconfirmed', { kind: 'verify_code', to: `new${i}@example.test`, locale: 'ru', code: '123456' });
      gate.send('account', { kind: 'password_reset', to: `user${i}@example.test`, locale: 'en', resetUrl: null, token: 'reset-token' });
      const channelId = `0190a5b2-0000-7000-8000-${String(i).padStart(12, '0')}`;
      tests.push(tester.test({ type: 'email', channelId, to: [`member${i}@example.test`], skipped: false }, stopTests.signal));
    }
    await flush();
    expect(fake.refused).toHaveLength(0);
    expect(fake.running()).toBe(limits.slots + signIn.slots.unconfirmed + signIn.slots.account + testSlots);
    expect(fake.running()).toBeLessThanOrEqual(PROCESS_MAILER_SLOTS);
    expect(fake.sent.filter((m) => m.kind === 'auth')).toHaveLength(signIn.slots.unconfirmed + signIn.slots.account);
    expect(fake.sent.filter((m) => m.messageId.startsWith('<dozor-test-'))).toHaveLength(testSlots);
    expect(log.events('auth.mail_failed')).toHaveLength(0);
    expect(log.events('status.subscription_mail_failed')).toHaveLength(0);
    // the tests that hold the share finish; every other one (beyond the waiting list at once, the waiting ones when stopped) answers
    // busy, having sent nothing
    stopTests.abort();
    for (const held of fake.held.filter((h) => h.message.messageId.startsWith('<dozor-test-'))) held.resolve();
    const results = await Promise.all(tests);
    expect(results.filter((r) => r.ok)).toHaveLength(testSlots);
    expect(results.filter((r) => r.error === TEST_ERRORS.mailBusy)).toHaveLength(100 - testSlots);
    expect(fake.sent.filter((m) => m.messageId.startsWith('<dozor-test-'))).toHaveLength(testSlots);
    expect(fake.refused).toHaveLength(0);
  });

  it('a failed send frees its slot (logged with its code only) and the next letter goes', async () => {
    const { fake, mailer, log } = setup({ slots: 1, perHour: 100 });
    mailer.send(confirm());
    mailer.send(confirm());
    expect(fake.sent).toHaveLength(1);
    fake.finish(new MailerError('connection_failed', { outcome: 'temporary', stage: 'connect' }));
    await flush();
    expect(fake.sent).toHaveLength(2);
    expect(log.events('status.subscription_mail_failed')).toEqual([expect.objectContaining({ code: 'connection_failed' })]);
    fake.finish(new Error('not a mailer error'));
    await flush();
    expect(mailer.running).toBe(0);
    expect(log.events('status.subscription_mail_failed').at(-1)).toMatchObject({ code: 'unknown' });
  });

  it('a transport that throws instead of rejecting frees the slot too', async () => {
    const log = logs();
    let calls = 0;
    const transport = {
      domain: 'mail.dozor.example',
      mailer: {
        send: (): Promise<SendResult> => {
          calls += 1;
          throw new Error('thrown at once');
        },
      },
    };
    const mailer = new SmtpSubscriptionMailer(transport, log.logger, { limits: { slots: 1, perHour: 100 }, now: () => 0 });
    expect(() => mailer.send(confirm())).not.toThrow();
    mailer.send(confirm());
    await flush();
    await flush();
    expect(calls).toBe(2);
    expect(mailer.running).toBe(0);
    expect(log.events('status.subscription_mail_failed')).toHaveLength(2);
  });

  it('a full queue drops the next letter as busy, without spending the budget', async () => {
    const { fake, mailer, log } = setup({ slots: 1, perHour: 1 + MAIL_QUEUE + 1 });
    for (let i = 0; i < 1 + MAIL_QUEUE; i += 1) mailer.send(confirm());
    expect(mailer.waiting).toBe(MAIL_QUEUE);
    mailer.send(confirm());
    mailer.send(confirm());
    expect(mailer.waiting).toBe(MAIL_QUEUE);
    expect(log.events('status.subscription_mail_dropped')).toEqual([expect.objectContaining({ reason: 'busy', dropped: 1 })]);
    // the two busy letters spent nothing: one more fits in the budget once the queue has room
    fake.finish();
    await flush();
    mailer.send(confirm());
    expect(mailer.waiting).toBe(MAIL_QUEUE);
    mailer.send(confirm());
    expect(log.events('status.subscription_mail_dropped').map((r) => r['reason'])).toEqual(['busy']);
  });

  it('a letter that waited more than QUEUE_WAIT_MS is dropped as stale when its turn comes; exactly QUEUE_WAIT_MS still goes', async () => {
    const { fake, mailer, clock, log } = setup({ slots: 1, perHour: 100 });
    mailer.send(confirm());
    mailer.send(confirm()); // waits from t0
    clock.value += 1;
    mailer.send(confirm()); // waits from t0 + 1
    clock.value += QUEUE_WAIT_MS - 1; // the first waited exactly QUEUE_WAIT_MS, the second one less
    fake.finish();
    await flush();
    expect(fake.sent).toHaveLength(2);
    clock.value += 2; // the second has now waited QUEUE_WAIT_MS + 1
    fake.finish();
    await flush();
    expect(fake.sent).toHaveLength(2);
    expect(mailer.waiting).toBe(0);
    expect(mailer.running).toBe(0);
    expect(log.events('status.subscription_mail_dropped')).toEqual([expect.objectContaining({ reason: 'stale', dropped: 1 })]);
  });

  it('stale letters ahead of a fresh one are skipped and the fresh one goes', async () => {
    const { fake, mailer, clock } = setup({ slots: 1, perHour: 100 });
    mailer.send(confirm());
    mailer.send(confirm());
    mailer.send(confirm());
    clock.value += QUEUE_WAIT_MS + 1;
    const fresh = confirm();
    mailer.send(fresh);
    fake.finish();
    await flush();
    expect(fake.sent.map((m) => m.to)).toEqual([fake.sent[0]?.to, fresh.to]);
    expect(mailer.waiting).toBe(0);
  });
});

describe('hourly budget of subscription mail (T-439)', () => {
  it('confirm and manage letters share the budget; over it a letter is not sent, send still returns nothing and never throws', async () => {
    const { fake, mailer, clock, log } = setup({ slots: 4, perHour: 3 });
    expect(mailer.send(confirm())).toBeUndefined();
    mailer.send(manage());
    mailer.send(confirm());
    clock.value += HOUR_MS - 1;
    expect(() => mailer.send(manage())).not.toThrow();
    expect(mailer.send(confirm())).toBeUndefined();
    await flush();
    expect(fake.sent).toHaveLength(3);
    expect(log.events('status.subscription_mail_dropped')).toEqual([expect.objectContaining({ reason: 'budget', dropped: 1 })]);
    // a new hour: exactly HOUR_MS after the first letter the window starts again
    clock.value += 1;
    while (fake.held.length > 0) fake.finish();
    await flush();
    mailer.send(confirm());
    await flush();
    expect(fake.sent).toHaveLength(4);
  });

  it('the default budget lets 300 letters an hour through, not one more', async () => {
    const { fake, mailer } = setup();
    for (let i = 0; i < 400; i += 1) {
      mailer.send(confirm());
      while (fake.held.length > 0) fake.finish();
      await flush();
    }
    expect(fake.sent).toHaveLength(SUBSCRIPTION_MAIL_LIMITS.perHour);
  });

  it('a clock that returns NaN keeps the budget closed', async () => {
    const fake = fakeMailer();
    const mailer = new SmtpSubscriptionMailer(fake.transport, logs().logger, { limits: { slots: 4, perHour: 2 }, now: () => Number.NaN });
    for (let i = 0; i < 10; i += 1) mailer.send(confirm());
    await flush();
    expect(fake.sent).toHaveLength(2);
  });
});

describe('the module wires the limits of its settings (T-439 review B1)', () => {
  it('the sender of the module holds the slots of settings.mailLimits', async () => {
    const smtp = authSettingsFromEnv({ SMTP_URL: 'smtp://smtp.example.com:587', MAIL_FROM: 'noreply@mail.dozor.example' }).smtp;
    if (smtp === null) throw new Error('the test settings have SMTP');
    const fake = fakeMailer();
    const mail = defineMailModule(smtp, () => ({ send: fake.transport.mailer.send, close: () => Promise.resolve() }));
    const app = await createApi({
      database: { models: {}, close: () => Promise.resolve() } as unknown as ApiDatabase,
      keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
      logger: createLogger(() => undefined),
      modules: [{ name: 'public', module: publicModule({ settings: { ...publicSettingsFromEnv({}, smtp), mailLimits: { slots: 1, perHour: 2 } }, mail }) }],
      limits: { address: { limit: 1000, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 } },
    });
    try {
      const sender = app.get<SubscriptionMailer>(SUBSCRIPTION_MAILER, { strict: false });
      for (let i = 0; i < 5; i += 1) sender.send(confirm());
      await flush();
      expect(fake.running()).toBe(1);
      fake.finish();
      await flush();
      // the second letter takes the freed slot; the third and later are over the budget of 2
      expect(fake.sent).toHaveLength(2);
      fake.finish();
      await flush();
      expect(fake.sent).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it('T-485: the sender of the module puts the brand images on brandOrigin (PUBLIC_URL); the process reads it as sign-in does', async () => {
    const smtp = authSettingsFromEnv({ SMTP_URL: 'smtp://smtp.example.com:587', MAIL_FROM: 'noreply@mail.dozor.example' }).smtp;
    if (smtp === null) throw new Error('the test settings have SMTP');
    const fake = fakeMailer();
    const mail = defineMailModule(smtp, () => ({ send: fake.transport.mailer.send, close: () => Promise.resolve() }));
    const brandOrigin = processBrandOrigin({ PUBLIC_URL: 'https://app.dozor.example', STATUS_PUBLIC_URL: 'https://status.dozor.example' });
    expect(brandOrigin).toBe('https://app.dozor.example');
    const app = await createApi({
      database: { models: {}, close: () => Promise.resolve() } as unknown as ApiDatabase,
      keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
      logger: createLogger(() => undefined),
      modules: [{ name: 'public', module: publicModule({ settings: publicSettingsFromEnv({}, smtp), mail, brandOrigin }) }],
      limits: { address: { limit: 1000, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 } },
    });
    try {
      app.get<SubscriptionMailer>(SUBSCRIPTION_MAILER, { strict: false }).send(confirm());
      await flush();
      expect(fake.sent[0]?.html).toContain('<meta name="color-scheme" content="light">');
      expect(fake.sent[0]?.html).not.toContain(BRAND_HEADER_PATH);
      fake.finish();
      await flush();
    } finally {
      await app.close();
    }
    expect(processBrandOrigin({})).toBeNull();
    expect(() => processBrandOrigin({ PUBLIC_URL: 'http://app.dozor.example' })).toThrow();
  });
});

describe('drop lines (T-439)', () => {
  it('one line per reason at most every DROP_LOG_MS, with the count since the last line; exactly DROP_LOG_MS later logs again', () => {
    const { mailer, clock, log } = setup({ slots: 1, perHour: 1 });
    mailer.send(confirm());
    for (let i = 0; i < 10; i += 1) mailer.send(confirm());
    expect(log.events('status.subscription_mail_dropped')).toEqual([expect.objectContaining({ reason: 'budget', dropped: 1 })]);
    clock.value += DROP_LOG_MS - 1;
    mailer.send(confirm());
    expect(log.events('status.subscription_mail_dropped')).toHaveLength(1);
    clock.value += 1;
    mailer.send(confirm());
    expect(log.events('status.subscription_mail_dropped')).toEqual([
      expect.objectContaining({ reason: 'budget', dropped: 1 }),
      expect.objectContaining({ reason: 'budget', dropped: 11 }),
    ]);
  });

  it('a clock that went back logs once and does not stay silent or log every drop', () => {
    const { mailer, clock, log } = setup({ slots: 1, perHour: 1 });
    mailer.send(confirm());
    mailer.send(confirm());
    clock.value -= 10 * DROP_LOG_MS;
    mailer.send(confirm());
    mailer.send(confirm());
    mailer.send(confirm());
    expect(log.events('status.subscription_mail_dropped').map((r) => r['dropped'])).toEqual([1, 1]);
  });

  it('no line names an address, a page or a link: counts and reasons only', async () => {
    // 1 sent and MAIL_QUEUE queued (17 of the budget), 5 busy; then every queued one stale; then 3 more fit the budget and 2 do not
    const { fake, mailer, clock, log } = setup({ slots: 1, perHour: 1 + MAIL_QUEUE + 3 });
    for (let i = 0; i < 1 + MAIL_QUEUE + 5; i += 1) mailer.send(i % 2 === 0 ? confirm() : manage());
    clock.value += QUEUE_WAIT_MS + 1;
    fake.finish(new MailerError('busy', { outcome: 'temporary', stage: 'validate' }));
    await flush();
    expect(mailer.running).toBe(0);
    for (let i = 0; i < 5; i += 1) mailer.send(manage());
    expect(fake.sent).toHaveLength(2);
    expect(mailer.waiting).toBe(2);
    const dropped = log.events('status.subscription_mail_dropped');
    expect(new Set(dropped.map((r) => r['reason']))).toEqual(new Set(['busy', 'stale', 'budget']));
    for (const fields of dropped) expect(Object.keys(fields).sort()).toEqual(['dropped', 'reason']);
    expect(log.lines.length).toBeGreaterThan(0);
    const all = log.lines.join('\n');
    expect(all).not.toContain('@');
    expect(all).not.toContain('example');
    expect(all).not.toContain('Acme');
  });
});

describe('T-485, T-557: the HTML part of subscription mail in the layout of mails/status', () => {
  const BRAND = 'https://app.dozor.example';
  const HOSTILE = '<img src=x onerror=alert(1)>&"';

  it('confirm and manage: as the page, the page name escaped, the button and unsubscribe links, the text unchanged', async () => {
    const fake = fakeMailer();
    const mailer = new SmtpSubscriptionMailer(fake.transport, logs().logger, { limits: { slots: 2, perHour: 100 }, now: () => 0, brandOrigin: BRAND });
    const mails = [
      { ...confirm(), pageName: HOSTILE },
      { ...manage(), pageName: HOSTILE },
    ];
    for (const mail of mails) mailer.send(mail);
    expect(fake.sent).toHaveLength(2);
    for (const [index, mail] of mails.entries()) {
      const sent = fake.sent[index];
      expect(sent?.text).toBe(renderSubscriptionMail(mail).text);
      const html = sent?.html ?? '';
      // T-557 (mails/status): the page writes, its name on top instead of the header image; no image at all
      expect(html).not.toContain(BRAND_HEADER_PATH);
      expect(html).not.toMatch(/<img |data:|cid:/);
      expect(html).toContain('<span style="font-size:17px;font-weight:600;color:#24262c;">&lt;img src=x onerror=alert(1)&gt;&amp;&quot;</span>');
      expect(html).not.toContain('<img src=x');
      const button = mail.kind === 'manage' ? mail.pageUrl : mail.confirmUrl;
      expect(html).toContain(`<a href="${button}" style="display:inline-block;`);
      expect(html).toContain(`<a href="${mail.unsubscribeUrl}"`);
      expect(html).toContain('Работает на Dozor');
      expect(html).toContain('<html lang="ru">');
    }
    fake.finish();
    fake.finish();
    await flush();
  });

  it('without PUBLIC_URL the mail is plain text only, as before', async () => {
    const fake = fakeMailer();
    const mailer = new SmtpSubscriptionMailer(fake.transport, logs().logger, { limits: { slots: 2, perHour: 100 }, now: () => 0 });
    mailer.send(confirm());
    expect(fake.sent[0]?.html).toBeUndefined();
    expect(renderSubscriptionHtml(confirm(), null)).toBeUndefined();
    fake.finish();
    await flush();
  });
});
