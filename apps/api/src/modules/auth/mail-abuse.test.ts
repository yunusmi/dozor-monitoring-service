// T-434: the limits of the mail anybody can make sign-in send (mail-gate.ts), the work after the answer (deferred.ts), their settings and
// the client keys they share with the address limit of the foundation (app/rate-limit.ts).
import { describe, expect, it } from 'vitest';
import type { Logger } from '../../app/index.ts';
import { type AddressedRequest, ipv6BlockKey, RateLimiter, requestAddressKey, requestIpv6BlockKey } from '../../app/rate-limit.ts';
import { DeferredWork } from './deferred.ts';
import type { AuthMail } from './mail.ts';
import { AuthMailGate, ClientMailWindows, DROP_LOG_MS, HOUR_MS, MAIL_QUEUE } from './mail-gate.ts';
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

const LIMITS: AuthMailLimits = { perClientPerHour: 3, perIpv6BlockPerHour: 5, overflowPerHour: 20, unconfirmedPerHour: 2, perAccountPerHour: 2, slots: { unconfirmed: 2, account: 4 } };
const A = '0190a5b0-0000-7000-8000-00000000000a';
const B = '0190a5b0-0000-7000-8000-00000000000b';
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
const at0 = (): number => 0;

/** A request as Express leaves it: `ip` beside the socket. */
function requestOf(ip: string | undefined, remote: string | undefined): AddressedRequest {
  const request = { ip, socket: { remoteAddress: remote } };
  return request;
}

function refusal(fn: () => void): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
}

