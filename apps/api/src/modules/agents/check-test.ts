// A test of a draft through an agent (POST /checks/test with run_from `agent:<id>`, T-410): what is asked, what comes back, and the
// `check.test` message the holder of the connection sends (packages/contracts/src/agent-protocol CheckTest / TestResult).
//
// Flow: the checks module asks AgentCommands.test; the connection of the agent in this process, else (with a broker) the process
// holding it (command-relay.ts), sends `check.test` with a request id of its own, made for this one request on this one connection,
// and waits for the `test.result` of that id on that connection only (session.ts). A result of another connection, of another
// company's agent, or after the wait never matches a waiting request and is dropped.
//
// Secrets: the draft names secrets as a config does; no value is read, decrypted or sent by the API for it. The agent uses only
// the values it already holds (config.sync and their delivery), otherwise it answers `secret_missing`. The draft crosses the broker
// between API processes with these names only; the agent removes every value it used from the texts of its answer.
import { CheckTest, MAX_AGENT_TEST_TIMEOUT_MS, TestResult } from '@dozor/contracts/agent-protocol';
import type { z } from 'zod';
import { hasOnlyIdentifierKeys } from './bounded-json.ts';

/**
 * How long a waiter waits beyond the time-out of the test (INTERIM, T-410): the agent answers `timeout` itself at its time-out plus
 * 500 ms (apps/agent TEST_DEADLINE_GRACE_MS), the rest is the way there and back. Below the 2 s the probe caps of the checks module
 * add (TEST_CAPS_GRACE_MS), so a test is answered by its own deadline, never by the caps.
 */
export const AGENT_TEST_WAIT_GRACE_MS = 1_500;
/** `check.test` requests waiting for their answer on one connection at most; more are answered `busy` (INTERIM, T-410). */
export const MAX_TESTS_WAITING = 4;
/** The interval a test check carries: it is never scheduled, the checkers only need a valid one (rabbitmq, node bounds). */
const TEST_INTERVAL_S = 60;

/** A draft to run once: the contract-parsed kind and config, the one environment of the run and its address (HTTP). */
export interface AgentTestRequest {
  readonly kind: string;
  readonly config: unknown;
  readonly envId: string;
  readonly baseUrl: string | null;
  readonly timeoutMs: number;
}

/** The answer of the agent as POST /checks/test answers it. */
export const AgentTestAnswer = TestResult.omit({ type: true, request_id: true });
export type AgentTestAnswer = z.output<typeof AgentTestAnswer>;

/**
 * What a test came to on a connection. `not_connected`: no live connection of this agent here, or it ended before the answer;
 * `busy`: MAX_TESTS_WAITING wait already; `timeout`: no answer within the wait; `invalid`: the draft is not a check this protocol
 * can carry (nothing was sent).
 */
export type AgentTestOutcome =
  | { readonly outcome: 'answer'; readonly answer: AgentTestAnswer }
  | { readonly outcome: 'not_connected' | 'busy' | 'timeout' | 'invalid' };

/** The wait of a test of `timeoutMs` on any side (the session, the asking process of the relay). */
export const testWaitMs = (timeoutMs: number): number => timeoutMs + AGENT_TEST_WAIT_GRACE_MS;

/** A time-out a test may have: an integer of 1..MAX_AGENT_TEST_TIMEOUT_MS ms (NaN, fractions and the rest are refused). */
export const validTestTimeout = (timeoutMs: number): boolean => Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= MAX_AGENT_TEST_TIMEOUT_MS;

/** The `check.test` text of `request` under `requestId`, or null when the contract refuses it (nothing is sent then). */
export function checkTestText(requestId: string, request: AgentTestRequest): string | null {
  if (!validTestTimeout(request.timeoutMs)) return null;
  const parsed = CheckTest.safeParse({
    type: 'check.test',
    request_id: requestId,
    check: {
      id: requestId,
      kind: request.kind,
      config: request.config,
      env_ids: [request.envId],
      targets: [{ env_id: request.envId, base_url: request.baseUrl }],
      interval_s: TEST_INTERVAL_S,
      timeout_ms: request.timeoutMs,
    },
  });
  // The agent's bounded parser refuses a whole message with a key it does not take (as for config.sync, store.ts buildConfigSync).
  return parsed.success && hasOnlyIdentifierKeys(parsed.data) ? JSON.stringify(parsed.data) : null;
}

/** The answer part of a `test.result` (already parsed by the protocol). */
export function answerOf(message: z.output<typeof TestResult>): AgentTestAnswer {
  return { ok: message.ok, status: message.status, latency_ms: message.latency_ms, phases: message.phases, body_preview: message.body_preview, assertions: message.assertions, error: message.error };
}
