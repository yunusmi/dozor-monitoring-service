// A network probe outside the transaction of its request (T-202). A handler that must reach the network (the DNS or file look-up of
// a domain, a test run of a check) returns `detached({...})` instead of an answer, and the pipeline runs the request in three steps:
//   1. the transaction of the request as usual: authorisation, the stamp of the attempt, the audit entry; last in it a slot of the
//      caps of the probe is taken (a refusal is 429 and rolls all of it back), then COMMIT. Nothing has reached the network yet.
//   2. the probe, with no transaction and no pooled connection held, under the time-out and the caps of its kind (ProbeSlots);
//   3. a second short transaction of the same company (`settle.kind: 'transaction'`), or none (`'none'`, nothing to write): the
//      module writes the outcome only where its compare-and-set on the stamp of step 1 still finds the same row, then answers.
// A probe that throws fails the request after step 1 committed: the audit entry of the attempt stays, no outcome is written.
// A slow target therefore holds a slot of its kind, never a connection or a row lock: the pool stays free for every other company.
import type { TenantScope } from '@dozor/database/client';
import type { AuditRecorder } from './audit.ts';
import { CommitCallbacks } from './context.ts';
import { ApiError, FoundationError } from './errors.ts';
import type { ApiModels } from './tokens.ts';

/** How many probes of one kind may run at once, and how long one may run (step 2). */
export interface ProbeCaps {
  /** The kind: slots are counted per name (`checks.test`, `domains.verify`). */
  readonly name: string;
  /** Probes of this kind at once in this process. */
  readonly perProcess: number;
  /** Probes of this kind of one company at once in this process: one company cannot take every slot of the process. */
  readonly perCompany: number;
  /** Probes of this kind of one caller (person, token, ...) at once in this process. */
  readonly perCaller: number;
  /** The whole probe in milliseconds; then it is aborted and settles as `timed_out`. */
  readonly timeoutMs: number;
}

/** What step 2 gave: the value of the probe, or nothing in time. */
export type ProbeEnd<P> = { readonly kind: 'done'; readonly value: P } | { readonly kind: 'timed_out' };

/** Step 3 in a transaction: a new short transaction of the company of the request, and an audit recorder in it. */
export interface SettleStep {
  readonly tenant: TenantScope<ApiModels>;
  readonly audit: AuditRecorder;
  /** The time step 3 runs (the request time of step 1 is `ctx.now`, kept by the handler for its stamp). */
  readonly now: Date;
  /**
   * Like `ctx.afterCommit` of step 1 (T-309): runs `callback` once after the COMMIT of this step-3 transaction, never after its
   * rollback (a throw of the settle, a failed contract or key check); a callback registered inside a `tenant.savepoint(...)` that
   * rolled back is dropped. Only for effects outside the database (a cache drop). A throw or a rejected promise is logged and
   * changes nothing of the answer; a promise is not awaited.
   */
  afterCommit(callback: () => void | Promise<void>): void;
}

/**
 * Step 3 in a transaction with its own `afterCommit` callbacks: `transact` opens the transaction, registers callbacks on `commits`
 * and resolves only after its COMMIT; then the callbacks run in order, each failure to `onError`. When `transact` throws (a rollback)
 * none of them runs.
 */
export async function settleCommitted<T>(transact: (commits: CommitCallbacks) => Promise<T>, onError: (error: unknown) => void): Promise<T> {
  const commits = new CommitCallbacks();
  let value: T;
  try {
    value = await transact(commits);
  } catch (error) {
    commits.discard();
    throw error;
  }
  commits.committed(onError);
  return value;
}

export interface DetachedSpec<P> {
  readonly caps: ProbeCaps;
  /**
   * Step 2: no transaction, no connection. It must end within its own time-out (shorter than `caps.timeoutMs`) and must stop when
   * `signal` aborts: a probe that ignores both is abandoned after `abandonMs` and keeps running without a slot.
   */
  readonly probe: (signal: AbortSignal) => Promise<P>;
  /** Step 3: returns the answer of the request (checked against the contract like any other). */
  readonly settle:
    | { readonly kind: 'transaction'; readonly run: (end: ProbeEnd<P>, step: SettleStep) => Promise<unknown> }
    | { readonly kind: 'none'; readonly run: (end: ProbeEnd<P>) => unknown };
}

/** Step 3 of one request, bound to what step 2 gave. `step` is null exactly for `settle.kind: 'none'`. */
export type Finish = (step: SettleStep | null) => Promise<unknown>;

