// T-434: the limits of the mail anybody can make sign-in send (mail-gate.ts), the work after the answer (deferred.ts), their settings and
// the client key they share with the address limit of the foundation.
import { describe, expect, it } from 'vitest';
import type { Logger } from '../../app/index.ts';
import { type AddressedRequest, requestAddressKey } from '../../app/rate-limit.ts';
import { DeferredWork } from './deferred.ts';
import type { AuthMail } from './mail.ts';
import { AuthMailGate, clientMailKey, clientMailWindow, DROP_LOG_MS, HOUR_MS, MAIL_QUEUE } from './mail-gate.ts';
import { type AuthMailLimits, authSettingsFromEnv, AuthSettingsError, MAIL_LIMITS, MAIL_LIMITS_DEVELOPMENT, PROCESS_MAILER_SLOTS } from './settings.ts';

interface Line {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly fields: unknown;
}

function recordingLogger(): { logger: Logger; lines: Line[] } {
  const lines: Line[] = [];
  return {
    lines,
    logger: {
      info: (event, fields) => lines.push({ level: 'info', event, fields }),
      warn: (event, fields) => lines.push({ level: 'warn', event, fields }),
      error: (event, error) => lines.push({ level: 'error', event, fields: error }),
    },
  };
}

const LIMITS: AuthMailLimits = { perClientPerHour: 3, perHour: { unconfirmed: 2, account: 3 }, slots: { unconfirmed: 2, account: 4 } };
const code = (to: string): AuthMail => ({ kind: 'verify_code', to, locale: 'ru', code: '123456' });
const reset = (to: string): AuthMail => ({ kind: 'password_reset', to, locale: 'en', resetUrl: 'https://app.example/reset#token=dz_rst_secret', token: 'dz_rst_secret' });

