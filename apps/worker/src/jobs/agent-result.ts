// A result of an agent, handed over by the API (T-215, apps/api/src/modules/agents/handoff.ts writes it): the API reads the agent's
// frame (bounded parser, contract, outcome and time rules of agents/results.ts), publishes this message with a publisher confirm and
// acknowledges the agent (pong) only after the confirm. This worker stores it once and runs the incident engine on it in the same
// transaction (results/agent-writer.ts). The wire format is written by the API and read here; agents/handoff.integration.ts of the API
// runs both against each other over the real broker.
//
// Topology (declared here, by the consumer; the API only publishes, through the default exchange with `mandatory`, so a missing queue is
// a failed publish there, never a lost message):
//
//   (default exchange) -> dozor.agent.results       quorum, single active consumer (results of a check are stored in the order the
//                                                    API received them), delivery limit 20, reject-publish when full (the API gets a
//                                                    nack: no pong, the agent keeps the result), dead-lettered at least once to
//   (default exchange) -> dozor.agent.results.dead  quorum, 7 days, bounded: invalid messages and messages over the delivery limit
//
// The arguments are fixed: a queue declared again with other arguments closes the channel (PRECONDITION_FAILED), so a change needs a new
// queue name and a migration of the broker, never an edit here.
import type { Channel } from 'amqplib';
import { z } from 'zod';

export const AGENT_RESULTS_QUEUE = 'dozor.agent.results';
export const AGENT_RESULTS_DEAD_QUEUE = 'dozor.agent.results.dead';

const DAY_MS = 86_400_000;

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

export const AGENT_RESULTS_DEAD_QUEUE_ARGUMENTS = {
  'x-queue-type': 'quorum',
  'x-message-ttl': 7 * DAY_MS,
  'x-max-length': 100_000,
  'x-overflow': 'drop-head',
} as const;

/** Declares both queues (idempotent). The dead-letter queue first: the main queue names it. */
export async function assertAgentResultTopology(channel: Pick<Channel, 'assertQueue'>): Promise<void> {
  await channel.assertQueue(AGENT_RESULTS_DEAD_QUEUE, { durable: true, arguments: { ...AGENT_RESULTS_DEAD_QUEUE_ARGUMENTS } });
  await channel.assertQueue(AGENT_RESULTS_QUEUE, { durable: true, arguments: { ...AGENT_RESULTS_QUEUE_ARGUMENTS } });
}

/**
 * At most this many bytes per message. The API bounds what it sends to fit: payload 40,000 bytes of compact JSON (the table's bound,
 * as the API stores it), error 1000 characters (at most 4 bytes each), ids and numbers a few hundred bytes.
 */
export const MAX_AGENT_RESULT_BYTES = 64 * 1024;
/** The payload the table accepts (jsonb text bound 65,536 bytes with a space after every colon and comma). */
export const MAX_PAYLOAD_BYTES = 40_000;

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const epochMs = z.number().int().min(0).max(8.64e15);
const jsonObject = z.record(z.string(), z.unknown());

export const AgentResultSchema = z.strictObject({
  v: z.literal(1),
  /** The company of the agent as the API authenticated it; the writer checks it against the agent row (never trusted alone). */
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
  /** At most 1000 code points (the API cuts by code points): up to 2000 UTF-16 units, checked again by code points in decode. */
  error: z.string().max(2000).nullable(),
  payload: jsonObject.nullable(),
});

export type AgentResult = z.infer<typeof AgentResultSchema>;

/** The deterministic id of one run of an agent (AMQP message-id): the same result sent twice has the same id. */
export function agentResultId(result: Pick<AgentResult, 'agent_id' | 'check_id' | 'env_id' | 'at'>): string {
  return `${result.agent_id}/${result.check_id}/${result.env_id}/${result.at}`;
}

/** The message of a body, or null when it is not one (the consumer dead-letters it without reading further). */
export function decodeAgentResult(body: Buffer): AgentResult | null {
  if (body.length > MAX_AGENT_RESULT_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  const parsed = AgentResultSchema.safeParse(value);
  if (!parsed.success) return null;
  const result = parsed.data;
  // [...string].length counts code points, as the API cuts the error; zod's max counts UTF-16 units.
  if (result.error !== null && [...result.error].length > 1000) return null;
  return result;
}

/** The body of a message (tests; the API has its own writer of the same format). */
export function encodeAgentResult(result: AgentResult): Buffer {
  return Buffer.from(JSON.stringify(AgentResultSchema.parse(result)), 'utf8');
}
