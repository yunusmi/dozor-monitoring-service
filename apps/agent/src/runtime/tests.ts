// Test runs of drafts (`check.test`, T-410): POST /checks/test of a person, through this agent. A test runs once, beside the
// scheduled checks and under the same memory limiter, and is answered with `test.result` on the live connection only: it is never
// buffered or sent again after a reconnect (the server waits for a few seconds and drops a late answer).
//
// Bounds: at most MAX_TESTS_AT_ONCE tests at once (more are answered `busy` at once), each within its own time-out plus
// TEST_DEADLINE_GRACE_MS, the wait for the limiter included (then `timeout`). A request id that is already running is ignored.
// Secrets: only values this agent holds for the environment of the test (what config.sync and its delivery gave it); a test that
// names a secret it does not hold is answered `secret_missing` and runs nothing. No state of a run is read or kept.
import { MAX_AGENT_TEST_TIMEOUT_MS } from '@dozor/contracts/agent-protocol';
import type { RunContext, RunOutput } from '../checks/runners.ts';
import type { AddressGate } from '../checks/network.ts';
import type { Logger } from '../log/log.ts';
import { failedTest, testAnswerOf, type TestResultMessage } from '../results/test-answer.ts';
import type { AgentCheck } from './kinds.ts';
import { LimiterAborted, RUN_MEMORY, type MemoryLimiter } from './limiter.ts';
import { secretRefs, type SecretStore } from './secrets.ts';

/** Tests running at once at most on one agent (INTERIM, T-410): a test is a person waiting, never a load. */
export const MAX_TESTS_AT_ONCE = 2;
/** What a test may take beyond its own time-out (the wait for the limiter, the mapping) before it is answered `timeout`. */
export const TEST_DEADLINE_GRACE_MS = 500;

export interface TestRunnerDeps {
  readonly limiter: MemoryLimiter;
  readonly run: (context: RunContext) => Promise<RunOutput>;
  readonly gate: AddressGate;
  readonly secrets: SecretStore;
  /** Sends the answer on the live connection; false when there is none (the answer is lost, the server times out). */
  readonly send: (message: TestResultMessage) => boolean;
  readonly log: Logger;
  readonly now?: () => number;
}

export class TestRunner {
  private readonly running = new Map<string, AbortController>();
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly deps: TestRunnerDeps) {
    this.now = deps.now ?? Date.now;
  }

  get size(): number {
    return this.running.size;
  }

  /** Handles one `check.test`; the answer is sent when it is known. Never throws. */
  handle(requestId: string, check: AgentCheck | null): Promise<void> {
    const id = requestId.toLowerCase();
    if (this.stopped || this.running.has(id)) return Promise.resolve();
    if (check === null) return Promise.resolve(this.answer(failedTest(id, 'unsupported')));
    const target = check.targets[0];
    if (check.id.toLowerCase() !== id || check.targets.length !== 1 || target === undefined || !check.env_ids.includes(target.env_id) || check.timeout_ms > MAX_AGENT_TEST_TIMEOUT_MS) {
      return Promise.resolve(this.answer(failedTest(id, 'invalid')));
    }
    if (this.running.size >= MAX_TESTS_AT_ONCE) return Promise.resolve(this.answer(failedTest(id, 'busy')));
    // Every value the run would use is held here; otherwise nothing runs (a checker must never try without its credential).
    const values: string[] = [];
    for (const name of secretRefs(check.config)) {
      const value = this.deps.secrets.get(name, target.env_id);
      if (value === undefined || value === '') return Promise.resolve(this.answer(failedTest(id, 'secret_missing')));
      values.push(value);
    }
    const controller = new AbortController();
    this.running.set(id, controller);
    return this.runOne(id, check, target, controller, values).finally(() => {
      if (this.running.get(id) === controller) this.running.delete(id);
    });
  }

  /** Aborts every test; their answers are not sent. */
  stop(): void {
    this.stopped = true;
    for (const controller of this.running.values()) controller.abort();
    this.running.clear();
  }

  private async runOne(id: string, check: AgentCheck, target: AgentCheck['targets'][number], controller: AbortController, values: readonly string[]): Promise<void> {
    const { signal } = controller;
    const deadline = setTimeout(() => controller.abort(), check.timeout_ms + TEST_DEADLINE_GRACE_MS);
    deadline.unref();
    const timedOut = new Promise<'timeout'>((resolve) => signal.addEventListener('abort', () => resolve('timeout'), { once: true }));
    let release: (() => void) | null = null;
    try {
      try {
        release = await this.deps.limiter.acquire(RUN_MEMORY[check.kind], signal);
      } catch (error) {
        if (error instanceof LimiterAborted) {
          this.answer(failedTest(id, 'timeout'));
          return;
        }
        throw error;
      }
      const startedAtMs = this.now();
      const context: RunContext = {
        check,
        target,
        signal,
        // only the environment of the test: the value of the environment, else the one of the company (SecretStore.get)
        secret: (name) => this.deps.secrets.get(name, target.env_id),
        previous: null,
        nowMs: startedAtMs,
        gate: this.deps.gate,
      };
      const run = this.deps.run(context);
      const first = await Promise.race([run, timedOut]);
      if (first === 'timeout') {
        // a checker that did not keep its own deadline keeps its limiter slot until it ends
        const held = release;
        release = null;
        void run.catch(() => undefined).finally(() => held());
        this.answer(failedTest(id, 'timeout'));
        return;
      }
      this.answer(testAnswerOf(id, target.env_id, first, startedAtMs, values));
    } catch {
      this.answer(failedTest(id, 'internal_error'));
    } finally {
      clearTimeout(deadline);
      release?.();
    }
  }

  private answer(message: TestResultMessage): void {
    if (this.stopped) return;
    if (!this.deps.send(message)) this.deps.log.info('check.test_unanswered', { request_id: message.request_id });
    else this.deps.log.debug('check.test_answered', { request_id: message.request_id, ok: message.ok });
  }
}
