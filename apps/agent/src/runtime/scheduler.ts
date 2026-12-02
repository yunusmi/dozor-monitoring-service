// Runs each check at its interval on its own grid (`k * interval + jitter`, jitter from the check id: @dozor/core/checks),
// never two runs of one check at once (a slot that comes while the check still runs is skipped and counted), and never more
// runs together than the memory limiter allows. Every run has the deadline of its checker (timeout_ms) and an abort signal of
// its own: removing the check or stopping the agent aborts it.
import { nextRunAt } from '@dozor/core/checks';
import type { RunContext, RunOutput, RunTarget } from '../checks/runners.ts';
import type { AddressGate } from '../checks/network.ts';
import type { Logger } from '../log/log.ts';
import type { AgentCheck } from './kinds.ts';
import { LimiterAborted, RUN_MEMORY, type MemoryLimiter } from './limiter.ts';
import type { SecretStore } from './secrets.ts';
import type { StateStore } from './state.ts';

/** A run that did not end this long after its own deadline is reported as stuck (it keeps its slot until it ends). */
export const STUCK_GRACE_MS = 5000;
/** Timers are set at most this far ahead; a longer wait is set again when it fires. */
const MAX_TIMER_MS = 6 * 60 * 60_000;

export interface FinishedRun {
  readonly checkId: string;
  readonly envId: string;
  readonly output: RunOutput;
  /** Epoch milliseconds of the start of the run. */
  readonly startedAtMs: number;
}

export interface SchedulerDeps {
  readonly limiter: MemoryLimiter;
  readonly run: (context: RunContext) => Promise<RunOutput>;
  readonly gate: AddressGate;
  readonly secrets: SecretStore;
  readonly states: StateStore;
  readonly onResult: (run: FinishedRun) => void;
  readonly log: Logger;
  readonly now?: () => number;
  readonly stuckGraceMs?: number;
}

interface Entry {
  check: AgentCheck;
  /** Kind and config: when they change, the kept state belongs to another target. */
  fingerprint: string;
  timer: NodeJS.Timeout | null;
  nextAt: number;
  running: Promise<void> | null;
  controller: AbortController | null;
  skipped: number;
}

export interface Applied {
  readonly added: number;
  readonly changed: number;
  readonly removed: number;
}

const fingerprintOf = (check: AgentCheck): string => JSON.stringify([check.kind, check.config]);