/** A delivery whose sends stay open until the test settles them. */
function heldDelivery(): { deliver: (mail: AuthMail) => Promise<void>; sent: AuthMail[]; settle: (index: number, ok?: boolean) => void } {
  const sent: AuthMail[] = [];
  const done: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  return {
    sent,
    deliver: (mail) =>
      new Promise<void>((resolve, reject) => {
        sent.push(mail);
        done.push({ resolve, reject });
      }),
    settle: (index, ok = true) => {
      const entry = done[index];
      if (entry === undefined) throw new Error(`no send ${index}`);
      if (ok) entry.resolve();
      else entry.reject(new Error('smtp refused'));
    },
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A request as Express leaves it: `ip` beside the socket. */
function requestOf(ip: string | undefined, remote: string | undefined): AddressedRequest {
  const request = { ip, socket: { remoteAddress: remote } };
  return request;
}

describe('mail budgets per audience (T-434)', () => {
  it('counts each audience on its own: the limit-th mail goes, the next does not, the other audience keeps its budget', () => {
    const { logger } = recordingLogger();
    const gate = new AuthMailGate(LIMITS, () => Promise.resolve(), logger, () => 0);
    expect(gate.admit('unconfirmed', 'verify_code', 1_000)).toBe(true);
    expect(gate.admit('unconfirmed', 'verify_code', 1_001)).toBe(true);
    expect(gate.admit('unconfirmed', 'verify_code', 1_002)).toBe(false);
    expect(gate.admit('unconfirmed', 'password_reset', 1_003)).toBe(false);
    // The flood of unconfirmed addresses used up nothing of the accounts.
    expect([1, 2, 3].map((i) => gate.admit('account', 'password_reset', 1_000 + i))).toEqual([true, true, true]);
    expect(gate.admit('account', 'password_reset', 1_004)).toBe(false);
  });

  it('the budget is per hour: one millisecond before the hour still refused, at the hour a new window', () => {
    const { logger } = recordingLogger();
    const gate = new AuthMailGate(LIMITS, () => Promise.resolve(), logger, () => 0);
    expect(gate.admit('unconfirmed', 'verify_code', 0)).toBe(true);
    expect(gate.admit('unconfirmed', 'verify_code', 0)).toBe(true);
    expect(gate.admit('unconfirmed', 'verify_code', HOUR_MS - 1)).toBe(false);
    expect(gate.admit('unconfirmed', 'verify_code', HOUR_MS)).toBe(true);
  });

  it('refuses limits that are not positive integers (NaN, 0, fractions) instead of failing open', () => {
    const { logger } = recordingLogger();
    const deliver = (): Promise<void> => Promise.resolve();
    for (const bad of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => new AuthMailGate({ ...LIMITS, slots: { ...LIMITS.slots, unconfirmed: bad } }, deliver, logger, () => 0)).toThrow(RangeError);
      expect(() => new AuthMailGate({ ...LIMITS, perHour: { ...LIMITS.perHour, account: bad } }, deliver, logger, () => 0)).toThrow(RangeError);
    }
  });

  it('a refused mail is logged with its audience, reason and kind, never its address; at most once a minute, with the count', () => {
    const { logger, lines } = recordingLogger();
    let now = 0;
    const gate = new AuthMailGate({ ...LIMITS, perHour: { unconfirmed: 1, account: 1 } }, () => Promise.resolve(), logger, () => now);
    gate.admit('unconfirmed', 'verify_code', 0);
    for (let i = 0; i < 5; i += 1) gate.admit('unconfirmed', 'verify_code', 0);
    expect(lines).toEqual([{ level: 'warn', event: 'auth.mail_dropped', fields: { audience: 'unconfirmed', reason: 'budget', kind: 'verify_code', dropped: 1 } }]);
    now = DROP_LOG_MS - 1;
    gate.admit('unconfirmed', 'verify_code', 0);
    expect(lines).toHaveLength(1);
    now = DROP_LOG_MS;
    gate.admit('unconfirmed', 'verify_code', 0);
    expect(lines[1]).toEqual({ level: 'warn', event: 'auth.mail_dropped', fields: { audience: 'unconfirmed', reason: 'budget', kind: 'verify_code', dropped: 6 } });
    expect(JSON.stringify(lines)).not.toContain('@');
  });
});

describe('send slots per audience (T-434)', () => {
  it('a flood of unconfirmed mail holds only its own slots and queue; the mail of an account still goes out at once', async () => {
    const { logger, lines } = recordingLogger();
    const held = heldDelivery();
    const gate = new AuthMailGate(LIMITS, held.deliver, logger, () => 0);
    for (let i = 0; i < 2 + MAIL_QUEUE + 3; i += 1) gate.send('unconfirmed', code(`stranger${i}@example.com`));
    expect(gate.running('unconfirmed')).toBe(2);
    expect(gate.waiting('unconfirmed')).toBe(MAIL_QUEUE);
    expect(held.sent).toHaveLength(2);
    expect(lines.filter((l) => l.event === 'auth.mail_dropped')).toEqual([
      { level: 'warn', event: 'auth.mail_dropped', fields: { audience: 'unconfirmed', reason: 'busy', kind: 'verify_code', dropped: 1 } },
    ]);
    gate.send('account', reset('owner@example.com'));
    expect(gate.running('account')).toBe(1);
    expect(held.sent.at(-1)?.to).toBe('owner@example.com');
    // A settled send (also a failed one) frees its slot for the next one in the queue.
    held.settle(0);
    held.settle(1, false);
    await tick();
    await tick();
    expect(gate.running('unconfirmed')).toBe(2);
    expect(gate.waiting('unconfirmed')).toBe(MAIL_QUEUE - 2);
    expect(held.sent.filter((m) => m.kind === 'verify_code')).toHaveLength(4);
    expect(lines.some((l) => l.event === 'auth.mail_failed' && JSON.stringify(l.fields) === JSON.stringify({ kind: 'verify_code', code: 'unknown' }))).toBe(true);
  });

  it('the account slots are their own: four account mails run while the unconfirmed slots are full', () => {
    const { logger } = recordingLogger();
    const held = heldDelivery();
    const gate = new AuthMailGate(LIMITS, held.deliver, logger, () => 0);
    gate.send('unconfirmed', code('a@example.com'));
    gate.send('unconfirmed', code('b@example.com'));
    for (let i = 0; i < 5; i += 1) gate.send('account', reset(`owner${i}@example.com`));
    expect(gate.running('account')).toBe(4);
    expect(gate.waiting('account')).toBe(1);
    expect(gate.running('unconfirmed')).toBe(2);
  });

  it('a sender that throws at once frees its slot and is logged by kind', async () => {
    const { logger, lines } = recordingLogger();
    const gate = new AuthMailGate(LIMITS, () => {
      throw new Error('boom to@example.com');
    }, logger, () => 0);
    gate.send('account', reset('owner@example.com'));
    await tick();
    await tick();
    expect(gate.running('account')).toBe(0);
    expect(lines).toEqual([{ level: 'warn', event: 'auth.mail_failed', fields: { kind: 'password_reset', code: 'unknown' } }]);
  });
});

describe('the window per client (T-434)', () => {
  it('shares one key per client, IPv6 by its /64, and refuses the request after the limit with Retry-After', () => {
    const window = clientMailWindow(LIMITS);
    const key = (ip: string) => clientMailKey(requestAddressKey(requestOf(ip, '10.0.0.1')));
    expect(key('2001:db8:1:2::1')).toBe(key('2001:db8:1:2:ffff:ffff:ffff:ffff'));
    expect(key('2001:db8:1:3::1')).not.toBe(key('2001:db8:1:2::1'));
    for (let i = 0; i < 3; i += 1) window.check(key('2001:db8:1:2::1'), 1_000);
    let refused: unknown;
    try {
      window.check(key('2001:db8:1:2::abcd'), 1_000);
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({ code: 'rate_limited', headers: { 'retry-after': String(HOUR_MS / 1000) } });
    expect(() => window.check(key('192.0.2.9'), 1_000)).not.toThrow();
    expect(() => window.check(key('2001:db8:1:2::1'), 1_000 + HOUR_MS)).not.toThrow();
  });

  it('reads the address the foundation reads: Express ip first (trusted proxies), else the socket; nothing usable is one key', () => {
    expect(requestAddressKey(requestOf('198.51.100.7', '10.0.0.1'))).toBe('198.51.100.7');
    expect(requestAddressKey({ socket: { remoteAddress: '::ffff:198.51.100.7' } })).toBe('198.51.100.7');
    expect(requestAddressKey(requestOf('', '10.0.0.1'))).toBe('10.0.0.1');
    expect(requestAddressKey(requestOf(undefined, undefined))).toBe('unknown');
    expect(requestAddressKey({ socket: {} })).toBe('unknown');
  });
});

describe('work after the answer (T-434)', () => {
  it('runs at most `running` jobs at once, queues `queued`, drops the next one and logs its label only', async () => {
    const { logger, lines } = recordingLogger();
    const work = new DeferredWork(logger, { running: 2, queued: 1 });
    const release: Array<() => void> = [];
    let started = 0;
    const job = () =>
      new Promise<void>((resolve) => {
        started += 1;
        release.push(resolve);
      });
    expect([work.defer('forgot', job), work.defer('forgot', job), work.defer('resend', job)]).toEqual([true, true, true]);
    expect(started).toBe(2);
    expect(work.defer('resend', job)).toBe(false);
    expect(lines).toEqual([{ level: 'warn', event: 'auth.deferred_dropped', fields: { job: 'resend' } }]);
    release[0]?.();
    await tick();
    await tick();
    expect(started).toBe(3);
    for (const done of release) done();
    await work.idle();
  });

  it('a failing job is logged by its label and the name of the error, never its message; the next job still runs', async () => {
    const { logger, lines } = recordingLogger();
    const work = new DeferredWork(logger, { running: 1, queued: 4 });
    let ran = false;
    work.defer('forgot', () => Promise.reject(new TypeError('insert failed for victim@example.com')));
    work.defer('resend', () => {
      throw new Error('sync victim@example.com');
    });
    work.defer('resend', () => {
      ran = true;
      return Promise.resolve();
    });
    await work.idle();
    expect(ran).toBe(true);
    expect(lines).toEqual([
      { level: 'warn', event: 'auth.deferred_failed', fields: { job: 'forgot', error: 'TypeError' } },
      { level: 'warn', event: 'auth.deferred_failed', fields: { job: 'resend', error: 'Error' } },
    ]);
    expect(JSON.stringify(lines)).not.toContain('victim');
  });

  it('at shutdown the queue is dropped, the running job is awaited, and nothing is accepted afterwards', async () => {
    const { logger, lines } = recordingLogger();
    const work = new DeferredWork(logger, { running: 1, queued: 4 });
    let finish: () => void = () => undefined;
    let finished = false;
    let queuedRan = false;
    work.defer('forgot', () => new Promise<void>((resolve) => (finish = () => { finished = true; resolve(); })));
    work.defer('forgot', () => {
      queuedRan = true;
      return Promise.resolve();
    });
    const closing = work.beforeApplicationShutdown();
    let closed = false;
    void closing.then(() => (closed = true));
    await tick();
    expect(closed).toBe(false);
    finish();
    await closing;
    expect(finished).toBe(true);
    expect(queuedRan).toBe(false);
    expect(work.defer('resend', () => Promise.resolve())).toBe(false);
    expect(lines[0]).toEqual({ level: 'warn', event: 'auth.deferred_dropped', fields: { job: 'shutdown', dropped: 1 } });
  });

  it('refuses limits that would never run anything', () => {
    const { logger } = recordingLogger();
    for (const limits of [{ running: 0, queued: 1 }, { running: Number.NaN, queued: 1 }, { running: 1, queued: -1 }, { running: 1, queued: 0.5 }]) {
      expect(() => new DeferredWork(logger, limits)).toThrow(RangeError);
    }
  });
});

describe('settings of the mail limits (T-434)', () => {
  it('safe defaults outside development and test; larger ones there; explicit variables win in both', () => {
    expect(authSettingsFromEnv({}).mailLimits).toEqual(MAIL_LIMITS);
    expect(authSettingsFromEnv({ NODE_ENV: 'production' }).mailLimits).toEqual(MAIL_LIMITS);
    expect(MAIL_LIMITS).toMatchObject({ perClientPerHour: 10, perHour: { unconfirmed: 200, account: 1000 }, slots: { unconfirmed: 2, account: 4 } });
    expect(authSettingsFromEnv({ NODE_ENV: 'development' }).mailLimits).toEqual(MAIL_LIMITS_DEVELOPMENT);
    expect(authSettingsFromEnv({ NODE_ENV: 'test' }).mailLimits).toEqual(MAIL_LIMITS_DEVELOPMENT);
    const env = {
      NODE_ENV: 'test',
      AUTH_MAIL_PER_CLIENT_PER_HOUR: ' 5 ',
      AUTH_MAIL_UNCONFIRMED_PER_HOUR: '50',
      AUTH_MAIL_ACCOUNT_PER_HOUR: '70',
      AUTH_MAIL_UNCONFIRMED_SLOTS: '1',
      AUTH_MAIL_ACCOUNT_SLOTS: '7',
    };
    expect(authSettingsFromEnv(env).mailLimits).toEqual({ perClientPerHour: 5, perHour: { unconfirmed: 50, account: 70 }, slots: { unconfirmed: 1, account: 7 } });
    expect(authSettingsFromEnv({ AUTH_MAIL_PER_CLIENT_PER_HOUR: '' }).mailLimits.perClientPerHour).toBe(10);
  });

  it('refuses malformed values, naming the variable', () => {
    for (const value of ['0', '-1', '1.5', '1e3', 'NaN', 'ten', '1000001', '0x10']) {
      expect(() => authSettingsFromEnv({ AUTH_MAIL_PER_CLIENT_PER_HOUR: value })).toThrow(/AUTH_MAIL_PER_CLIENT_PER_HOUR/);
      expect(() => authSettingsFromEnv({ AUTH_MAIL_UNCONFIRMED_PER_HOUR: value })).toThrow(AuthSettingsError);
    }
    expect(() => authSettingsFromEnv({ AUTH_MAIL_UNCONFIRMED_SLOTS: String(PROCESS_MAILER_SLOTS) })).toThrow(/AUTH_MAIL_UNCONFIRMED_SLOTS/);
    // The slots of both audiences together stay within the sends of the mailer of the process.
    expect(() => authSettingsFromEnv({ AUTH_MAIL_UNCONFIRMED_SLOTS: '4', AUTH_MAIL_ACCOUNT_SLOTS: '5' })).toThrow(/together at most 8/);
    expect(authSettingsFromEnv({ AUTH_MAIL_UNCONFIRMED_SLOTS: '4', AUTH_MAIL_ACCOUNT_SLOTS: '4' }).mailLimits.slots).toEqual({ unconfirmed: 4, account: 4 });
  });
});
