// The consumer of agent results on a stand-in channel (T-215): settling, order per check, retries, dead-lettering and stop.
import { EventEmitter } from 'node:events';
import type { ChannelModel, ConsumeMessage } from 'amqplib';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../logger.ts';
import type { AgentWriteOutcome } from '../results/agent-writer.ts';
import { AgentResultConsumer } from './agent-consumer.ts';
import { AGENT_RESULTS_DEAD_QUEUE, AGENT_RESULTS_QUEUE, type AgentResult, encodeAgentResult } from './agent-result.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const AGENT = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const CHECK_A = '0190a1b2-c3d4-7e5f-8a9b-00000000000a';
const CHECK_B = '0190a1b2-c3d4-7e5f-8a9b-00000000000b';

const result = (checkId: string, at: number): AgentResult => ({
  v: 1,
  org_id: ORG,
  agent_id: AGENT,
  check_id: checkId,
  env_id: ENV,
  at,
  received_at: at,
  outcome: 'fail',
  latency_ms: 1,
  status: null,
  error: 'refused',
  payload: null,
});

class FakeChannel extends EventEmitter {
  readonly acked: unknown[] = [];
  readonly nacked: { message: unknown; requeue: boolean | undefined }[] = [];
  readonly queues: string[] = [];
  readonly prefetched: number[] = [];
  readonly cancelled: string[] = [];
  onMessage: ((message: ConsumeMessage | null) => void) | null = null;
  consumedFrom: string | null = null;
  closed = false;
  assertQueue = (name: string) => {
    this.queues.push(name);
    return Promise.resolve({});
  };
  prefetch = (count: number) => {
    this.prefetched.push(count);
    return Promise.resolve({});
  };
  consume = (queue: string, onMessage: (message: ConsumeMessage | null) => void) => {
    this.consumedFrom = queue;
    this.onMessage = onMessage;
    return Promise.resolve({ consumerTag: 'tag' });
  };
  cancel = (tag: string) => {
    this.cancelled.push(tag);
    return Promise.resolve({});
  };
  ack = (message: unknown) => {
    if (this.closed) throw new Error('IllegalOperationError');
    this.acked.push(message);
  };
  nack = (message: unknown, _all?: boolean, requeue?: boolean) => {
    if (this.closed) throw new Error('IllegalOperationError');
    this.nacked.push({ message, requeue });
  };
  close = () => {
    this.closed = true;
    this.emit('close');
    return Promise.resolve();
  };
}

class FakeModel extends EventEmitter {
  readonly channels: FakeChannel[] = [];
  createChannel = () => {
    const channel = new FakeChannel();
    this.channels.push(channel);
    return Promise.resolve(channel);
  };
  close = () => Promise.resolve();
}

function deliver(channel: FakeChannel, body: Buffer): ConsumeMessage {
  const message = { content: body, fields: {}, properties: { headers: {} } } as unknown as ConsumeMessage;
  channel.onMessage?.(message);
  return message;
}

