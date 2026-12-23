// The mail that anybody can make sign-in send (T-434): sign-up, verify-email resend, password forgot. Beside the pause of one minute
// per address (throttle.ts):
//  - per client (`ClientMailWindows`): the controller counts every such request per client address as the address limit of the
//    foundation sees it (IPv6 by its /64), and per IPv6 /48 (rotating /64s of one site gives no fresh windows), so one client cannot make
//    Dozor mail thousands of addresses or fill the password hasher;
//  - who it goes to (`AuthMailGate.admit`): mail to unconfirmed addresses has one budget per hour and process; mail to a confirmed account
//    a cap per account and hour (T-434 review B1: a shared budget of accounts could be drained by a few addresses of the attacker, and
//    every real reset would then be withheld; per account, an attacker only exhausts the accounts they target). A mail over its limit is
//    not made at all (no code, no link), and the answer stays the same (Q-73);
//  - send slots per audience (`AuthMailGate.send`): the mail of unconfirmed addresses holds at most its own slots of the process mailer
//    and waits in a short queue of its own, so a flood of it never takes the slots of the mail of confirmed accounts.
// Everything here is in the memory of ONE process (README "Mail abuse": N processes give N times the limits; the API has no Redis).
// Nothing logged here names an address, an account or a client, or carries a code or link: kinds, reasons and counts only.
import { ApiError, type Logger } from '../../app/index.ts';
import { type AddressedRequest, MAX_TRACKED_KEYS, RateLimiter, requestAddressKey, requestIpv6BlockKey } from '../../app/rate-limit.ts';
import type { AuthMail } from './mail.ts';
import type { AuthMailLimits, MailAudience } from './settings.ts';

export const HOUR_MS = 3_600_000;
/** Mails of one audience waiting for a send slot; one more is dropped. */
export const MAIL_QUEUE = 32;
/** Dropped mail (and dropped work, deferred.ts) is logged at most this often per kind of drop, with the count since the last line. */
export const DROP_LOG_MS = 60_000;

/** Sends one mail; resolves when the send has settled (sent or failed and logged), never rejects. */
export type Deliver = (mail: AuthMail) => Promise<void>;

/**
 * A warning that may come thousands of times a minute under a flood: the first one is logged at once, then at most one line per
 * `DROP_LOG_MS` and key, carrying how many happened since the last line (`dropped`).
 */
export class GroupedWarning {
  readonly #entries = new Map<string, { count: number; loggedAt: number | null }>();
  readonly #logger: Logger;
  readonly #event: string;
  readonly #now: () => number;

  constructor(logger: Logger, event: string, now: () => number) {
    this.#logger = logger;
    this.#event = event;
    this.#now = now;
  }

  /** `key` names the kind of drop (a few fixed values, so the map stays small); `fields` go into the line. */
  note(key: string, fields: Readonly<Record<string, string | number>>): void {
    const now = this.#now();
    const entry = this.#entries.get(key) ?? { count: 0, loggedAt: null };
    entry.count += 1;
    this.#entries.set(key, entry);
    if (entry.loggedAt !== null && now - entry.loggedAt < DROP_LOG_MS && now >= entry.loggedAt) return;
    this.#logger.warn(this.#event, { ...fields, dropped: entry.count });
    entry.count = 0;
    entry.loggedAt = now;
  }
}

/**
 * The windows of mail-making requests: sign-up, resend and forgot of one client share them. Per client (`requestAddressKey`, IPv6 by
 * its /64) `perClientPerHour`; per IPv6 /48 `perIpv6BlockPerHour`, counted only for a request its /64 allowed (one subscriber that
 * spends its own window does not also spend the block of its neighbours).
 * A /48 that has spent its window is refused BEFORE its /64 is looked at (T-434 round 2): a new /64 of it never gets an entry, so one
 * /48 adds at most `perIpv6BlockPerHour` keys to the client table, not 65 536 (filling it then takes ~1 000 /48s, not two).
 * Both tables keep every window that has not ended when they are full (app/rate-limit.ts `WhenFull`): a flood of new keys cannot evict,
 * and so reset, a window. While a table is full, new clients share one overflow window of `overflowPerHour`, much larger than the window
 * of one client: a full table slows newcomers down, it does not shut them out. Known clients keep their own windows.
 */
export class ClientMailWindows {
  readonly #clients: RateLimiter;
  readonly #blocks: RateLimiter;

  constructor(limits: AuthMailLimits, maxKeys: number = MAX_TRACKED_KEYS) {
    const whenFull = { overflowLimit: limits.overflowPerHour };
    this.#clients = new RateLimiter({ limit: limits.perClientPerHour, windowMs: HOUR_MS }, maxKeys, whenFull);
    this.#blocks = new RateLimiter({ limit: limits.perIpv6BlockPerHour, windowMs: HOUR_MS }, maxKeys, whenFull);
  }