const MAX_TIMEOUT_MS = 60_000;

function validCaps(caps: ProbeCaps): void {
  if (typeof caps.name !== 'string' || caps.name.length === 0 || caps.name.length > 64) throw new FoundationError('probe caps need a name');
  for (const key of ['perProcess', 'perCompany', 'perCaller'] as const) {
    if (!Number.isSafeInteger(caps[key]) || caps[key] < 1) throw new FoundationError(`probe caps: ${key} must be a positive integer`);
  }
  if (!Number.isSafeInteger(caps.timeoutMs) || caps.timeoutMs < 1 || caps.timeoutMs > MAX_TIMEOUT_MS) {
    throw new FoundationError(`probe caps: timeoutMs must be an integer between 1 and ${String(MAX_TIMEOUT_MS)}`);
  }
}

/** The answer of a handler whose probe runs outside the transaction of its request (see the top of this file). */
export class Detached {
  readonly caps: ProbeCaps;
  readonly settleIn: 'transaction' | 'none';
  /** Runs the probe (step 2) and gives step 3 bound to its value. For the pipeline. */
  readonly probeThen: (signal: AbortSignal) => Promise<Finish>;
  /** Step 3 bound to `timed_out`. For the pipeline. */
  readonly timedOut: Finish;

  private constructor(caps: ProbeCaps, settleIn: 'transaction' | 'none', probeThen: (signal: AbortSignal) => Promise<Finish>, timedOut: Finish) {
    this.caps = Object.freeze({ ...caps });
    this.settleIn = settleIn;
    this.probeThen = probeThen;
    this.timedOut = timedOut;
  }

  static of<P>(spec: DetachedSpec<P>): Detached {
    validCaps(spec.caps);
    const { settle } = spec;
    const finishWith =
      (end: ProbeEnd<P>): Finish =>
      async (step) => {
        if (settle.kind === 'none') {
          if (step !== null) throw new FoundationError('a probe settled without a transaction got one');
          return settle.run(end);
        }
        if (step === null) throw new FoundationError('a probe settled in a transaction got none');
        return settle.run(end, step);
      };
    return new Detached(spec.caps, settle.kind, async (signal) => finishWith({ kind: 'done', value: await spec.probe(signal) }), finishWith({ kind: 'timed_out' }));
  }
}

/** What a handler returns to run its probe outside the transaction of the request. */
export function detached<P>(spec: DetachedSpec<P>): Detached {
  return Detached.of(spec);
}

/** A taken slot. `release` frees it once; a second call does nothing. */
export interface Lease {
  release(): void;
}

interface KindState {
  running: number;
  readonly byCompany: Map<string, number>;
  readonly byCaller: Map<string, number>;
}

const busy = (caps: ProbeCaps, message: string): ApiError =>
  new ApiError('rate_limited', message, { headers: { 'retry-after': String(Math.max(1, Math.ceil(caps.timeoutMs / 1000))) } });

function decrement(map: Map<string, number>, key: string): void {
  const left = (map.get(key) ?? 1) - 1;
  if (left <= 0) map.delete(key);
  else map.set(key, left);
}

/**
 * The slots of the probes of this process, per kind. A refusal is 429 rate_limited with Retry-After at once, never a queue: a
 * waiting request would hold the transaction of its step 1 (a connection) meanwhile.
 */
export class ProbeSlots {
  readonly #kinds = new Map<string, KindState>();

  /** Probes of this kind running now (for tests and metrics). */
  running(name: string): number {
    return this.#kinds.get(name)?.running ?? 0;
  }

  /**
   * Refuses (429) exactly when `acquire` would now, without taking a slot: a handler asks it before work that is not undone by a
   * rollback (an in-memory cooldown). The slot itself is taken at the end of step 1; another request may take it in between.
   */
  check(caps: ProbeCaps, orgId: string, caller: string): void {
    this.#free(caps, orgId, caller);
  }