async function until(condition: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** A writer whose writes wait until the test releases them, in the order they started. */
class GatedWriter {
  readonly started: string[] = [];
  readonly #gates: { key: string; settle: (outcome: AgentWriteOutcome | Error) => void }[] = [];
  write(message: AgentResult): Promise<AgentWriteOutcome> {
    const key = `${message.check_id === CHECK_A ? 'A' : 'B'}${message.at}`;
    this.started.push(key);
    return new Promise((resolve, reject) => {
      this.#gates.push({ key, settle: (outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome)) });
    });
  }
  release(key: string, outcome: AgentWriteOutcome | Error = 'written'): void {
    const index = this.#gates.findIndex((gate) => gate.key === key);
    if (index < 0) throw new Error(`${key} has not started`);
    const [gate] = this.#gates.splice(index, 1);
    gate?.settle(outcome);
  }
}

async function setup(writer: { write: (message: AgentResult) => Promise<AgentWriteOutcome> }, attempts = 3) {
  const setups: ((model: ChannelModel) => Promise<void>)[] = [];
  const consumer = new AgentResultConsumer({
    broker: { onConnect: (setup) => setups.push(setup) },
    writer,
    logger: silentLogger,
    prefetch: 8,
    attempts,
    backoff: { initialMs: 1, maxMs: 2, factor: 1 },
    random: () => 0,
  });
  const model = new FakeModel();
  for (const run of setups) await run(model as unknown as ChannelModel);
  const channel = model.channels[0];
  if (channel === undefined) throw new Error('no channel');
  return { consumer, channel, model };
}

describe('agent result consumer', () => {
  it('declares its queues and consumes with the prefetch, manual acknowledgement', async () => {
    const { channel } = await setup({ write: () => Promise.resolve('written') });
    expect(channel.queues).toEqual([AGENT_RESULTS_DEAD_QUEUE, AGENT_RESULTS_QUEUE]);
    expect(channel.prefetched).toEqual([8]);
    expect(channel.consumedFrom).toBe(AGENT_RESULTS_QUEUE);
  });

  it('acknowledges every outcome of the writer only after it returned; an invalid message is dead-lettered, never written', async () => {
    const outcomes: AgentWriteOutcome[] = ['written', 'duplicate', 'extra_run', 'not_assigned'];
    const writes: number[] = [];
    const { consumer, channel } = await setup({
      write: (message) => {
        writes.push(message.at);
        return Promise.resolve(outcomes[message.at] ?? 'written');
      },
    });
    const sent = outcomes.map((_o, at) => deliver(channel, encodeAgentResult(result(CHECK_A, at))));
    const invalid = deliver(channel, Buffer.from('{"v":2}'));
    await until(() => channel.acked.length === 4);
    expect(channel.acked).toEqual(sent);
    expect(channel.nacked).toEqual([{ message: invalid, requeue: false }]);
    expect(writes).toEqual([0, 1, 2, 3]);
    expect(consumer.count('invalid')).toBe(1);
    expect(consumer.count('not_assigned')).toBe(1);
  });

  it('writes the results of one check one after another in the order of the queue, other checks side by side', async () => {
    const writer = new GatedWriter();
    const { channel } = await setup(writer);
    const a1 = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    const a2 = deliver(channel, encodeAgentResult(result(CHECK_A, 2)));
    const b1 = deliver(channel, encodeAgentResult(result(CHECK_B, 1)));
    await until(() => writer.started.length === 2);
    expect(writer.started).toEqual(['A1', 'B1']);
    writer.release('B1');
    await until(() => channel.acked.length === 1);
    expect(channel.acked).toEqual([b1]);
    expect(writer.started).toEqual(['A1', 'B1']);
    writer.release('A1');
    await until(() => writer.started.length === 3);
    expect(writer.started).toEqual(['A1', 'B1', 'A2']);
    writer.release('A2');
    await until(() => channel.acked.length === 3);
    expect(channel.acked).toEqual([b1, a1, a2]);
  });

  it('a failed write is tried again in the process, the later results of its check waiting; after the tries it goes back to the queue', async () => {
    const writer = new GatedWriter();
    const { consumer, channel } = await setup(writer, 2);
    const first = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    const second = deliver(channel, encodeAgentResult(result(CHECK_A, 2)));
    await until(() => writer.started.length === 1);
    writer.release('A1', new Error('database down'));
    await until(() => writer.started.length === 2);
    // the same result again, the next of the check still waits
    expect(writer.started).toEqual(['A1', 'A1']);
    writer.release('A1', new Error('database down'));
    await until(() => channel.nacked.length === 1);
    expect(channel.nacked).toEqual([{ message: first, requeue: true }]);
    expect(consumer.count('requeued')).toBe(1);
    await until(() => writer.started.length === 3);
    writer.release('A2');
    await until(() => channel.acked.length === 1);
    expect(channel.acked).toEqual([second]);
  });

  it('a write that succeeds on its second try is acknowledged once', async () => {
    let calls = 0;
    const { channel } = await setup({
      write: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error('conflict')) : Promise.resolve('written');
      },
    });
    const message = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    await until(() => channel.acked.length === 1);
    expect(channel.acked).toEqual([message]);
    expect(channel.nacked).toEqual([]);
  });

  it('stop: no new delivery is taken, a write in progress finishes within the grace, waits between tries end and leave the message unacknowledged', async () => {
    const writer = new GatedWriter();
    const { consumer, channel } = await setup(writer, 100);
    deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    const b = deliver(channel, encodeAgentResult(result(CHECK_B, 1)));
    await until(() => writer.started.length === 2);
    writer.release('A1', new Error('database down'));
    await until(() => writer.started.length === 3);
    const stopped = consumer.stop(5_000);
    await until(() => channel.cancelled.length === 1);
    // after the stop began, a delivery is not handled
    deliver(channel, encodeAgentResult(result(CHECK_B, 2)));
    writer.release('B1');
    writer.release('A1', new Error('database down'));
    await stopped;
    expect(channel.acked).toEqual([b]);
    expect(channel.nacked).toEqual([]);
    expect(writer.started).toEqual(['A1', 'B1', 'A1']);
    expect(consumer.inFlight).toBe(0);
  });

  it('a delivery of a channel that closed while it waited between tries is left to the broker; the consumer subscribes again', async () => {
    const writer = new GatedWriter();
    const { channel, model } = await setup(writer, 100);
    deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    await until(() => writer.started.length === 1);
    await channel.close();
    writer.release('A1', new Error('database down'));
    await until(() => model.channels.length === 2);
    await until(() => model.channels[1]?.consumedFrom === AGENT_RESULTS_QUEUE);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writer.started).toEqual(['A1']);
    expect(channel.acked).toEqual([]);
    expect(channel.nacked).toEqual([]);
  });
});
