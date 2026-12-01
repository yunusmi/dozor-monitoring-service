import type { CronSchedule, DstPolicy } from './cron.ts';
import { nextFire, previousFire } from './cron.ts';

// ok: nothing is overdue; late: a fire time has passed and the grace is still running;
// missed: no signal until fire + grace (or a run longer than maxRunMs); failed: the job reported /fail;
// running: /start without /finish.
export type HeartbeatState = 'ok' | 'late' | 'missed' | 'failed' | 'running';

// Latest event times (epoch ms) per kind: `ping` is the plain /hb/{token}, `start` /start, `finish` /finish, `fail` /fail.
export interface HeartbeatEvents {
  readonly ping: number | null;
  readonly start: number | null;
  readonly finish: number | null;
  readonly fail: number | null;
}

export interface HeartbeatInput {
  readonly schedule: CronSchedule;
  readonly timeZone: string;
  readonly graceMin: number;
  readonly nowMs: number;
  readonly events: HeartbeatEvents;
  // Creation or resume time: fires at or before it are not expected, events before it are ignored.
  readonly sinceMs: number;
  // The rules below are open product questions (Q-35); none of them has a default.
  // How long a started job may run without /finish; null: unlimited. Holds across fires.
  readonly maxRunMs: number | null;
  // Does /start alone satisfy the "signal by fire + grace" deadline?
  readonly startSatisfiesDeadline: boolean;
  // Does a /start after a /fail end the failed state (a retry is running)?
  readonly startClearsFail: boolean;
  readonly dst: DstPolicy;
}

export interface HeartbeatEvaluation {
  readonly state: HeartbeatState;
  // The deadline (fire + grace) of the earliest fire without a signal: overdue for late/missed, upcoming otherwise.
  // For a run that exceeded maxRunMs: start + maxRunMs.
  readonly deadlineMs: number | null;
  // The earliest fire without a signal after the last success (may be in the future).
  readonly dueFireMs: number | null;
  readonly lastFireMs: number | null;
  readonly nextFireMs: number | null;
}

function seen(t: number | null, sinceMs: number): number | null {
  return t !== null && t >= sinceMs ? t : null;
}

const later = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b));

export function evaluateHeartbeat(input: HeartbeatInput): HeartbeatEvaluation {
  const { schedule, timeZone, nowMs, sinceMs, dst } = input;
  const graceMs = input.graceMin * 60_000;
  const ping = seen(input.events.ping, sinceMs);
  const finish = seen(input.events.finish, sinceMs);
  const start = seen(input.events.start, sinceMs);
  const fail = seen(input.events.fail, sinceMs);

  const success = later(ping, finish);
  // The reference of "no signal": every fire up to it is satisfied, the next one is the earliest that is not.
  const signal = input.startSatisfiesDeadline ? later(success, start) : success;
  const reference = Math.max(signal ?? sinceMs, sinceMs);
  const dueFireMs = nextFire(schedule, timeZone, reference, dst);
  const deadlineMs = dueFireMs === null ? null : dueFireMs + graceMs;

  let lastFireMs = previousFire(schedule, timeZone, nowMs, dst);
  if (lastFireMs !== null && lastFireMs <= sinceMs) lastFireMs = null;
  const nextFireMs = nextFire(schedule, timeZone, nowMs, dst);
  const result = (state: HeartbeatState, deadline = deadlineMs): HeartbeatEvaluation => ({
    state,
    deadlineMs: deadline,
    dueFireMs,
    lastFireMs,
    nextFireMs,
  });

  // An equal timestamp is a failure: /fail wins over a success or a start of the same millisecond.
  if (fail !== null && (success === null || fail >= success) && !(input.startClearsFail && start !== null && start > fail)) {
    return result('failed');
  }

  const overdue = dueFireMs !== null && dueFireMs <= nowMs;
  const pastDeadline = overdue && deadlineMs !== null && nowMs > deadlineMs;

  if (start !== null && (success === null || start > success) && (fail === null || start > fail || !input.startClearsFail)) {
    if (input.maxRunMs !== null && nowMs - start > input.maxRunMs) return result('missed', start + input.maxRunMs);
    return result(pastDeadline ? 'missed' : 'running');
  }

  if (!overdue) return result('ok');
  return result(pastDeadline ? 'missed' : 'late');
}
