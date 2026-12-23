// The mail that anybody can make sign-in send (T-434): sign-up, verify-email resend, password forgot. Three limits beside the pause of
// one minute per address (throttle.ts):
//  - per client: the controller counts every such request in `clientMailWindow` (the client address as the address limit of the
//    foundation sees it, IPv6 by its /64), so one client cannot make Dozor mail thousands of addresses or fill the password hasher;
//  - per process and audience (`AuthMailGate.admit`): a budget per hour for the mail to unconfirmed addresses and one of its own for
//    confirmed accounts. A mail over its budget is not made at all (no code, no link), and the answer stays the same (Q-73);
//  - send slots per audience (`AuthMailGate.send`): the mail of unconfirmed addresses holds at most its own slots of the process mailer
//    and waits in a short queue of its own, so a flood of it never takes the slots of the mail of confirmed accounts.
// Everything here is in the memory of ONE process (README "Mail abuse": N processes give N times the budgets; the API has no Redis).
// Nothing logged here names an address or carries a code or link: the kind of the mail, the audience and counts only.
import type { Logger } from '../../app/index.ts';
import { RateLimiter } from '../../app/rate-limit.ts';
import type { AuthMail } from './mail.ts';
import type { AuthMailLimits, MailAudience } from './settings.ts';

export const HOUR_MS = 3_600_000;
/** Mails of one audience waiting for a send slot; one more is dropped. */
export const MAIL_QUEUE = 32;
/** Dropped mail is logged at most this often per audience and reason, with the count since the last line. */
export const DROP_LOG_MS = 60_000;

/** Sends one mail; resolves when the send has settled (sent or failed and logged), never rejects. */
export type Deliver = (mail: AuthMail) => Promise<void>;

/** The window of mail-making requests per client: sign-up, resend and forgot share it. */
export function clientMailWindow(limits: AuthMailLimits): RateLimiter {
  return new RateLimiter({ limit: limits.perClientPerHour, windowMs: HOUR_MS });
}

/** The key of a client in `clientMailWindow`: the `requestAddressKey` of app/rate-limit.ts. */
export function clientMailKey(addressKey: string): string {
  return `auth-mail:${addressKey}`;
}

interface Lane {
  running: number;
  readonly slots: number;
  readonly waiting: AuthMail[];
}

type DropReason = 'budget' | 'busy';

export class AuthMailGate {
  readonly #budgets: Readonly<Record<MailAudience, RateLimiter>>;
  readonly #lanes: Readonly<Record<MailAudience, Lane>>;
  readonly #drops = new Map<string, { count: number; loggedAt: number | null }>();
  readonly #deliver: Deliver;
  readonly #logger: Logger;
  readonly #now: () => number;

  constructor(limits: AuthMailLimits, deliver: Deliver, logger: Logger, now: () => number) {
    for (const audience of ['unconfirmed', 'account'] as const) {
      const slots = limits.slots[audience];
      const perHour = limits.perHour[audience];
      if (!Number.isInteger(slots) || slots < 1) throw new RangeError(`mail slots of ${audience}: a positive integer`);
      if (!Number.isInteger(perHour) || perHour < 1) throw new RangeError(`mail budget of ${audience}: a positive integer`);
    }
    this.#budgets = {
      unconfirmed: new RateLimiter({ limit: limits.perHour.unconfirmed, windowMs: HOUR_MS }),
      account: new RateLimiter({ limit: limits.perHour.account, windowMs: HOUR_MS }),
    };
    this.#lanes = {
      unconfirmed: { running: 0, slots: limits.slots.unconfirmed, waiting: [] },
      account: { running: 0, slots: limits.slots.account, waiting: [] },
    };
    this.#deliver = deliver;
    this.#logger = logger;
    this.#now = now;
  }

  /**
   * One mail of `audience` within the budget of this hour: true counts it. Called when the mail is decided, before its code or link is
   * made: a mail over the budget is never made. False is logged (kind only), never answered.
   */
  admit(audience: MailAudience, kind: AuthMail['kind'], now: number): boolean {
    if (this.#budgets[audience].hit(audience, now) === null) return true;
    this.#dropped(audience, 'budget', kind);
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

  #dropped(audience: MailAudience, reason: DropReason, kind: AuthMail['kind']): void {
    const key = `${audience}:${reason}`;
    const now = this.#now();
    const entry = this.#drops.get(key) ?? { count: 0, loggedAt: null };
    entry.count += 1;
    this.#drops.set(key, entry);
    if (entry.loggedAt !== null && now - entry.loggedAt < DROP_LOG_MS) return;
    this.#logger.warn('auth.mail_dropped', { audience, reason, kind, dropped: entry.count });
    entry.count = 0;
    entry.loggedAt = now;
  }
}
