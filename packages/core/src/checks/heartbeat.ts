import type { CronSchedule, DstPolicy } from './cron.ts';
import { nextFire, previousFire } from './cron.ts';

// ok: nothing is overdue; late: a fire time has passed and the grace is still running;
// missed: no signal until fire + grace (or a run longer than maxRunMs); failed: the job reported /fail;
// running: /start without /finish, inside its deadlines. `running` is not a recovery: only `ok` is.
export type HeartbeatState = 'ok' | 'late' | 'missed' | 'failed' | 'running';

// Event times (epoch ms, received by Dozor, not sent by the job), null: there was none. `ping` is the plain /hb/{token},
// `start` /start, `finish` /finish, `fail` /fail; each is the latest of its kind.
export interface HeartbeatEvents {
  readonly ping: number | null;
  readonly start: number | null;
  readonly finish: number | null;
  readonly fail: number | null;
  // The beginning of the open run: the EARLIEST /start that is not before `sinceMs` and is later than the last ping,
  // finish and fail; null: there is none. The latest /start alone would restart the clock of maxRunMs with every /start.
  // Take it from the event log by time, not from the order of arrival: an inconsistent value throws.
  readonly firstStart: number | null;
}

// What a started run (/start without a later ping, /finish or /fail) covers. Open product question Q-35: the three
// parameters are stated by the caller, none has a default.
//
// The rule: a run begins at its first /start. The fires it covers need no other signal while it is open; the first fire
// it does not cover is due as usual, until fire + grace. Whatever it covers, a run may stay open for maxRunMs after its
// FIRST /start: a later /start without a /finish does not restart that clock. The earlier of the two deadlines counts.
// F(t) is the first fire after t, `first` and `last` the first and the last /start of the run, `ok` the last ping or
// /finish (or sinceMs). The job is missed one millisecond after the time in the table:
//
//   startCovers   maxRunMs   one /start, no /finish            a /start in every cycle, no /finish
//   nothing       null       F(ok) + grace                     F(ok) + grace
//   nothing       M          min(F(ok) + grace, first + M)     min(F(ok) + grace, first + M)
//   own_fires     null       F(last) + grace                   NEVER
//   own_fires     M          min(F(last) + grace, first + M)   first + M
//   whole_run     null       NEVER                             NEVER
//   whole_run     M          first + M                         first + M
//
// Consequences: with `own_fires` a run that is longer than period + grace is missed although maxRunMs allows it, unless
// the job sends /start in every cycle; `whole_run` is the one that holds across fires. The rows with NEVER are a blind
// spot that the caller asks for with maxRunMs = null.
// startClearsFail changes only what happens after a /fail: false - the state stays `failed` until a ping or /finish;
// true - a /start later than the /fail opens a new run and the row applies from that /start (a ping, a /finish or a
// /fail ends the run, so it also restarts the clock of maxRunMs).
export interface StartedRunRules {
  // nothing: /start does not satisfy a deadline ("startSatisfiesDeadline: false"), only a ping or /finish does;
  // own_fires: every /start satisfies the fires up to it, the next fire needs a signal of its own;
  // whole_run: also every fire after it, as long as the run is open and within maxRunMs
  readonly startCovers: 'nothing' | 'own_fires' | 'whole_run';
  // How long a run may stay open; null: unlimited
  readonly maxRunMs: number | null;
  // Does a /start after a /fail end the failed state (a retry is running)?
  // With true a job that fails and is retried alternates failed -> running -> failed. `running` after `failed` must not
  // close an incident or count as a recovery; whether the repeated failures alert again is for the flapping guard.
  readonly startClearsFail: boolean;
}

export interface HeartbeatInput {
  readonly schedule: CronSchedule;
  readonly timeZone: string;
  readonly graceMin: number;
  readonly nowMs: number;
  readonly events: HeartbeatEvents;
  // Creation or resume time: fires at or before it are not expected, events before it are ignored.
  readonly sinceMs: number;
  readonly startedRun: StartedRunRules;
  // Chosen per schedule, see DstPolicy.
  readonly dst: DstPolicy;
}

export interface HeartbeatEvaluation {
  readonly state: HeartbeatState;
  // The state is `missed` after this moment unless a signal arrives (in `missed`: since this moment); null: never.
  // The earlier of dueFire + grace and, when a run is open, first /start + maxRunMs. Informative in `failed`.
  readonly deadlineMs: number | null;
  // The earliest fire that is neither satisfied by a signal nor covered by the open run (may be in the future).
  readonly dueFireMs: number | null;
  readonly lastFireMs: number | null;
  readonly nextFireMs: number | null;
}

// Far enough for a schedule and near enough for Intl (the search for a fire looks 41 years ahead).
export const MAX_TIME_MS = Date.UTC(9000, 0, 1);

