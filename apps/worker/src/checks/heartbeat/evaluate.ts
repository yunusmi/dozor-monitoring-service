// What one evaluation of a heartbeat check writes, from ONE snapshot of its log (sweep.ts reads every event field, sinceMs and the
// clock in a single statement). Pure; never throws: whatever goes wrong becomes a visible no_data result, never a silent outage.
//
// A result belongs to the fire it judges (round_at = the fire instant, the heartbeat round of core/incidents quorum.ts). Every fire
// gets its own round, so a job that stays dead keeps failing round after round (flapping n of m, and reopening after a manual
// resolve, need that):
//   missed   fail  for every fire after the last success whose fire + grace has passed
//   failed   fail  for every fire after the last success up to the fire the /fail belongs to, and for later fires once their
//                  fire + grace has passed without a success
//   ok       ok    for the last fire (it is satisfied: nothing is overdue)
//   late, running  nothing yet: the fire is still within its grace (or a run is open within its deadlines)
// At most MAX_ROUNDS_PER_EVALUATION rounds per evaluation, the newest: after a long outage the older fires get no result (their
// rounds, if any, are blind). The first decision of a round is the one kept (the writer refuses a second result of the same round).
//
// WHEN: a fire F is judged at the latest by the first evaluation after F + grace + SETTLE_MS (the sweep schedules one at that moment,
// plus the latency of its tick, see README.md). Configuration errors and failures of the evaluation are no_data with their code,
// written on the evaluation grid (round_at = the start of the current period of `recheckMs`), once per period.
import { HeartbeatConfig } from '@dozor/contracts/common';
import {
  type CronSchedule,
  evaluateHeartbeat,
  type HeartbeatEvaluation,
  type HeartbeatEvents,
  parseCron,
  previousFire,
} from '@dozor/core/checks';
import type { RunResult } from '../../runner/runner.ts';
import { DST_POLICY, MAX_ROUNDS_PER_EVALUATION, SETTLE_MS, STARTED_RUN } from './rules.ts';

export interface HeartbeatSnapshot {
  /** checks.config as stored. */
  readonly config: unknown;
  /** Creation of the check: fires at or before it are not expected, events before it are ignored. */
  readonly sinceMs: number;
  /** The database clock of the snapshot. */
  readonly nowMs: number;
  readonly events: HeartbeatEvents;
}

export type HeartbeatCode = 'config_invalid' | 'heartbeat_never_fires' | 'heartbeat_evaluation_failed';

export interface HeartbeatWrite {
  readonly roundAt: number;
  readonly result: RunResult;
}

export interface HeartbeatDecision {
  /** Oldest first; empty: nothing to write now. */
  readonly writes: readonly HeartbeatWrite[];
  /** When to evaluate again. */
  readonly nextAtMs: number;
  readonly evaluation: HeartbeatEvaluation | null;
}

const MIN_RECHECK_MS = 1_000;

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

const period = (recheckMs: number): number => Math.max(MIN_RECHECK_MS, recheckMs);
const gridOf = (ms: number, recheckMs: number): number => Math.floor(ms / period(recheckMs)) * period(recheckMs);

function noData(code: HeartbeatCode, nowMs: number, recheckMs: number): HeartbeatDecision {
  return {
    writes: [
      {
        roundAt: gridOf(nowMs, recheckMs),
        result: { outcome: 'no_data', latencyMs: null, status: null, error: code, payload: { v: 1, kind: 'heartbeat', outcome: 'no_data', judges_target: false, subject: 'configuration', code } },
      },
    ],
    nextAtMs: nowMs + period(recheckMs),
    evaluation: null,
  };
}

function judged(outcome: 'ok' | 'fail', state: string, error: string | null, evaluation: HeartbeatEvaluation): RunResult {
  return {
    outcome,
    latencyMs: null,
    status: null,
    error,
    payload: {
      v: 1,
      kind: 'heartbeat',
      outcome,
      judges_target: true,
      subject: outcome === 'ok' ? null : 'target',
      code: outcome === 'ok' ? null : `heartbeat_${state}`,
      state,
      due_fire: iso(evaluation.dueFireMs),
      deadline: iso(evaluation.deadlineMs),
      last_fire: iso(evaluation.lastFireMs),
      next_fire: iso(evaluation.nextFireMs),
    },
  };
}

interface Judging {
  readonly schedule: CronSchedule;
  readonly timeZone: string;
  readonly graceMs: number;
  /** The clock of the judgement (the snapshot's, SETTLE_MS back). */
  readonly nowMs: number;
  readonly sinceMs: number;
}

/** Fires in [from, upTo], newest first, at most MAX_ROUNDS_PER_EVALUATION, never at or before sinceMs. Walks backwards: bounded. */
function firesBetween(j: Judging, from: number, upTo: number): number[] {
  const fires: number[] = [];
  let fire = previousFire(j.schedule, j.timeZone, upTo, DST_POLICY);
  while (fire !== null && fire >= from && fire > j.sinceMs && fires.length < MAX_ROUNDS_PER_EVALUATION) {
    fires.push(fire);
    fire = previousFire(j.schedule, j.timeZone, fire - 1, DST_POLICY);
  }
  return fires;
}

