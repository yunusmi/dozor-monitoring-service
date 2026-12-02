// Rules that follow from the check itself, not from an owner decision.
//
// maxStateGapMs (RabbitMQ) and maxSampleAgeMs (node CPU): how old the state of the previous run may be and still count. A run
// starts at most one interval after the one before, plus the time the one before took (at most its timeout); a slot can be
// skipped while a run is still at work. With a fixed number the state would expire between every two runs of a check with a
// longer interval, and no_consumers would never fire (T-072 N2). Three intervals plus the timeout keep it through two skipped
// slots; a longer pause than that was not observed and does not count.
//
// The checkers accept at most a day. For an interval above 8 hours (3 intervals > 24 h) the cap wins: with one skipped slot,
// or already with a normal gap above 24 h (interval_s above 86,400), the state is older than the cap and expires, so the
// RabbitMQ timers start again (no_consumers cannot fire) and the CPU of a node is judged without the previous sample.

export const STATE_GAP_INTERVALS = 3;
/** The checkers accept at most a day. */
export const MAX_STATE_GAP_MS = 24 * 60 * 60_000;

export function maxStateGapMs(intervalS: number, timeoutMs: number): number {
  const derived = STATE_GAP_INTERVALS * intervalS * 1000 + timeoutMs;
  return Math.max(1, Math.min(MAX_STATE_GAP_MS, Math.round(derived)));
}

/** The same window for the CPU sample of a node. */
export const maxSampleAgeMs = maxStateGapMs;