  /** Counts one request of the client; 429 `rate_limited` with Retry-After over a window, the same for every address. */
  check(request: AddressedRequest, now: number): void {
    const block = requestIpv6BlockKey(request);
    const blockKey = block === null ? null : `auth-mail:${block}`;
    const wait =
      (blockKey === null ? null : this.#blocks.peek(blockKey, now)) ??
      this.#clients.hit(`auth-mail:${requestAddressKey(request)}`, now) ??
      (blockKey === null ? null : this.#blocks.hit(blockKey, now));
    if (wait !== null) throw new ApiError('rate_limited', 'too many requests, try again later', { headers: { 'retry-after': String(wait) } });
  }

  /** Keys in the client table (tests). */
  get clientKeys(): number {
    return this.#clients.size;
  }
}

/** The cap a mail to an account counts in: the "already have an account" notice, or a link or code (reset, confirmation). */
function capOf(kind: AuthMail['kind']): 'notice' | 'link' {
  return kind === 'signup_existing' ? 'notice' : 'link';
}

interface Lane {
  running: number;
  readonly slots: number;
  readonly waiting: AuthMail[];
}

export class AuthMailGate {
  /** Mail to unconfirmed addresses, per process: one key. */
  readonly #unconfirmed: RateLimiter;
  /**
   * Mail to confirmed accounts, per account id and kind (`capOf`). When full it evicts the oldest window (`evict-oldest`): the worst an attacker who fills it
   * gets is a fresh cap for an account (still bounded by the pause per address). `overflow` here would let a filled table withhold the
   * resets of every account not in it, the very attack of B1.
   */
  readonly #accounts: RateLimiter;
  readonly #lanes: Readonly<Record<MailAudience, Lane>>;
  readonly #drops: GroupedWarning;
  readonly #deliver: Deliver;
  readonly #logger: Logger;

  constructor(limits: AuthMailLimits, deliver: Deliver, logger: Logger, now: () => number) {
    const positive = (value: number, what: string): number => {
      if (!Number.isInteger(value) || value < 1) throw new RangeError(`${what}: a positive integer`);
      return value;
    };
    this.#unconfirmed = new RateLimiter({ limit: positive(limits.unconfirmedPerHour, 'mail budget of unconfirmed addresses'), windowMs: HOUR_MS });
    this.#accounts = new RateLimiter({ limit: positive(limits.perAccountPerHour, 'mail cap per account'), windowMs: HOUR_MS });
    this.#lanes = {
      unconfirmed: { running: 0, slots: positive(limits.slots.unconfirmed, 'mail slots of unconfirmed addresses'), waiting: [] },
      account: { running: 0, slots: positive(limits.slots.account, 'mail slots of accounts'), waiting: [] },
    };
    this.#deliver = deliver;
    this.#logger = logger;
    this.#drops = new GroupedWarning(logger, 'auth.mail_dropped', now);
  }

  /**
   * One mail anybody can trigger, decided now: true counts it. `unconfirmed` counts in the budget of the process, `account` in the cap of
   * that account (`accountId`, the id of the account the mail goes to). Called before the code or link is made: a mail over its limit
   * is never made. False is logged (audience, reason, kind), never answered.
   */
  admit(audience: MailAudience, accountId: string, kind: AuthMail['kind'], now: number): boolean {
    // Per account AND per kind of mail (T-434 round 2): sign-ups with the address of a victim exhaust only the cap of the notice, never
    // the one of the reset link.
    const allowed = audience === 'unconfirmed' ? this.#unconfirmed.hit('unconfirmed', now) === null : this.#accounts.hit(`${accountId}:${capOf(kind)}`, now) === null;
    if (allowed) return true;
    this.#dropped(audience, audience === 'unconfirmed' ? 'budget' : 'account_cap', kind);
    return false;
  }

  /** Sends in a slot of the audience, or queues it briefly; a full queue drops it (logged). Never throws, never waits. */
  send(audience: MailAudience, mail: AuthMail): void {
    const lane = this.#lanes[audience];
    if (lane.running < lane.slots) {
      this.#start(lane, mail);
      return;
    }
    if (lane.waiting.length < MAIL_QUEUE) {
      lane.waiting.push(mail);
      return;
    }
    this.#dropped(audience, 'busy', mail.kind);
  }

  /** Sends of the audience running now (tests). */
  running(audience: MailAudience): number {
    return this.#lanes[audience].running;
  }

  /** Mails of the audience waiting for a slot (tests). */
  waiting(audience: MailAudience): number {
    return this.#lanes[audience].waiting.length;
  }

  #start(lane: Lane, mail: AuthMail): void {
    lane.running += 1;
    let settled: Promise<void>;
    try {
      settled = this.#deliver(mail);
    } catch {
      settled = Promise.reject(new Error('the sender threw'));
    }
    void settled
      .catch(() => this.#logger.warn('auth.mail_failed', { kind: mail.kind, code: 'unknown' }))
      .finally(() => {
        lane.running -= 1;
        const next = lane.waiting.shift();
        if (next !== undefined) this.#start(lane, next);
      })
      .catch(() => undefined);
  }

  #dropped(audience: MailAudience, reason: 'budget' | 'account_cap' | 'busy', kind: AuthMail['kind']): void {
    this.#drops.note(`${audience}:${reason}`, { audience, reason, kind });
  }
}
