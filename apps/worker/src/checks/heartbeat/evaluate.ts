// What one evaluation of a heartbeat check writes, from ONE snapshot of its log (sweep.ts reads every event field, sinceMs and the
// clock in a single statement). Pure; never throws: whatever goes wrong becomes a visible no_data result, never a silent outage.
//
// A result belongs to the fire it judges (round_at = the fire instant, the heartbeat round of core/incidents quorum.ts):
//   missed   fail  for the earliest fire nobody satisfied (its fire + grace has passed)
//   failed   fail  for that fire, or the last fire when it is satisfied (the job reported /fail)
//   ok       ok    for the last fire (it is satisfied: nothing is overdue)
//   late, running  nothing yet: the fire is still within its grace (or a run is open within its deadlines)
// The first decision of a fire is the one kept (the writer refuses a second result of the same round).
// Configuration errors and failures of the evaluation are no_data with their code, written on the evaluation grid (round_at = the
// start of the current period of `recheckMs`), so they show once per period.
import { HeartbeatConfig } from '@dozor/contracts/common';
import { evaluateHeartbeat, type HeartbeatEvaluation, type HeartbeatEvents, parseCron } from '@dozor/core/checks';
import type { RunResult } from '../../runner/runner.ts';
import { DST_POLICY, SETTLE_MS, STARTED_RUN } from './rules.ts';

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

export interface HeartbeatDecision {
  /** null: nothing to write now. */
  readonly write: { readonly roundAt: number; readonly result: RunResult } | null;
  /** When to evaluate again. */
  readonly nextAtMs: number;
  readonly evaluation: HeartbeatEvaluation | null;
}

const MIN_RECHECK_MS = 1_000;

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function noData(code: HeartbeatCode, nowMs: number, recheckMs: number): HeartbeatDecision {
  const period = Math.max(MIN_RECHECK_MS, recheckMs);
  return {
    write: {
      roundAt: Math.floor(nowMs / period) * period,
      result: { outcome: 'no_data', latencyMs: null, status: null, error: code, payload: { v: 1, kind: 'heartbeat', outcome: 'no_data', judges_target: false, subject: 'configuration', code } },
    },
    nextAtMs: nowMs + period,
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

/**
 * The decision of one evaluation. `recheckMs`: the longest pause between two evaluations (the check's interval), so a /fail or a
 * changed config is seen within it; an evaluation also comes right after the deadline of the due fire.
 */
export function decideHeartbeat(snapshot: HeartbeatSnapshot, recheckMs: number): HeartbeatDecision {
  const period = Math.max(MIN_RECHECK_MS, recheckMs);
  try {
    const parsed = HeartbeatConfig('req').safeParse(snapshot.config);
    if (!parsed.success) return noData('config_invalid', snapshot.nowMs, period);
    const cron = parseCron(parsed.data.cron);
    if (!cron.ok) return noData('config_invalid', snapshot.nowMs, period);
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
    // fault (a date that does not come again), shown as such.
    if (evaluation.dueFireMs === null && snapshot.events.firstStart === null) return noData('heartbeat_never_fires', snapshot.nowMs, period);
    const deadlineNext = evaluation.deadlineMs !== null && evaluation.deadlineMs >= nowMs ? evaluation.deadlineMs + 1 + SETTLE_MS : Number.POSITIVE_INFINITY;
    const nextAtMs = Math.max(snapshot.nowMs + MIN_RECHECK_MS, Math.min(snapshot.nowMs + period, deadlineNext));
    const write = writeOf(evaluation, nowMs);
    return { write, nextAtMs, evaluation };
  } catch {
    // evaluateHeartbeat refuses an inconsistent log or clock (HeartbeatInputError, RangeError): the check is not judged, visibly
    return noData('heartbeat_evaluation_failed', snapshot.nowMs, period);
  }
}

function writeOf(evaluation: HeartbeatEvaluation, nowMs: number): HeartbeatDecision['write'] {
  const { state, dueFireMs, lastFireMs, deadlineMs } = evaluation;
  switch (state) {
    case 'missed': {
      const roundAt = dueFireMs !== null && dueFireMs <= nowMs ? dueFireMs : lastFireMs;
      if (roundAt === null) return null;
      return { roundAt, result: judged('fail', state, `heartbeat missed: no signal by ${iso(deadlineMs) ?? 'its deadline'}`, evaluation) };
    }
    case 'failed': {
      const roundAt = dueFireMs !== null && dueFireMs <= nowMs ? dueFireMs : lastFireMs;
      if (roundAt === null) return null;
      return { roundAt, result: judged('fail', state, 'heartbeat failed: the job reported /fail', evaluation) };
    }
    case 'ok':
      return lastFireMs === null ? null : { roundAt: lastFireMs, result: judged('ok', state, null, evaluation) };
    case 'late':
    case 'running':
      return null;
  }
}