describe('who the mail goes to (T-434, review B1)', () => {
  it('unconfirmed addresses share one budget per process: the limit-th mail goes, the next does not', () => {
    const { logger } = recordingLogger();
    const gate = new AuthMailGate(LIMITS, () => Promise.resolve(), logger, at0);
    expect(gate.admit('unconfirmed', A, 'verify_code', 1_000)).toBe(true);
    expect(gate.admit('unconfirmed', B, 'verify_code', 1_001)).toBe(true);
    expect(gate.admit('unconfirmed', A, 'password_reset', 1_002)).toBe(false);
  });

  it('a confirmed account has a cap of its own: exhausting the caps of other accounts never withholds its mail', () => {
    const { logger } = recordingLogger();
    const gate = new AuthMailGate(LIMITS, () => Promise.resolve(), logger, at0);
    // The attacker exhausts the caps of many accounts (their own addresses, or victims they flood).
    for (let i = 0; i < 1_000; i += 1) {
      const id = `attacker-${i}`;
      gate.admit('account', id, 'password_reset', 1_000);
      gate.admit('account', id, 'password_reset', 1_000);
      expect(gate.admit('account', id, 'password_reset', 1_000)).toBe(false);
    }
    // And the budget of unconfirmed addresses.
    gate.admit('unconfirmed', A, 'verify_code', 1_000);
    gate.admit('unconfirmed', A, 'verify_code', 1_000);
    expect(gate.admit('unconfirmed', A, 'verify_code', 1_000)).toBe(false);
    // The real owner still gets the reset link, twice within the hour; the third is withheld (only that account is affected).
    expect([1, 2, 3].map(() => gate.admit('account', B, 'password_reset', 2_000))).toEqual([true, true, false]);
  });

  it('the cap of an account counts each kind on its own: sign-ups with its address never use up its reset links (round 2)', () => {
    const { logger } = recordingLogger();
    const gate = new AuthMailGate(LIMITS, () => Promise.resolve(), logger, at0);
    // The attacker signs up with the address of the victim until the notice is withheld.
    expect([1, 2, 3, 4].map(() => gate.admit('account', B, 'signup_existing', 1_000))).toEqual([true, true, false, false]);
    // The reset links of the victim are untouched.
    expect([1, 2, 3].map(() => gate.admit('account', B, 'password_reset', 1_000))).toEqual([true, true, false]);
    // And the other way round: spent reset links leave the notices of another account alone.
    expect(gate.admit('account', A, 'password_reset', 1_000)).toBe(true);
    expect(gate.admit('account', A, 'signup_existing', 1_000)).toBe(true);
  });

  it('the limits are per hour: one millisecond before the hour still refused, at the hour a new window', () => {
    const { logger } = recordingLogger();
    const gate = new AuthMailGate(LIMITS, () => Promise.resolve(), logger, at0);
    gate.admit('unconfirmed', A, 'verify_code', 0);
    gate.admit('unconfirmed', A, 'verify_code', 0);
    expect(gate.admit('unconfirmed', A, 'verify_code', HOUR_MS - 1)).toBe(false);
    expect(gate.admit('unconfirmed', A, 'verify_code', HOUR_MS)).toBe(true);
    gate.admit('account', B, 'password_reset', 0);
    gate.admit('account', B, 'password_reset', 0);
    expect(gate.admit('account', B, 'password_reset', HOUR_MS - 1)).toBe(false);
    expect(gate.admit('account', B, 'password_reset', HOUR_MS)).toBe(true);
  });

  it('refuses limits that are not positive integers (NaN, 0, fractions) instead of failing open', () => {
    const { logger } = recordingLogger();
    const deliver = (): Promise<void> => Promise.resolve();
    for (const bad of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => new AuthMailGate({ ...LIMITS, slots: { ...LIMITS.slots, unconfirmed: bad } }, deliver, logger, at0)).toThrow(RangeError);
      expect(() => new AuthMailGate({ ...LIMITS, perAccountPerHour: bad }, deliver, logger, at0)).toThrow(RangeError);
      expect(() => new AuthMailGate({ ...LIMITS, unconfirmedPerHour: bad }, deliver, logger, at0)).toThrow(RangeError);
    }
  });

  it('a refused mail is logged with its audience, reason and kind, never an address or account; at most once a minute, with the count', () => {
    const { logger, lines } = recordingLogger();
    let now = 0;
    const gate = new AuthMailGate({ ...LIMITS, unconfirmedPerHour: 1, perAccountPerHour: 1 }, () => Promise.resolve(), logger, () => now);
    gate.admit('unconfirmed', A, 'verify_code', 0);
    for (let i = 0; i < 5; i += 1) gate.admit('unconfirmed', A, 'verify_code', 0);
    expect(lines).toEqual([{ level: 'warn', event: 'auth.mail_dropped', fields: { audience: 'unconfirmed', reason: 'budget', kind: 'verify_code', dropped: 1 } }]);
    now = DROP_LOG_MS - 1;
    gate.admit('unconfirmed', A, 'verify_code', 0);
    expect(lines).toHaveLength(1);
    now = DROP_LOG_MS;
    gate.admit('unconfirmed', A, 'verify_code', 0);
    expect(lines[1]).toEqual({ level: 'warn', event: 'auth.mail_dropped', fields: { audience: 'unconfirmed', reason: 'budget', kind: 'verify_code', dropped: 6 } });
    gate.admit('account', B, 'password_reset', 0);
    gate.admit('account', B, 'password_reset', 0);
    expect(lines[2]).toEqual({ level: 'warn', event: 'auth.mail_dropped', fields: { audience: 'account', reason: 'account_cap', kind: 'password_reset', dropped: 1 } });
    expect(JSON.stringify(lines)).not.toContain(B);
  });
});

describe('send slots per audience (T-434)', () => {
  it('a flood of unconfirmed mail holds only its own slots and queue; the mail of an account still goes out at once', async () => {
    const { logger, lines } = recordingLogger();
    const held = heldDelivery();
    const gate = new AuthMailGate(LIMITS, held.deliver, logger, at0);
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
    const gate = new AuthMailGate(LIMITS, held.deliver, logger, at0);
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
    }, logger, at0);
    gate.send('account', reset('owner@example.com'));
    await tick();
    await tick();
    expect(gate.running('account')).toBe(0);
    expect(lines).toEqual([{ level: 'warn', event: 'auth.mail_failed', fields: { kind: 'password_reset', code: 'unknown' } }]);
  });
});

