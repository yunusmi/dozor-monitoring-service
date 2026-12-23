// Numbers of the notifier in one place. Q-52 (owner 2026-12-01, "as you advise"): clock skew 60 s, maximum wait 60 min, at most
// 10 personal steps, a step delay of at most 60 min. The rest are bounds of this process (leases, batches), not product decisions.
import { type OutboxPolicy, type RuleLimits, SPEC_OUTBOX_POLICY } from '@dozor/core/notify';
import type { NotifierPolicy, RecoveryWithoutChoice } from './audience.ts';

const MINUTE_MS = 60_000;

/** Q-52: clock skew between the API, the workers and the database that is normal and not reported. */
export const CLOCK_SKEW_MS = 60_000;
/** Q-52: longest legitimate wait before the first attempt (due_at - created_at). */
export const MAX_WAIT_MS = 60 * MINUTE_MS;
/** Q-52: personal rules: at most 10 steps, a step delay of at most 60 min (the API validates the same limits on save, T-061). */
export const PERSONAL_LIMITS: RuleLimits = { maxSteps: 10, maxDelayS: 60 * 60 };

/** The outbox policy of core with the values of Q-52; maxAttempts is replaced by the max_attempts of each row. */
export const OUTBOX_POLICY: OutboxPolicy = { ...SPEC_OUTBOX_POLICY, clockSkewMs: CLOCK_SKEW_MS, maxWaitMs: MAX_WAIT_MS };

/** The policy of one row: its own max_attempts (the column is 1..100), everything else as above. */
export function policyOf(maxAttempts: number): OutboxPolicy {
  return { ...OUTBOX_POLICY, maxAttempts };
}

/**
 * The relay claims a row it publishes for this long (next_retry_at). A message the broker lost, or a consumer that never took it, is
 * published again after the claim: nothing is lost, it only waits. Longer than the way through the queue, much shorter than the expiry.
 */
export const CLAIM_LEASE_MS = 60_000;
/**
 * A consumer takes a claimed row for this long before it delivers. Longer than any delivery (mail at most MAIL_TOTAL_TIMEOUT_MS, a
 * webhook at most WEBHOOK_TIMEOUT_MS, a fan-out at most SCOPE_TIMEOUT_MS): a second copy of the message finds the row taken.
 */
export const TAKE_LEASE_MS = 180_000;
/** Time limit of one database scope of the notifier. */
export const SCOPE_TIMEOUT_MS = 20_000;
/** What a handler leaves of the take: its signal aborts this long before the take lapses, so the result is written while it holds. */
export const TAKE_MARGIN_MS = 30_000;
/** A delivery taken by an instance without its sender waits this long for another instance (no attempt counted, the expiry bounds it). */
export const NO_SENDER_WAIT_MS = 60_000;
/** Upper bound of the total time of one mail; the mailer config of the composition must not be longer. */
export const MAIL_TOTAL_TIMEOUT_MS = 60_000;
/** Upper bound of one webhook request (resolution, connection, TLS, response headers). */
export const WEBHOOK_TIMEOUT_MS = 15_000;

/** Relay: one look at the outbox every tick, at most this many rows. */
export const RELAY_TICK_MS = 1_000;
export const RELAY_BATCH = 100;

/**
 * T-369 (owner 2026-12-20: swap requests and shift reminders are delivered after quiet hours instead of dropped): a notice that quiet
 * hours postpone is held by a chain of `notice_hold` rows, each due at most MAX_WAIT_MS after it was written (Q-52 stays as it is).
 * A step later than MAX_HOLD_MS after its message is left out and reported (quiet hours are shorter than a day; the bound only stops
 * data that would hold a notice for ever). MAX_HOLD_HOPS bounds the chain: one hop per MAX_WAIT_MS of the wait plus one per step time.
 */
export const MAX_HOLD_MS = 48 * 60 * MINUTE_MS;
export const MAX_HOLD_HOPS = 100;

/** Fan-out: at most this many deliveries of one message (people x contacts + channels x addresses). */
export const MAX_DELIVERIES_PER_MESSAGE = 500;
/** Longest value of one template variable in code points. */
export const MAX_VALUE_LENGTH = 1_000;
/** Size limits of rendered texts (core renderTemplate `limit`): an email body in UTF-8 bytes. */
export const EMAIL_BODY_LIMIT = 100_000;

/**
 * INTERIM answer of the open question of T-392/T-416: a member who never chose the M5 Recovery switch hears of a recovery, as before
 * the switch existed. KEEP IN STEP with RECOVERY_WITHOUT_CHOICE_INTERIM of apps/api alerting/documents.ts (`true`), the value GET
 * /me/notification-rules answers such a member: the owner's answer changes both.
 */
export const RECOVERY_WITHOUT_CHOICE_INTERIM: RecoveryWithoutChoice = 'deliver';

/**
 * INTERIM answers of the open notifier questions Q-21 and Q-30 (and two readings of audience.ts), until the owner answers (DECISIONS,
 * T-221). The worker passes them to the notifier (worker.ts, `startWorker` takes `notifierPolicy` to override). Every choice leans
 * towards paging rather than staying silent:
 *  - Q-21 `union`: the routes matrix, the channels of the policy step and the personal rules all add channels (none can hide another);
 *  - Q-30: only_on_shift mutes neither critical alerts nor a person named directly by a step; a step in quiet hours is postponed to
 *    their end, not dropped; postponed steps keep their distances (`spread`), so they do not all arrive in the same minute;
 *  - a paged person without a personal rule for the severity gets every verified contact at once (`all_verified_contacts`);
 *  - a recovery also tells the people of the last step that was sent (`current_step`);
 *  - T-416: such a person who never chose the M5 Recovery switch hears of it (`deliver`, RECOVERY_WITHOUT_CHOICE_INTERIM).
 */
export const INTERIM_NOTIFIER_POLICY: NotifierPolicy = Object.freeze({
  routing: Object.freeze({ kind: 'union' }),
  shiftAndQuiet: Object.freeze({
    onlyOnShiftMutesCritical: false,
    onlyOnShiftMutesDirectlyNamed: false,
    quietHoursAction: 'postpone',
    postponedSteps: 'spread',
  }),
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
  recoveryWithoutChoice: RECOVERY_WITHOUT_CHOICE_INTERIM,
});
