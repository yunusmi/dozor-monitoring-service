import type { CronSchedule } from './cron.ts';
import { nextFire, previousFire } from './cron.ts';

// ok: the latest cycle is complete (or nothing is due yet); late: a fire time has passed, still inside the grace;
// missed: no signal until cron + grace; failed: the job reported /fail; running: /start without /finish.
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
  // Fires at or before this instant (check creation or resume) are not expected; null: no limit.
  readonly sinceMs: number | null;
  // How long a started job may run without /finish; null: unlimited. Not specified yet, so no default.
  readonly maxRunMs: number | null;
}

export interface HeartbeatEvaluation {
  readonly state: HeartbeatState;
  // The deadline (fire + grace) the state is about: the overdue one for late/missed, the next one otherwise.
  readonly deadlineMs: number | null;
  readonly lastFireMs: number | null;
  readonly nextFireMs: number | null;
}

function latest(...values: readonly (number | null)[]): number {
  let best = -Infinity;
  for (const v of values) if (v !== null && v > best) best = v;
  return best;
}

export function evaluateHeartbeat(input: HeartbeatInput): HeartbeatEvaluation {
  const { schedule, timeZone, nowMs, events } = input;
  const graceMs = input.graceMin * 60_000;
  const nextFireMs = nextFire(schedule, timeZone, nowMs);
  const nextDeadline = nextFireMs === null ? null : nextFireMs + graceMs;

  let lastFireMs = previousFire(schedule, timeZone, nowMs);
  if (lastFireMs !== null && input.sinceMs !== null && lastFireMs <= input.sinceMs) lastFireMs = null;

  const success = latest(events.ping, events.finish);
  const fail = latest(events.fail);
  const start = latest(events.start);
  const cycleStart = lastFireMs ?? -Infinity;

  const done = (state: HeartbeatState): HeartbeatEvaluation => ({ state, deadlineMs: nextDeadline, lastFireMs, nextFireMs });

  if (fail >= cycleStart && fail > success && fail > start) return done('failed');
  if (start >= cycleStart && start > success && start > fail) {
    if (input.maxRunMs !== null && nowMs - start > input.maxRunMs) {
      return { state: 'missed', deadlineMs: start + input.maxRunMs, lastFireMs, nextFireMs };
    }
    return done('running');
  }
  if (lastFireMs === null || success >= lastFireMs) return done('ok');

  const deadlineMs = lastFireMs + graceMs;
  return { state: nowMs <= deadlineMs ? 'late' : 'missed', deadlineMs, lastFireMs, nextFireMs };
}