describe('the windows per client (T-434, review I4)', () => {
  const retryOf = (error: unknown): unknown => (error instanceof Error ? Reflect.get(error, 'headers') : null);

  it('one window per client, IPv6 by its /64; over it 429 with Retry-After; another client and the next hour are free', () => {
    const windows = new ClientMailWindows(LIMITS);
    for (let i = 0; i < 3; i += 1) windows.check(requestOf('192.0.2.1', '10.0.0.1'), 1_000);
    const refused = refusal(() => windows.check(requestOf('192.0.2.1', '10.0.0.1'), 1_000));
    expect(refused).toMatchObject({ code: 'rate_limited' });
    expect(retryOf(refused)).toEqual({ 'retry-after': String(HOUR_MS / 1000) });
    expect(refusal(() => windows.check(requestOf('192.0.2.2', '10.0.0.1'), 1_000))).toBeNull();
    expect(refusal(() => windows.check(requestOf('192.0.2.1', '10.0.0.1'), 1_000 + HOUR_MS))).toBeNull();
  });

  it('IPv6: the /64 has its window, the /48 a coarser one; rotating /64s inside one /48 stops at the /48 limit; the next /48 is free', () => {
    const windows = new ClientMailWindows(LIMITS);
    // Three /64s of one /48, each within its own window of 3: the fifth request of the block is the last one it allows.
    const outcomes: boolean[] = [];
    for (const subnet of ['1', '2', '3', '4', '5', '6']) outcomes.push(refusal(() => windows.check(requestOf(`2001:db8:7:${subnet}::1`, undefined), 0)) === null);
    expect(outcomes).toEqual([true, true, true, true, true, false]);
    expect(refusal(() => windows.check(requestOf('2001:db8:8:1::1', undefined), 0))).toBeNull();
  });

  it('a /64 that spends its own window does not also spend the /48 of its neighbours', () => {
    const windows = new ClientMailWindows(LIMITS);
    for (let i = 0; i < 20; i += 1) refusal(() => windows.check(requestOf('2001:db8:9:1::1', undefined), 0));
    // The block counted only the 3 the /64 allowed: 2 left for the neighbours.
    expect(refusal(() => windows.check(requestOf('2001:db8:9:2::1', undefined), 0))).toBeNull();
    expect(refusal(() => windows.check(requestOf('2001:db8:9:3::1', undefined), 0))).toBeNull();
    expect(refusal(() => windows.check(requestOf('2001:db8:9:4::1', undefined), 0))).not.toBeNull();
  });

  it('many /64s of one /48 never grow the client table past about the /48 limit: a spent /48 is refused before its /64 is stored (round 2)', () => {
    const windows = new ClientMailWindows(LIMITS);
    let allowed = 0;
    for (let i = 0; i < 5_000; i += 1) {
      if (refusal(() => windows.check(requestOf(`2001:db8:aa:${i.toString(16)}::1`, undefined), 0)) === null) allowed += 1;
    }
    expect(allowed).toBe(LIMITS.perIpv6BlockPerHour);
    expect(windows.clientKeys).toBe(LIMITS.perIpv6BlockPerHour);
    // A /64 refused by its own window still does not count against the /48 (round 1 rule kept).
    const other = new ClientMailWindows(LIMITS);
    for (let i = 0; i < 10; i += 1) refusal(() => other.check(requestOf('2001:db8:bb:1::1', undefined), 0));
    expect([2, 3, 4].map((n) => refusal(() => other.check(requestOf(`2001:db8:bb:${n}::1`, undefined), 0)) === null)).toEqual([true, true, false]);
  });

  it('a full table keeps every live window (no reset by eviction) and still lets NEW clients through, up to the overflow limit', () => {
    const windows = new ClientMailWindows({ ...LIMITS, perClientPerHour: 2, overflowPerHour: 20 }, 4);
    // The attacker spends their window; one known client; then the table is filled with new addresses.
    windows.check(requestOf('198.51.100.1', undefined), 0);
    windows.check(requestOf('198.51.100.1', undefined), 0);
    windows.check(requestOf('192.0.2.50', undefined), 0);
    windows.check(requestOf('203.0.113.1', undefined), 1);
    windows.check(requestOf('203.0.113.2', undefined), 1);
    expect(windows.clientKeys).toBe(4);
    // Its own window is still there and still spent.
    expect(refusal(() => windows.check(requestOf('198.51.100.1', undefined), 2))).not.toBeNull();
    // A client known before the flood keeps its own window.
    expect(refusal(() => windows.check(requestOf('192.0.2.50', undefined), 2))).toBeNull();
    // New clients go through the shared overflow window: 20 of them in the hour (not 2, the window of one client), then 429.
    const newcomers = Array.from({ length: 25 }, (_, i) => refusal(() => windows.check(requestOf(`192.0.2.${100 + i}`, undefined), 3)) === null);
    expect(newcomers.filter(Boolean)).toHaveLength(20);
    expect(newcomers.slice(20)).toEqual([false, false, false, false, false]);
    expect(windows.clientKeys).toBe(4);
    // Once the windows end, room again.
    expect(refusal(() => windows.check(requestOf('192.0.2.99', undefined), HOUR_MS + 3))).toBeNull();
  });

  it('peek counts and stores nothing, and answers what the next hit would', () => {
    const limiter = new RateLimiter({ limit: 2, windowMs: HOUR_MS }, 2, { overflowLimit: 1 });
    expect(limiter.peek('a', 0)).toBeNull();
    expect(limiter.size).toBe(0);
    limiter.hit('a', 0);
    expect(limiter.peek('a', 0)).toBeNull();
    limiter.hit('a', 0);
    expect(limiter.peek('a', 1_000)).toBe(HOUR_MS / 1000 - 1);
    expect(limiter.peek('a', HOUR_MS)).toBeNull();
    limiter.hit('b', 1);
    // Full of live windows: a new key would go to the overflow window, unused yet.
    expect(limiter.peek('c', 2)).toBeNull();
    expect(limiter.hit('c', 2)).toBeNull();
    expect(limiter.peek('d', 3)).not.toBeNull();
    expect(limiter.hit('d', 3)).not.toBeNull();
    expect(limiter.size).toBe(2);
  });

  it('the evict-oldest table of the foundation is unchanged: a full table evicts the oldest window', () => {
    const limiter = new RateLimiter({ limit: 1, windowMs: HOUR_MS }, 2);
    expect(limiter.hit('a', 0)).toBeNull();
    expect(limiter.hit('a', 0)).not.toBeNull();
    limiter.hit('b', 1);
    limiter.hit('c', 2);
    expect(limiter.hit('a', 3)).toBeNull();
  });

  it('reads the address the foundation reads: Express ip first (trusted proxies), else the socket; nothing usable is one key', () => {
    expect(requestAddressKey(requestOf('198.51.100.7', '10.0.0.1'))).toBe('198.51.100.7');
    expect(requestAddressKey({ socket: { remoteAddress: '::ffff:198.51.100.7' } })).toBe('198.51.100.7');
    expect(requestAddressKey(requestOf('', '10.0.0.1'))).toBe('10.0.0.1');
    expect(requestAddressKey(requestOf(undefined, undefined))).toBe('unknown');
    expect(requestAddressKey({ socket: {} })).toBe('unknown');
    expect(requestIpv6BlockKey(requestOf('2001:db8:1:2::1', '10.0.0.1'))).toBe('2001:db8:1::/48');
  });

  it('the /48 of IPv6 only: IPv4, mapped IPv4 and malformed addresses have none', () => {
    expect(ipv6BlockKey('2001:DB8:abcd:12::1')).toBe('2001:db8:abcd::/48');
    expect(ipv6BlockKey('2001:db8:abcd:ffff:ffff:ffff:ffff:ffff')).toBe('2001:db8:abcd::/48');
    expect(ipv6BlockKey('fe80::1%eth0')).toBe('fe80:0:0::/48');
    for (const none of [undefined, '', '192.0.2.1', '::ffff:192.0.2.1', '1:2:3', 'nonsense']) expect(ipv6BlockKey(none)).toBeNull();
  });
});

