// The message of an agent result between the API and the worker (T-215, moved here by T-318): the API reads the agent's frame
// (apps/api/src/modules/agents/handoff.ts), publishes this message to the queue below with a publisher confirm and acknowledges the agent
// (pong) only after the confirm; the worker (apps/worker/src/jobs/agent-consumer.ts) stores it once and runs the incident engine on it.
// Both sides take the wire format, the queue and its arguments, and the size bound from here, so they cannot drift apart.
//
// Topology (declared by the worker, the consumer; the API only publishes, through the default exchange with `mandatory`, so a missing
// queue is a failed publish there, never a lost message):
//
//   (default exchange) -> dozor.agent.results       quorum, single active consumer (results of a check are stored in the order the
//                                                    API received them), delivery limit 20, reject-publish when full (the API gets a
//                                                    nack: no pong, the agent keeps the result), dead-lettered at least once to
//   (default exchange) -> dozor.agent.results.dead  quorum, 7 days, bounded: invalid messages and messages over the delivery limit
//
// The arguments are fixed: a queue declared again with other arguments closes the channel (PRECONDITION_FAILED), so a change needs a new
// queue name and a migration of the broker, never an edit here. The wire format is version 1 (`v`); a change of it is a new version that
// the worker reads before any API sends it.
import { z } from 'zod';

export const AGENT_RESULTS_QUEUE = 'dozor.agent.results';
export const AGENT_RESULTS_DEAD_QUEUE = 'dozor.agent.results.dead';

const DAY_MS = 86_400_000;

/** Arguments of dozor.agent.results (fixed, see the header). */
export const AGENT_RESULTS_QUEUE_ARGUMENTS = {
  'x-queue-type': 'quorum',
  'x-single-active-consumer': true,
  'x-delivery-limit': 20,
  'x-max-length': 1_000_000,
  'x-max-length-bytes': 2 * 1024 * 1024 * 1024,
  'x-overflow': 'reject-publish',
  'x-dead-letter-exchange': '',
  'x-dead-letter-routing-key': AGENT_RESULTS_DEAD_QUEUE,
  'x-dead-letter-strategy': 'at-least-once',
} as const;

/** Arguments of dozor.agent.results.dead (fixed, see the header). */
export const AGENT_RESULTS_DEAD_QUEUE_ARGUMENTS = {
  'x-queue-type': 'quorum',
  'x-message-ttl': 7 * DAY_MS,
  'x-max-length': 100_000,
  'x-overflow': 'drop-head',
} as const;

/**
 * At most this many bytes per message (UTF-8 JSON); the worker dead-letters a larger one unread. The API bounds what it sends to fit:
 * payload MAX_AGENT_RESULT_PAYLOAD_BYTES of compact JSON, error MAX_AGENT_RESULT_ERROR_CHARS code points (at most 4 bytes each), ids
 * and numbers a few hundred bytes.
 */
export const MAX_AGENT_RESULT_BYTES = 64 * 1024;
/** The payload the results table accepts (jsonb text bound 65,536 bytes with a space after every colon and comma). */
export const MAX_AGENT_RESULT_PAYLOAD_BYTES = 40_000;
/** The error text at most, in code points (the API cuts by code points). */
export const MAX_AGENT_RESULT_ERROR_CHARS = 1000;

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const epochMs = z.number().int().min(0).max(8.64e15);
const jsonObject = z.record(z.string(), z.unknown());

/** One agent result on the queue (snake_case like the other contracts). Ids are lower case. */
export const AgentResultMessage = z.strictObject({
  v: z.literal(1),
  /** The company of the agent as the API authenticated it; the worker checks it against the agent row (never trusted alone). */
  org_id: uuid,
  agent_id: uuid,
  check_id: uuid,
  env_id: uuid,
  /** Epoch ms of the run: the `time` of the row and, with (check_id, env_id, agent location), the de-duplication key. */
  at: epochMs,
  /** Epoch ms the API received the frame (for logs and lag, not for rules). */
  received_at: epochMs,
  outcome: z.enum(['ok', 'fail', 'no_data']),
  latency_ms: z.number().int().min(0).max(600_000).nullable(),
  status: z.number().int().min(100).max(599).nullable(),
  /** At most MAX_AGENT_RESULT_ERROR_CHARS code points: up to twice as many UTF-16 units, checked by code points in parseAgentResult. */
  error: z.string().max(2 * MAX_AGENT_RESULT_ERROR_CHARS).nullable(),
  payload: jsonObject.nullable(),
});

export type AgentResultMessage = z.infer<typeof AgentResultMessage>;

/** The deterministic id of one run of an agent (AMQP message-id): the same result sent twice has the same id. */
export function agentResultId(result: Pick<AgentResultMessage, 'agent_id' | 'check_id' | 'env_id' | 'at'>): string {
  return `${result.agent_id}/${result.check_id}/${result.env_id}/${result.at}`;
}

/**
 * The message of a parsed JSON value, or null when it is not one. The byte bound (MAX_AGENT_RESULT_BYTES) is checked by the reader on
 * the raw body, before it parses the JSON.
 */
export function parseAgentResult(value: unknown): AgentResultMessage | null {
  const parsed = AgentResultMessage.safeParse(value);
  if (!parsed.success) return null;
  const result = parsed.data;
  // [...string].length counts code points, as the API cuts the error; zod's max counts UTF-16 units.
  if (result.error !== null && [...result.error].length > MAX_AGENT_RESULT_ERROR_CHARS) return null;
  return result;
}
