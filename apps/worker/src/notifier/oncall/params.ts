// The open choices of the person-addressed deliveries (T-340): swap notices (T-260), shift reminders, digests and SLO burn alerts
// (T-328). Each is a field of PersonNoticePolicy, which the composition passes explicitly (worker.ts); the INTERIM values below are what
// it passes until the owner answers. Nothing here has a silent default.

const MINUTE_MS = 60_000;

/**
 * OWNER QUESTION (T-260 review m3, open; BUSINESS_LOGIC 6): a swap notice is not sent when the shift it is about started more than this
 * long ago (at the take of the row, by the clock of the database), or has ended. The swap request itself still expires (the T-260 sweep);
 * only the notice is left out, logged as `notifier.swap_notice_stale`. So a deploy after a downtime sends no burst of stale notices (the
 * sweep expires the requests of every shift that started meanwhile and writes one notice each). 60 minutes follows the outbox rule of
 * BUSINESS_LOGIC 6 (messages older than 60 min are expired). Exactly this long after the start is still sent.
 */
export const SWAP_NOTICE_WINDOW_AFTER_START_MS = 60 * MINUTE_MS;

export interface PersonNoticePolicy {
  /**
   * OPEN (no product answer): the personal rule (user_rules.severity) that a swap notice and a shift reminder follow: its channels, its
   * delays and its quiet hours (Q-30 of NotifierPolicy decides what quiet hours do). Neither notice is an alert of an incident; INTERIM
   * `warning`, the rule of the ordinary messages. A critical SLO burn alert to the admins always follows the `critical` rule (spec).
   */
  readonly noticeRule: 'warning' | 'critical';
  /**
   * OWNER QUESTION m3: SWAP_NOTICE_WINDOW_AFTER_START_MS. T-369 (accepted 2026-12-20, "still no notice for shifts started more than
   * 60 min ago"): the same window applies to shift reminders, and to both again whenever a notice held through quiet hours is due.
   */
  readonly swapNoticeWindowMs: number;
}

/** What the composition passes until the owner answers (DECISIONS T-340). */
export const INTERIM_PERSON_NOTICE_POLICY: PersonNoticePolicy = Object.freeze({
  noticeRule: 'warning',
  swapNoticeWindowMs: SWAP_NOTICE_WINDOW_AFTER_START_MS,
});

/** A policy the planner can work with: a malformed window would send stale notices or none at all, so it stops the start. */
export function checkPersonNoticePolicy(policy: PersonNoticePolicy): void {
  if (policy.noticeRule !== 'warning' && policy.noticeRule !== 'critical') throw new RangeError('noticeRule must be warning or critical');
  const window = policy.swapNoticeWindowMs;
  if (!Number.isSafeInteger(window) || window < 0 || window > 24 * 60 * MINUTE_MS) throw new RangeError('swapNoticeWindowMs must be 0..24 h');
}