  #free(caps: ProbeCaps, orgId: string, caller: string): KindState {
    validCaps(caps);
    if (orgId.length === 0 || caller.length === 0) throw new FoundationError('a probe slot needs a company and a caller');
    const state = this.#kinds.get(caps.name) ?? { running: 0, byCompany: new Map<string, number>(), byCaller: new Map<string, number>() };
    if ((state.byCaller.get(caller) ?? 0) >= caps.perCaller) throw busy(caps, 'a network check of yours is running, try again when it ends');
    if (state.running >= caps.perProcess) throw busy(caps, 'too many network checks are running, try again later');
    if ((state.byCompany.get(orgId) ?? 0) >= caps.perCompany) throw busy(caps, 'a network check of the company is running, try again in a moment');
    return state;
  }

  acquire(caps: ProbeCaps, orgId: string, caller: string): Lease {
    const state = this.#free(caps, orgId, caller);
    this.#kinds.set(caps.name, state);
    const mine = state.byCaller.get(caller) ?? 0;
    const company = state.byCompany.get(orgId) ?? 0;
    state.running += 1;
    state.byCompany.set(orgId, company + 1);
    state.byCaller.set(caller, mine + 1);
    const held = state;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        held.running -= 1;
        decrement(held.byCompany, orgId);
        decrement(held.byCaller, caller);
      },
    };
  }
}

export interface ProbeRunOptions {
  /**
   * After the time-out the probe is aborted; its slot stays taken until it really ends, at most this long (a probe that ignores the
   * abort must not take a slot for ever, nor free it while it still holds a socket for long).
   */
  readonly abandonMs: number;
}

export const PROBE_RUN_DEFAULTS: ProbeRunOptions = Object.freeze({ abandonMs: 5_000 });

/** Step 2: the probe under its time-out. The lease is released when the probe ends (or is abandoned after a time-out). */
export async function runDetached(probe: Detached, lease: Lease, options: ProbeRunOptions = PROBE_RUN_DEFAULTS): Promise<Finish> {
  const controller = new AbortController();
  let running: Promise<Finish>;
  try {
    running = probe.probeThen(controller.signal);
  } catch (error) {
    lease.release();
    throw error;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), probe.caps.timeoutMs);
  });
  try {
    const first = await Promise.race([running, timeout]);
    if (first !== null) {
      lease.release();
      return first;
    }
  } catch (error) {
    lease.release();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  // Timed out: the request answers now; the slot is held until the probe stops (or is abandoned).
  controller.abort(new Error('probe timed out'));
  const abandon = setTimeout(() => lease.release(), options.abandonMs);
  abandon.unref();
  const ended = (): void => {
    clearTimeout(abandon);
    lease.release();
  };
  // The late value or failure of a probe answered as timed out has no reader left: it only frees the slot.
  running.then(ended, ended);
  return probe.timedOut;
}

/** Takes a slot inside step 1 (so that a refusal rolls step 1 back). */
export type Hold = (caps: ProbeCaps, orgId: string, caller: string) => Lease;

/** What step 1 gave: an ordinary answer, or a probe with its slot and what step 3 needs (`carry`). */
export type FirstStep<C, O> = { readonly kind: 'answer'; readonly answer: O } | { readonly kind: 'probe'; readonly detached: Detached; readonly lease: Lease; readonly carry: C };

/**
 * The three steps. `first` is step 1 and resolves only after its COMMIT; `third` is step 3 (it opens its own short transaction, or
 * none). Slots taken by `first` that are not the lease of its probe (or all of them, when it fails) are released.
 */
export async function probeInSteps<C, O>(
  slots: ProbeSlots,
  first: (hold: Hold) => Promise<FirstStep<C, O>>,
  third: (finish: Finish, probe: Detached, carry: C) => Promise<O>,
  after: {
    /** Runs when step 2 or 3 fails after step 1 committed (the error is thrown on afterwards): undo what step 1 left open. */
    readonly abandon?: (carry: C) => Promise<void>;
    readonly run?: ProbeRunOptions;
  } = {},
): Promise<O> {
  const held: Lease[] = [];
  const hold: Hold = (caps, orgId, caller) => {
    const lease = slots.acquire(caps, orgId, caller);
    held.push(lease);
    return lease;
  };
  let begun: FirstStep<C, O>;
  try {
    begun = await first(hold);
  } catch (error) {
    for (const lease of held) lease.release();
    throw error;
  }
  for (const lease of held) if (begun.kind !== 'probe' || lease !== begun.lease) lease.release();
  if (begun.kind === 'answer') return begun.answer;
  try {
    const finish = await runDetached(begun.detached, begun.lease, after.run ?? PROBE_RUN_DEFAULTS);
    return await third(finish, begun.detached, begun.carry);
  } catch (error) {
    if (after.abandon !== undefined) await after.abandon(begun.carry);
    throw error;
  }
}