describe('work after the answer (T-434)', () => {
  const limits = (running: number, queued: number, drainMs = 1_000) => ({ running, queued, drainMs });

  it('runs at most `running` jobs at once, queues `queued`, drops the next one, logged grouped per minute with its label only', async () => {
    const { logger, lines } = recordingLogger();
    let now = 0;
    const work = new DeferredWork(logger, () => now, limits(2, 1));
    const release: Array<() => void> = [];
    let started = 0;
    const job = () =>
      new Promise<void>((resolve) => {
        started += 1;
        release.push(resolve);
      });
    expect([work.defer('forgot', job), work.defer('forgot', job), work.defer('resend', job)]).toEqual([true, true, true]);
    expect(started).toBe(2);
    for (let i = 0; i < 5; i += 1) expect(work.defer('resend', job)).toBe(false);
    expect(lines).toEqual([{ level: 'warn', event: 'auth.deferred_dropped', fields: { job: 'resend', reason: 'full', dropped: 1 } }]);
    now = DROP_LOG_MS;
    work.defer('resend', job);
    expect(lines[1]).toEqual({ level: 'warn', event: 'auth.deferred_dropped', fields: { job: 'resend', reason: 'full', dropped: 5 } });
    release[0]?.();
    await tick();
    await tick();
    expect(started).toBe(3);
    for (const done of release) done();
    await work.idle();
  });

  it('a failing job is logged at error level by its label, the name and code of the error, never its message; the next job still runs', async () => {
    const { logger, lines } = recordingLogger();
    const work = new DeferredWork(logger, at0, limits(1, 4));
    let ran = false;
    work.defer('forgot', () => Promise.reject(Object.assign(new TypeError('insert failed for victim@example.com'), { code: '23505' })));
    work.defer('resend', () => {
      throw new Error('sync victim@example.com');
    });
    work.defer('resend', () => {
      ran = true;
      return Promise.resolve();
    });
    await work.idle();
    expect(ran).toBe(true);
    expect(lines.map((l) => [l.level, l.event])).toEqual([
      ['error', 'auth.deferred_failed'],
      ['error', 'auth.deferred_failed'],
    ]);
    const [first, second] = lines.map((l) => l.fields);
    expect(first).toMatchObject({ name: 'TypeError', message: 'deferred forgot failed', code: '23505' });
    expect(second).toMatchObject({ name: 'Error', message: 'deferred resend failed' });
    expect(JSON.stringify(lines.map((l) => (l.fields instanceof Error ? { ...l.fields, message: l.fields.message, stack: l.fields.stack } : l.fields)))).not.toContain('victim');
  });

  it('at shutdown (after the HTTP server closed) the queue still runs; nothing new is accepted', async () => {
    const { logger, lines } = recordingLogger();
    const work = new DeferredWork(logger, at0, limits(1, 4));
    let finish: () => void = () => undefined;
    let queuedRan = false;
    work.defer('forgot', () => new Promise<void>((resolve) => (finish = resolve)));
    work.defer('forgot', () => {
      queuedRan = true;
      return Promise.resolve();
    });
    const closing = work.onApplicationShutdown();
    expect(work.defer('resend', () => Promise.resolve())).toBe(false);
    let closed = false;
    void closing.then(() => (closed = true));
    await tick();
    expect(closed).toBe(false);
    finish();
    await closing;
    expect(queuedRan).toBe(true);
    expect(lines).toEqual([{ level: 'warn', event: 'auth.deferred_dropped', fields: { job: 'resend', reason: 'shutdown', dropped: 1 } }]);
  });

  it('shutdown waits at most drainMs; what is left is dropped and counted', async () => {
    const { logger, lines } = recordingLogger();
    const work = new DeferredWork(logger, at0, limits(1, 4, 20));
    let queuedRan = false;
    work.defer('forgot', () => new Promise<void>(() => undefined));
    work.defer('forgot', () => {
      queuedRan = true;
      return Promise.resolve();
    });
    const started = Date.now();
    await work.onApplicationShutdown();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(queuedRan).toBe(false);
    expect(lines).toEqual([{ level: 'warn', event: 'auth.deferred_dropped', fields: { reason: 'shutdown_timeout', dropped: 2 } }]);
  });

  it('refuses limits that would never run anything', () => {
    const { logger } = recordingLogger();
    for (const bad of [limits(0, 1), limits(Number.NaN, 1), limits(1, -1), limits(1, 0.5), limits(1, 1, -1)]) {
      expect(() => new DeferredWork(logger, at0, bad)).toThrow(RangeError);
    }
  });
});