export class Scheduler {
  private readonly entries = new Map<string, Entry>();
  private stopped = false;
  private readonly now: () => number;
  private readonly stuckGraceMs: number;

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? Date.now;
    this.stuckGraceMs = deps.stuckGraceMs ?? STUCK_GRACE_MS;
  }

  /** The config of the server replaces the one there is: new checks start, changed ones go on, removed ones stop. */
  apply(checks: readonly AgentCheck[]): Applied {
    if (this.stopped) return { added: 0, changed: 0, removed: 0 };
    const wanted = new Map(checks.map((check) => [check.id, check]));
    let added = 0;
    let changed = 0;
    let removed = 0;
    for (const [id, entry] of [...this.entries]) {
      if (wanted.has(id)) continue;
      this.remove(id, entry);
      removed += 1;
    }
    for (const check of wanted.values()) {
      const entry = this.entries.get(check.id);
      const fingerprint = fingerprintOf(check);
      if (entry === undefined) {
        const fresh: Entry = { check, fingerprint, timer: null, nextAt: 0, running: null, controller: null, skipped: 0 };
        this.entries.set(check.id, fresh);
        this.schedule(fresh);
        added += 1;
        continue;
      }
      const sameTargets = JSON.stringify(entry.check.targets) === JSON.stringify(check.targets);
      if (entry.fingerprint === fingerprint && entry.check.interval_s === check.interval_s && entry.check.timeout_ms === check.timeout_ms && sameTargets) {
        entry.check = check;
        continue;
      }
      changed += 1;
      if (entry.fingerprint !== fingerprint) {
        // a run of the old config measures another target: it is stopped, and neither its result nor its state counts
        entry.controller?.abort();
        this.deps.states.dropCheck(check.id);
      }
      else for (const target of entry.check.targets) if (!check.targets.some((t) => t.env_id === target.env_id)) this.deps.states.dropEnv(check.id, target.env_id);
      const intervalChanged = entry.check.interval_s !== check.interval_s;
      entry.check = check;
      entry.fingerprint = fingerprint;
      if (intervalChanged) this.schedule(entry);
    }
    return { added, changed, removed };
  }

  /** Runs a check now, unless it is running already or unknown. */
  runNow(checkId: string): boolean {
    const entry = this.entries.get(checkId);
    if (this.stopped || entry === undefined || entry.running !== null) return false;
    this.start(entry);
    return true;
  }

  /** No new runs; running ones are aborted, and waited for at most `graceMs`. Returns how many were still at work. */
  async stop(graceMs: number): Promise<number> {
    this.stopped = true;
    const running: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.timer = null;
      entry.controller?.abort();
      if (entry.running !== null) running.push(entry.running);
    }
    if (running.length === 0) return 0;
    let left = running.length;
    for (const run of running) void run.finally(() => (left -= 1));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled(running), new Promise<void>((resolve) => (timer = setTimeout(resolve, graceMs)))]);
    clearTimeout(timer);
    return left;
  }

  get size(): number {
    return this.entries.size;
  }

  get runningCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.running !== null) count += 1;
    return count;
  }

  skippedOf(checkId: string): number {
    return this.entries.get(checkId)?.skipped ?? 0;
  }

  private remove(id: string, entry: Entry): void {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null;
    entry.controller?.abort();
    this.entries.delete(id);
    this.deps.states.dropCheck(id);
  }

  private schedule(entry: Entry): void {
    if (this.stopped) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.nextAt = nextRunAt(entry.check.id, entry.check.interval_s, this.now());
    this.arm(entry);
  }

  private arm(entry: Entry): void {
    const delay = Math.max(0, Math.min(MAX_TIMER_MS, entry.nextAt - this.now()));
    entry.timer = setTimeout(() => this.fire(entry), delay);
    entry.timer.unref?.();
  }

  private fire(entry: Entry): void {
    entry.timer = null;
    if (this.stopped || this.entries.get(entry.check.id) !== entry) return;
    if (entry.nextAt - this.now() > 5) {
      this.arm(entry);
      return;
    }
    if (entry.running !== null) {
      entry.skipped += 1;
      this.deps.log.warn('check.slot_skipped', { check_id: entry.check.id, skipped: entry.skipped });
    } else {
      this.start(entry);
    }
    this.schedule(entry);
  }

  private start(entry: Entry): void {
    const controller = new AbortController();
    entry.controller = controller;
    const check = entry.check;
    const work = (async () => {
      for (const target of check.targets) {
        if (controller.signal.aborted) return;
        await this.runTarget(entry, check, target, controller.signal);
      }
    })();
    entry.running = work.then(
      () => undefined,
      () => undefined,
    );
    void entry.running.then(() => {
      if (entry.controller === controller) entry.controller = null;
      entry.running = null;
    });
  }

  private async runTarget(entry: Entry, check: AgentCheck, target: RunTarget, signal: AbortSignal): Promise<void> {
    let release: (() => void) | null = null;
    try {
      release = await this.deps.limiter.acquire(RUN_MEMORY[check.kind], signal);
    } catch (error) {
      if (error instanceof LimiterAborted) return;
      throw error;
    }
    const startedAtMs = this.now();
    const fingerprint = fingerprintOf(check);
    // the check is still there, with the config this run was started with
    const current = (): boolean => !signal.aborted && this.entries.get(check.id) === entry && entry.fingerprint === fingerprint;
    try {
      const context: RunContext = {
        check,
        target,
        signal,
        secret: (name) => this.deps.secrets.get(name, target.env_id),
        previous: this.deps.states.get(check.id, target.env_id),
        nowMs: startedAtMs,
        gate: this.deps.gate,
      };
      const run = this.deps.run(context);
      let guard: NodeJS.Timeout | undefined;
      const stuck = new Promise<'stuck'>((resolve) => {
        guard = setTimeout(() => resolve('stuck'), check.timeout_ms + this.stuckGraceMs);
      });
      const first = await Promise.race([run, stuck]);
      clearTimeout(guard);
      if (first === 'stuck') {
        // the checker did not keep its own deadline: reported once, the slot stays taken until it ends
        if (current()) {
          this.deps.log.error('check.run_stuck', { check_id: check.id, env_id: target.env_id, kind: check.kind });
          this.deps.onResult({
            checkId: check.id,
            envId: target.env_id,
            startedAtMs,
            output: { raw: { family: 'agent', kind: check.kind, code: 'run_stuck', params: { timeout_ms: check.timeout_ms } }, state: null, dial: null },
          });
        }
        await run.catch(() => undefined);
        return;
      }
      if (!current()) return;
      if (first.state !== null && first.state !== undefined) {
        const kept = this.deps.states.put(check.id, target.env_id, first.state);
        if (kept === 'too_large') this.deps.log.warn('check.state_too_large', { check_id: check.id, env_id: target.env_id });
      }
      this.deps.onResult({ checkId: check.id, envId: target.env_id, startedAtMs, output: first });
    } finally {
      release();
    }
  }
}
