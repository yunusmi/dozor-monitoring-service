// T-439: the share of subscription mail in the one mailer of the process: its own send slots, a short queue with a bounded wait, an
// hourly budget per process, and grouped drop lines without addresses. No mail server: the transport is a fake that holds every send
// until the test settles it and refuses a send as `busy` beyond the sends of the process mailer, as @dozor/mailer does.
import { MailerError, type MailMessage, type SendResult } from '@dozor/mailer/mailer';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../app/logger.ts';
import { SmtpAuthMailer } from '../auth/mail.ts';
import { authSettingsFromEnv } from '../auth/settings.ts';
import { mailerConfig } from '../mail/mailer.ts';
import { type AnySubscriptionMail, DROP_LOG_MS, HOUR_MS, MAIL_QUEUE, QUEUE_WAIT_MS, SmtpSubscriptionMailer } from './mail.ts';
import {
  checkSubscriptionMailLimits,
  MAX_SUBSCRIPTION_MAIL_PER_HOUR,
  MAX_SUBSCRIPTION_MAIL_SLOTS,
  PROCESS_MAILER_SLOTS,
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

describe('settings of subscription mail (T-439)', () => {
  it('defaults: 2 of the 8 sends of the process mailer and 300 letters an hour; the mailer of the process really has 8 sends', () => {
    expect(subscriptionMailLimitsFromEnv({})).toEqual({ slots: 2, perHour: 300 });
    expect(subscriptionMailLimitsFromEnv({ NODE_ENV: 'production' })).toEqual(SUBSCRIPTION_MAIL_LIMITS);
    expect(subscriptionMailLimitsFromEnv({ NODE_ENV: 'development' })).toEqual(SUBSCRIPTION_MAIL_LIMITS);
    const smtp = authSettingsFromEnv({ SMTP_URL: 'smtp://smtp.example.com:587', MAIL_FROM: 'noreply@mail.dozor.example' }).smtp;
    if (smtp === null) throw new Error('the test settings have SMTP');
    expect(mailerConfig(smtp).limits.maxConcurrentSends).toBe(PROCESS_MAILER_SLOTS);
    expect(MAX_SUBSCRIPTION_MAIL_SLOTS * 2).toBeLessThanOrEqual(PROCESS_MAILER_SLOTS);
  });

  it('STATUS_MAIL_SLOTS and STATUS_MAIL_PER_HOUR override; blank is the default; the bounds are inclusive', () => {
    expect(subscriptionMailLimitsFromEnv({ STATUS_MAIL_SLOTS: '1', STATUS_MAIL_PER_HOUR: '1' })).toEqual({ slots: 1, perHour: 1 });
    expect(subscriptionMailLimitsFromEnv({ STATUS_MAIL_SLOTS: ` ${MAX_SUBSCRIPTION_MAIL_SLOTS} `, STATUS_MAIL_PER_HOUR: String(MAX_SUBSCRIPTION_MAIL_PER_HOUR) })).toEqual({
      slots: MAX_SUBSCRIPTION_MAIL_SLOTS,
      perHour: MAX_SUBSCRIPTION_MAIL_PER_HOUR,
    });
    expect(subscriptionMailLimitsFromEnv({ STATUS_MAIL_SLOTS: '  ', STATUS_MAIL_PER_HOUR: '' })).toEqual(SUBSCRIPTION_MAIL_LIMITS);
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
      subscriptionMailLimitsFromEnv({ [name]: value });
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

  it('without options the sender takes the limits of the environment', () => {
    expect(() => new SmtpSubscriptionMailer(fakeMailer().transport, logs().logger)).not.toThrow();
  });
});

describe('slots of subscription mail (T-439)', () => {
  it('at most `slots` letters are sent at once; the next one waits and goes when a slot frees', async () => {
    const { fake, mailer } = setup();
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

  it('with the most slots the variable allows, sign-in still keeps as many', async () => {
    const { fake, mailer } = setup({ slots: MAX_SUBSCRIPTION_MAIL_SLOTS, perHour: 1000 });
    for (let i = 0; i < 100; i += 1) mailer.send(confirm());
    await flush();
    expect(fake.running()).toBe(MAX_SUBSCRIPTION_MAIL_SLOTS);
    expect(PROCESS_MAILER_SLOTS - fake.running()).toBeGreaterThanOrEqual(MAX_SUBSCRIPTION_MAIL_SLOTS);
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
