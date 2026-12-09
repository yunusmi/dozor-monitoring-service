// `POST /channels/test` (T-345, the G3 header button "Тестовый алерт"): the test of one channel (channels.controller.ts, channel-test.ts)
// run for every enabled channel of the company in one call. Step 1 reads the channels and their secrets, step 2 runs the tests with no
// transaction held (app/probe-steps.ts), a few at once, under one deadline; nothing is written (not audited, like one test).
//
// Rate limits: the call takes ONE slot of the same kind as a single test (`channels.test`: 4 per process, 2 per company, 1 per caller), so
// a caller runs either one test or one test-all at a time. Inside the slot at most `concurrency` channels are tested at once (so a
// test-all slot sends up to `concurrency` times what a single-test slot does).
import type { ProbeCaps } from '../../app/index.ts';
import { TEST_CAPS, TEST_ERRORS, TEST_TIMEOUT_MS, type TestResult } from './channel-test.ts';

/**
 * PARAMETER (not in the spec; BUSINESS_LOGIC 13 asks for a rate limit of test requests): at most 20 channels per call (the first
 * enabled ones in the order of the list), 4 at once per call. A call holds one slot of `channels.test`, so with every slot of the
 * process taken by test-all calls up to 4 x 4 = 16 tests run at once in a process (one test per slot for single tests). With the
 * 10 s of one test the worst case is 5 rounds, so the deadline is 5 x 10 s; the slot is held 1 s longer. INTERIM: a disabled channel
 * is not tested (the web disables its single test button too).
 */
export const TEST_ALL = Object.freeze({ maxChannels: 20, concurrency: 4, deadlineMs: 5 * TEST_TIMEOUT_MS });
export const TEST_ALL_CAPS: ProbeCaps = Object.freeze({ ...TEST_CAPS, timeoutMs: TEST_ALL.deadlineMs + 1_000 });

/** The sentence of a test that threw (a fault of the server, not of the target); the error itself goes to the log by its class only. */
export const TEST_ALL_FAILED = 'the test could not be run';

export interface ChannelProbe {
  readonly channelId: string;
  readonly run: (signal: AbortSignal) => Promise<TestResult>;
}

export interface ChannelTestOutcome {
  readonly channel_id: string;
  readonly ok: boolean;
  readonly error: string | null;
}

export interface RunOptions {
  readonly concurrency: number;
  readonly deadlineMs: number;
  /** Told about a test that threw: the channel and the class of the error, never its message. */
  readonly onFault: (channelId: string, errorClass: string) => void;
}

const timedOut = (channelId: string): ChannelTestOutcome => ({ channel_id: channelId, ok: false, error: TEST_ERRORS.timedOut });

/**
 * Runs the probes, at most `concurrency` at once, and answers one outcome per probe in their order. A probe still running at the
 * deadline (or when `signal` aborts) answers `timedOut` at once, also if it ignores the abort; one not started by then is not started.
 * A probe that throws answers TEST_ALL_FAILED and does not stop the others.
 */
export async function runChannelTests(probes: readonly ChannelProbe[], signal: AbortSignal, options: RunOptions): Promise<ChannelTestOutcome[]> {
  if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1) throw new RangeError('test-all: concurrency must be a positive integer');
  if (!Number.isSafeInteger(options.deadlineMs) || options.deadlineMs < 1) throw new RangeError('test-all: deadlineMs must be a positive integer');
  const stop = AbortSignal.any([signal, AbortSignal.timeout(options.deadlineMs)]);
  const stopped = new Promise<'stopped'>((resolve) => {
    if (stop.aborted) resolve('stopped');
    else stop.addEventListener('abort', () => resolve('stopped'), { once: true });
  });
  const out: ChannelTestOutcome[] = probes.map((p) => timedOut(p.channelId));
  let next = 0;
  const one = async (index: number, probe: ChannelProbe): Promise<void> => {
    let result: TestResult | 'stopped';
    try {
      result = await Promise.race([probe.run(stop), stopped]);
    } catch (error) {
      options.onFault(probe.channelId, error instanceof Error ? error.name : typeof error);
      out[index] = { channel_id: probe.channelId, ok: false, error: TEST_ALL_FAILED };
      return;
    }
    out[index] = result === 'stopped' ? timedOut(probe.channelId) : { channel_id: probe.channelId, ok: result.ok, error: result.error };
  };
  const worker = async (): Promise<void> => {
    while (!stop.aborted) {
      const index = next;
      next += 1;
      const probe = probes[index];
      if (probe === undefined) return;
      await one(index, probe);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency, probes.length) }, worker));
  return out;
}

/** The answer of the contract (ChannelTestAllResult). */
export function testAllAnswer(outcomes: readonly ChannelTestOutcome[], notTested: number): { results: ChannelTestOutcome[]; not_tested: number } {
  return { results: [...outcomes], not_tested: notTested };
}
