// A result of an agent, handed over by the API (T-215, apps/api/src/modules/agents/handoff.ts writes it): the API reads the agent's
// frame (bounded parser, contract, outcome and time rules of agents/results.ts), publishes this message with a publisher confirm and
// acknowledges the agent (pong) only after the confirm. This worker stores it once and runs the incident engine on it in the same
// transaction (results/agent-writer.ts).
//
// The wire format (v 1), the queue names and arguments and the size bound live in @dozor/contracts/agents (result-queue.ts, T-318),
// which the API publishes with: the topology and why its arguments are fixed are described there. Here: the declaration of the queues
// (the worker, the consumer, declares them; the API only publishes) and the reading of a body.
import type { Channel } from 'amqplib';
import {
  AGENT_RESULTS_DEAD_QUEUE,
  AGENT_RESULTS_DEAD_QUEUE_ARGUMENTS,
  AGENT_RESULTS_QUEUE,
  AGENT_RESULTS_QUEUE_ARGUMENTS,
  AgentResultMessage,
  MAX_AGENT_RESULT_BYTES,
  MAX_AGENT_RESULT_PAYLOAD_BYTES,
  parseAgentResult,
} from '@dozor/contracts/agents';

export {
  AGENT_RESULTS_DEAD_QUEUE,
  AGENT_RESULTS_DEAD_QUEUE_ARGUMENTS,
  AGENT_RESULTS_QUEUE,
  AGENT_RESULTS_QUEUE_ARGUMENTS,
  agentResultId,
  MAX_AGENT_RESULT_BYTES,
} from '@dozor/contracts/agents';

/** The payload the table accepts (contracts MAX_AGENT_RESULT_PAYLOAD_BYTES). */
export const MAX_PAYLOAD_BYTES = MAX_AGENT_RESULT_PAYLOAD_BYTES;
/** The schema of the message (contracts AgentResultMessage). */
export const AgentResultSchema = AgentResultMessage;
export type AgentResult = AgentResultMessage;

/** Declares both queues (idempotent). The dead-letter queue first: the main queue names it. */
export async function assertAgentResultTopology(channel: Pick<Channel, 'assertQueue'>): Promise<void> {
  await channel.assertQueue(AGENT_RESULTS_DEAD_QUEUE, { durable: true, arguments: { ...AGENT_RESULTS_DEAD_QUEUE_ARGUMENTS } });
  await channel.assertQueue(AGENT_RESULTS_QUEUE, { durable: true, arguments: { ...AGENT_RESULTS_QUEUE_ARGUMENTS } });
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
  return parseAgentResult(value);
}

/** The body of a message (tests; the API has its own writer of the same format). */
export function encodeAgentResult(result: AgentResult): Buffer {
  return Buffer.from(JSON.stringify(AgentResultMessage.parse(result)), 'utf8');
}
