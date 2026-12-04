// PROVISIONAL rules of heartbeat evaluation. Q-35 is open (what /start covers, whether it clears a /fail, how long a run may last, the
// DST policy of a schedule); core/checks has no defaults on purpose. The choice here is the one without a blind spot: a /start
// satisfies nothing (only a ping or /finish does), so every fire needs its own signal by fire + grace, and no combination of signals
// can keep a hung job green (the NEVER rows of the table in core/checks/heartbeat.ts are unreachable). When the owner answers, this
// file changes, nothing else.
import type { DstPolicy, StartedRunRules } from '@dozor/core/checks';

export const HEARTBEAT_RULES_STATUS = 'provisional: Q-35 is open' as const;

export const STARTED_RUN: StartedRunRules = Object.freeze({ startCovers: 'nothing', maxRunMs: null, startClearsFail: false });

/** A local time that repeats fires once (the first pass), one that is skipped fires an hour later. */
export const DST_POLICY: DstPolicy = Object.freeze({ overlap: 'first', gap: 'shift' });

/**
 * Signals are stamped by the database when their transaction starts and may commit a moment later; a deadline is judged this long
 * after it passed, so a ping in flight at the deadline still counts.
 */
export const SETTLE_MS = 5_000;

/** Rounds one evaluation writes at most (the newest): after a long outage the older fires stay without a result. */
export const MAX_ROUNDS_PER_EVALUATION = 10;

/** The location of heartbeat results (they come from no probe location). */
export const HEARTBEAT_LOCATION = 'heartbeat';