/** A heartbeat input that is not a valid integer-millisecond time (or maxRunMs); `field` names it. */
export class HeartbeatInputError extends RangeError {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = 'HeartbeatInputError';
    this.field = field;
  }
}

// NaN and undefined compare as false and would read as "nothing is overdue"; a fraction would only fail later, in cron.
export function assertTime(name: string, t: number): void {
  if (typeof t !== 'number' || !Number.isInteger(t)) throw new HeartbeatInputError(name, `${name} must be an integer number of milliseconds`);
  if (!(t >= 0 && t <= MAX_TIME_MS)) throw new HeartbeatInputError(name, `${name} is not a time`);
}

function assertInput(input: HeartbeatInput): void {
  const { events, startedRun } = input;
  assertTime('nowMs', input.nowMs);
  assertTime('sinceMs', input.sinceMs);
  for (const kind of ['ping', 'start', 'finish', 'fail', 'firstStart'] as const) {
    const t = events[kind];
    if (t !== null) assertTime(`events.${kind}`, t);
  }
  if (!(input.graceMin >= 0 && Number.isFinite(input.graceMin))) throw new RangeError('graceMin must not be negative');
  if (startedRun.maxRunMs !== null && !(Number.isInteger(startedRun.maxRunMs) && startedRun.maxRunMs > 0 && startedRun.maxRunMs <= MAX_TIME_MS)) {
    throw new HeartbeatInputError('startedRun.maxRunMs', 'maxRunMs must be a positive integer number of milliseconds (at most MAX_TIME_MS) or null');
  }
  if (typeof startedRun.startClearsFail !== 'boolean') throw new RangeError('startClearsFail must be a boolean');
}

function seen(t: number | null, sinceMs: number): number | null {
  return t !== null && t >= sinceMs ? t : null;
}

const later = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b));

interface Run {
  readonly first: number;
  readonly last: number;
}

// A /start of the same millisecond as a ping, /finish or /fail does not open a run.
function openRun(events: HeartbeatEvents, sinceMs: number, lastEnd: number | null): Run | null {
  const last = seen(events.start, sinceMs);
  if (last === null || (lastEnd !== null && last <= lastEnd)) return null;
  const first = events.firstStart;
  if (first === null || first < sinceMs || (lastEnd !== null && first <= lastEnd) || first > last) {
    throw new RangeError('events.firstStart is not the first /start of the open run');
  }
  return { first, last };
}

// Fires up to this moment need no (other) signal.
function coveredUntil(run: Run | null, lastOk: number, rules: StartedRunRules): number {
  switch (rules.startCovers) {
    case 'nothing':
      return lastOk;
    case 'own_fires':
      return run === null ? lastOk : run.last;
    case 'whole_run':
      return run === null ? lastOk : run.first + (rules.maxRunMs ?? Infinity);
    default:
      throw new RangeError('unknown startCovers');
  }
}

export function evaluateHeartbeat(input: HeartbeatInput): HeartbeatEvaluation {
  assertInput(input);
  const { schedule, timeZone, nowMs, sinceMs, dst, events, startedRun } = input;
  const success = later(seen(events.ping, sinceMs), seen(events.finish, sinceMs));
  const fail = seen(events.fail, sinceMs);
  const started = openRun(events, sinceMs, later(success, fail));

  // An equal timestamp is a failure: /fail wins over a success or a start of the same millisecond.
  const failed = fail !== null && (success === null || fail >= success) && !(startedRun.startClearsFail && started !== null);
  const run = failed ? null : started;

  const covered = coveredUntil(run, success ?? sinceMs, startedRun);
  const dueFireMs = covered <= MAX_TIME_MS ? nextFire(schedule, timeZone, covered, dst) : null;
  const fireDeadline = dueFireMs === null ? Infinity : dueFireMs + input.graceMin * 60_000;
  const runDeadline = run === null ? Infinity : run.first + (startedRun.maxRunMs ?? Infinity);
  const deadline = Math.min(fireDeadline, runDeadline);

  let lastFireMs = previousFire(schedule, timeZone, nowMs, dst);
  if (lastFireMs !== null && lastFireMs <= sinceMs) lastFireMs = null;

  let state: HeartbeatState;
  if (failed) state = 'failed';
  else if (nowMs > deadline) state = 'missed';
  else if (run !== null) state = 'running';
  else state = dueFireMs !== null && dueFireMs <= nowMs ? 'late' : 'ok';

  return {
    state,
    deadlineMs: Number.isFinite(deadline) ? deadline : null,
    dueFireMs,
    lastFireMs,
    nextFireMs: nextFire(schedule, timeZone, nowMs, dst),
  };
}
