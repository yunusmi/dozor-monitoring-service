// Numbers and open choices of the status page mail (T-271) in one place. The 24 h lead is the spec (BUSINESS_LOGIC 7, "плановые работы
// рассылаются за 24 ч"); everything else is either a bound of this process or an INTERIM reading named here, see README.md.

const HOUR_MS = 3_600_000;

export interface StatusMailParams {
  /** BUSINESS_LOGIC 7: a maintenance window is mailed this long before it starts (or at once when it is planned later than that). */
  readonly maintenanceLeadMs: number;
  /**
   * INTERIM (open, not in the spec): who hears of an update whose incident touches no component of the page (no incident, no root
   * service, or a service the page does not show). `whole_page`: every subscriber of the page; `nobody`: only subscribers of the whole
   * page (an empty choice of components).
   */
  readonly untouchedUpdate: 'whole_page' | 'nobody';
}

export const STATUS_MAIL_PARAMS: StatusMailParams = Object.freeze({
  maintenanceLeadMs: 24 * HOUR_MS,
  untouchedUpdate: 'whole_page',
});

/** Telegram subscribers of status pages (T-381). */
export interface StatusTelegramParams {
  /**
   * INTERIM (open, not in the spec): when the private chat of a subscriber refuses messages for good (403: the person blocked or stopped
   * the bot; 400 chat not found), `stop` ends the subscription (unsubscribed_at, as the unsubscribe link does: «Stop bot» is how a
   * Telegram user says stop); `keep` leaves it, and every later update fails the same way.
   */
  readonly refused: 'stop' | 'keep';
}

export const STATUS_TELEGRAM_PARAMS: StatusTelegramParams = Object.freeze({ refused: 'stop' });

/** Maintenance sweep: one pass every tick over at most SWEEP_ORGS companies (the next pass goes on after the last one). */
export const SWEEP_TICK_MS = 10_000;
export const SWEEP_ORGS = 100;
/** Windows of one company announced in one pass (the rest in the next pass of that company). */
export const SWEEP_WINDOWS = 50;

/** The automatic status page update of a Critical incident (T-268, auto.ts). */
export interface AutoUpdateParams {
  /**
   * OPEN (T-268): the reasons of a step0 message that count as "a Critical incident opens". `opened` only: the end of a maintenance
   * label (`maintenance_ended`) and the first notice of an incident released from a dependency incident (`first_notice`) publish nothing.
   */
  readonly reasons: readonly string[];
  /** OPEN (T-268): the state of the automatic update. */
  readonly state: 'investigating' | 'identified';
  /** OPEN (T-268): incidents of which environments are published; `production` is the rule of the public feed (FEED_PARAMS.environments). */
  readonly environments: 'production' | 'any';
  /** Bound of one opening: at most this many pages (id order); more are left out and reported (`status.auto_pages_cut`). */
  readonly maxPages: number;
}

export const AUTO_UPDATE_PARAMS: AutoUpdateParams = Object.freeze({
  reasons: Object.freeze(['opened']),
  state: 'investigating',
  environments: 'production',
  maxPages: 50,
});