/**
 * The decision of one evaluation. `recheckMs`: the longest pause between two evaluations (the check's interval), so a /fail or a
 * changed config is seen within it; an evaluation also comes right after the deadline of the due fire.
 */
export function decideHeartbeat(snapshot: HeartbeatSnapshot, recheckMs: number): HeartbeatDecision {
  try {
    const parsed = HeartbeatConfig('req').safeParse(snapshot.config);
    if (!parsed.success) return noData('config_invalid', snapshot.nowMs, recheckMs);
    const cron = parseCron(parsed.data.cron);
    if (!cron.ok) return noData('config_invalid', snapshot.nowMs, recheckMs);
    // judged a moment late: a signal stamped before the deadline may commit just after it
    const nowMs = snapshot.nowMs - SETTLE_MS;
    const evaluation = evaluateHeartbeat({
      schedule: cron.schedule,
      timeZone: parsed.data.tz,
      graceMin: parsed.data.grace_min,
      nowMs,
      events: snapshot.events,
      sinceMs: snapshot.sinceMs,
      startedRun: STARTED_RUN,
      dst: DST_POLICY,
    });
    // No fire is due ever again and no run is open: the job is never expected, so it could never alert. That is the schedule's
    // fault (a date that does not come again), shown as such. A /fail is still a failure: the job said so.
    if (evaluation.dueFireMs === null && snapshot.events.firstStart === null && evaluation.state !== 'failed') {
      return noData('heartbeat_never_fires', snapshot.nowMs, recheckMs);
    }
    const judging: Judging = { schedule: cron.schedule, timeZone: parsed.data.tz, graceMs: parsed.data.grace_min * 60_000, nowMs, sinceMs: snapshot.sinceMs };
    const deadlineNext = evaluation.deadlineMs !== null && evaluation.deadlineMs >= nowMs ? evaluation.deadlineMs + 1 + SETTLE_MS : Number.POSITIVE_INFINITY;
    const nextAtMs = Math.max(snapshot.nowMs + MIN_RECHECK_MS, Math.min(snapshot.nowMs + period(recheckMs), deadlineNext));
    return { writes: writesOf(evaluation, judging, snapshot.events, recheckMs), nextAtMs, evaluation };
  } catch {
    // evaluateHeartbeat refuses an inconsistent log or clock (HeartbeatInputError, RangeError): the check is not judged, visibly
    return noData('heartbeat_evaluation_failed', snapshot.nowMs, recheckMs);
  }
}

function writesOf(evaluation: HeartbeatEvaluation, j: Judging, events: HeartbeatEvents, recheckMs: number): HeartbeatWrite[] {
  const { state, dueFireMs, lastFireMs, deadlineMs } = evaluation;
  // the newest fire whose fire + grace has passed
  const pastDeadline = j.nowMs - j.graceMs - 1;
  const fails = (upTo: number, error: string): HeartbeatWrite[] =>
    dueFireMs === null ? [] : firesBetween(j, dueFireMs, upTo).reverse().map((roundAt) => ({ roundAt, result: judged('fail', state, error, evaluation) }));
  switch (state) {
    case 'missed': {
      const writes = fails(pastDeadline, `heartbeat missed: no signal by fire + ${j.graceMs / 60_000} min`);
      // a deadline of an open run (maxRunMs) rather than of a fire: the fire it belongs to
      if (writes.length > 0) return writes;
      const roundAt = dueFireMs !== null && dueFireMs <= j.nowMs ? dueFireMs : lastFireMs;
      return roundAt === null ? [] : [{ roundAt, result: judged('fail', state, `heartbeat missed: no signal by ${iso(deadlineMs) ?? 'its deadline'}`, evaluation) }];
    }
    case 'failed': {
      const error = 'heartbeat failed: the job reported /fail';
      const failAt = events.fail ?? j.nowMs;
      const writes = fails(Math.max(Math.min(failAt, j.nowMs), pastDeadline), error);
      if (writes.length > 0) return writes;
      // No fire to blame (none since the creation, or the schedule never fires again, or a ping landed just after the last fire L
      // and an ok round already sits at L): the period of the /fail, but strictly after the last judged round L. At L the ok row
      // would refuse the fail (same round) and the engine makes no round that is not after its cursor, so the failure would wait
      // for the next fire plus grace. L + 1 ms (not failAt itself) keeps repeated /fail calls within one period on ONE round,
      // which the writer de-duplicates (EXISTING_SQL); once the grid period of the /fail is past L, the grid is used as before.
      // Only for a /fail at or after L: a stale /fail from before L (the failed state lasts until a ping) must not make a failure
      // round at the later fire, so it keeps its own grid round. Known and accepted: a /fail, a ping and another /fail within one
      // period share the round L + 1, so the second fail is refused by EXISTING_SQL (the same as with grid rounds before).
      const roundAt = lastFireMs === null || failAt < lastFireMs ? gridOf(failAt, recheckMs) : Math.max(gridOf(failAt, recheckMs), lastFireMs + 1);
      return [{ roundAt, result: judged('fail', state, error, evaluation) }];
    }
    case 'ok':
      return lastFireMs === null ? [] : [{ roundAt: lastFireMs, result: judged('ok', state, null, evaluation) }];
    case 'late':
    case 'running':
      return [];
  }
}