describe('settings of the mail limits (T-434)', () => {
  it('safe defaults outside development and test; larger ones there; explicit variables win in both', () => {
    expect(authSettingsFromEnv({}).mailLimits).toEqual(MAIL_LIMITS);
    expect(authSettingsFromEnv({ NODE_ENV: 'production' }).mailLimits).toEqual(MAIL_LIMITS);
    expect(MAIL_LIMITS).toEqual({ perClientPerHour: 10, perIpv6BlockPerHour: 100, overflowPerHour: 1000, unconfirmedPerHour: 200, perAccountPerHour: 5, slots: { unconfirmed: 2, account: 4 } });
    expect(authSettingsFromEnv({ NODE_ENV: 'development' }).mailLimits).toEqual(MAIL_LIMITS_DEVELOPMENT);
    expect(authSettingsFromEnv({ NODE_ENV: 'test' }).mailLimits).toEqual(MAIL_LIMITS_DEVELOPMENT);
    const env = {
      NODE_ENV: 'test',
      AUTH_MAIL_PER_CLIENT_PER_HOUR: ' 5 ',
      AUTH_MAIL_PER_IPV6_BLOCK_PER_HOUR: '40',
      AUTH_MAIL_OVERFLOW_PER_HOUR: '400',
      AUTH_MAIL_UNCONFIRMED_PER_HOUR: '50',
      AUTH_MAIL_PER_ACCOUNT_PER_HOUR: '3',
      AUTH_MAIL_UNCONFIRMED_SLOTS: '1',
      AUTH_MAIL_ACCOUNT_SLOTS: '7',
    };
    expect(authSettingsFromEnv(env).mailLimits).toEqual({ perClientPerHour: 5, perIpv6BlockPerHour: 40, overflowPerHour: 400, unconfirmedPerHour: 50, perAccountPerHour: 3, slots: { unconfirmed: 1, account: 7 } });
    expect(authSettingsFromEnv({ AUTH_MAIL_PER_CLIENT_PER_HOUR: '' }).mailLimits.perClientPerHour).toBe(10);
  });

  it('refuses malformed values, naming the variable', () => {
    for (const value of ['0', '-1', '1.5', '1e3', 'NaN', 'ten', '1000001', '0x10']) {
      expect(() => authSettingsFromEnv({ AUTH_MAIL_PER_CLIENT_PER_HOUR: value })).toThrow(/AUTH_MAIL_PER_CLIENT_PER_HOUR/);
      expect(() => authSettingsFromEnv({ AUTH_MAIL_PER_IPV6_BLOCK_PER_HOUR: value })).toThrow(/AUTH_MAIL_PER_IPV6_BLOCK_PER_HOUR/);
      expect(() => authSettingsFromEnv({ AUTH_MAIL_OVERFLOW_PER_HOUR: value })).toThrow(/AUTH_MAIL_OVERFLOW_PER_HOUR/);
      expect(() => authSettingsFromEnv({ AUTH_MAIL_UNCONFIRMED_PER_HOUR: value })).toThrow(AuthSettingsError);
      expect(() => authSettingsFromEnv({ AUTH_MAIL_PER_ACCOUNT_PER_HOUR: value })).toThrow(/AUTH_MAIL_PER_ACCOUNT_PER_HOUR/);
    }
    expect(() => authSettingsFromEnv({ AUTH_MAIL_PER_ACCOUNT_PER_HOUR: '1001' })).toThrow(/AUTH_MAIL_PER_ACCOUNT_PER_HOUR/);
    expect(() => authSettingsFromEnv({ AUTH_MAIL_UNCONFIRMED_SLOTS: String(PROCESS_MAILER_SLOTS) })).toThrow(/AUTH_MAIL_UNCONFIRMED_SLOTS/);
    // The slots of both audiences together stay within the sends of the mailer of the process.
    expect(() => authSettingsFromEnv({ AUTH_MAIL_UNCONFIRMED_SLOTS: '4', AUTH_MAIL_ACCOUNT_SLOTS: '5' })).toThrow(/together at most 8/);
    expect(authSettingsFromEnv({ AUTH_MAIL_UNCONFIRMED_SLOTS: '4', AUTH_MAIL_ACCOUNT_SLOTS: '4' }).mailLimits.slots).toEqual({ unconfirmed: 4, account: 4 });
  });
});
