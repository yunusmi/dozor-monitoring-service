// The consumer of agent results on a stand-in channel (T-215): settling, order per check, retries, dead-lettering and stop.
import { EventEmitter } from 'node:events';
import type { ChannelModel, ConsumeMessage } from 'amqplib';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../logger.ts';
import type { AgentWriteOutcome } from '../results/agent-writer.ts';
import { DbError } from '@dozor/database/client';
import { AgentResultConsumer, type AgentResultConsumerOptions, isConnectionLost, isTimeoutWithoutState } from './agent-consumer.ts';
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
  readonly consumed: string[] = [];
  consume = (queue: string, onMessage: (message: ConsumeMessage | null) => void) => {
    this.consumedFrom = queue;
    this.onMessage = onMessage;
    const tag = `tag${this.consumed.length + 1}`;
    this.consumed.push(tag);
    return Promise.resolve({ consumerTag: tag });
  };
  cancel = (tag: string) => {
    this.cancelled.push(tag);
    return Promise.resolve({});
  };
  /** Consuming now: consumed and not cancelled since. */
  get active(): boolean {
    const last = this.consumed.at(-1);
    return last !== undefined && !this.cancelled.includes(last);
  }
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

async function setup(
  writer: AgentResultConsumerOptions['writer'],
  attempts = 3,
  downMs = 1,
  retryMs = 1,
  extra: Partial<AgentResultConsumerOptions> = {},
) {
  const setups: ((model: ChannelModel) => Promise<void>)[] = [];
  const consumer = new AgentResultConsumer({
    broker: { onConnect: (setup) => setups.push(setup) },
    writer,
    logger: silentLogger,
    prefetch: 8,
    attempts,
    backoff: { initialMs: retryMs, maxMs: retryMs * 2, factor: 1 },
    downBackoff: { initialMs: downMs, maxMs: downMs, factor: 1 },
    random: () => 0,
    ...extra,
  });
  const model = new FakeModel();
  for (const run of setups) await run(model as unknown as ChannelModel);
  const channel = model.channels[0];
  if (channel === undefined) throw new Error('no channel');
  /** The broker connected again: a new connection, the consumer subscribes on it (Broker.onConnect). */
  const reconnect = async (): Promise<{ model: FakeModel; channel: FakeChannel }> => {
    const next = new FakeModel();
    for (const run of setups) await run(next as unknown as ChannelModel);
    const fresh = next.channels[0];
    if (fresh === undefined) throw new Error('no channel');
    return { model: next, channel: fresh };
  };
  return { consumer, channel, model, reconnect };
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

  it('a failed write without later results of its check is tried again in the process; after the tries it goes back to the queue', async () => {
    const writer = new GatedWriter();
    const { consumer, channel } = await setup(writer, 2);
    const first = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    await until(() => writer.started.length === 1);
    writer.release('A1', new Error('engine failed'));
    await until(() => writer.started.length === 2);
    expect(writer.started).toEqual(['A1', 'A1']);
    writer.release('A1', new Error('engine failed'));
    await until(() => channel.nacked.length === 1);
    expect(channel.nacked).toEqual([{ message: first, requeue: true }]);
    expect(consumer.count('requeued')).toBe(1);
    expect(consumer.count('failed')).toBe(2);
    expect(consumer.paused).toBe(false);
  });

  it('a failed write with later results of its check waiting goes back to the queue at once: one check never holds the prefetch', async () => {
    const writer = new GatedWriter();
    const { consumer, channel } = await setup(writer, 100);
    const a1 = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    const a2 = deliver(channel, encodeAgentResult(result(CHECK_A, 2)));
    const b1 = deliver(channel, encodeAgentResult(result(CHECK_B, 1)));
    await until(() => writer.started.length === 2);
    writer.release('A1', new Error('engine failed'));
    await until(() => channel.nacked.length === 1);
    expect(channel.nacked).toEqual([{ message: a1, requeue: true }]);
    await until(() => writer.started.length === 3);
    expect(writer.started).toEqual(['A1', 'B1', 'A2']);
    writer.release('A2');
    writer.release('B1');
    await until(() => channel.acked.length === 2);
    expect(channel.acked).toEqual([a2, b1]);
    expect(consumer.count('requeued')).toBe(1);
    expect(consumer.count('failed')).toBe(1);
  });

  it('a result of the same check arriving while a failed write waits between tries cuts the wait short and sends it back', async () => {
    const writer = new GatedWriter();
    const setups: ((model: ChannelModel) => Promise<void>)[] = [];
    const consumer = new AgentResultConsumer({
      broker: { onConnect: (s) => setups.push(s) },
      writer,
      logger: silentLogger,
      attempts: 100,
      backoff: { initialMs: 60_000, maxMs: 60_000, factor: 1 },
      random: () => 0,
    });
    const model = new FakeModel();
    for (const run of setups) await run(model as unknown as ChannelModel);
    const channel = model.channels[0];
    if (channel === undefined) throw new Error('no channel');
    const a1 = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    await until(() => writer.started.length === 1);
    writer.release('A1', new Error('engine failed'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(channel.nacked).toEqual([]);
    const a2 = deliver(channel, encodeAgentResult(result(CHECK_A, 2)));
    await until(() => channel.nacked.length === 1);
    expect(channel.nacked).toEqual([{ message: a1, requeue: true }]);
    await until(() => writer.started.length === 2);
    writer.release('A2');
    await until(() => channel.acked.length === 1);
    expect(channel.acked).toEqual([a2]);
    expect(writer.started).toEqual(['A1', 'A2']);
    await consumer.stop(0);
  });

  it('the database unreachable: the consumer pauses, holds its messages unacknowledged without counting tries, and resumes after a write succeeds', async () => {
    const writer = new GatedWriter();
    const { consumer, channel } = await setup(writer, 2);
    const a1 = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    const b1 = deliver(channel, encodeAgentResult(result(CHECK_B, 1)));
    await until(() => writer.started.length === 2);
    writer.release('A1', new DbError('connection'));
    await until(() => consumer.paused && !channel.active);
    expect(channel.cancelled).toEqual(['tag1']);
    // far more tries than `attempts` (2), all of them while unreachable: a lost connection, a connection exception, a server shutdown
    for (let i = 0; i < 5; i += 1) {
      await until(() => writer.started.filter((key) => key === 'A1').length === i + 2);
      writer.release('A1', i % 2 === 0 ? new DbError('connection', { sqlState: '08006' }) : new DbError('connection', { sqlState: '57P01' }));
    }
    await until(() => writer.started.filter((key) => key === 'A1').length === 7);
    expect(channel.nacked).toEqual([]);
    expect(channel.acked).toEqual([]);
    expect(consumer.count('requeued')).toBe(0);
    expect(consumer.count('failed')).toBe(0);
    expect(consumer.count('unreachable')).toBe(6);
    expect(consumer.paused).toBe(true);
    // the database answers: the first write that succeeds resumes the subscription
    writer.release('B1');
    await until(() => !consumer.paused && channel.active);
    expect(channel.consumed).toEqual(['tag1', 'tag2']);
    writer.release('A1');
    await until(() => channel.acked.length === 2);
    expect(channel.acked).toEqual([b1, a1]);
    expect(consumer.count('paused')).toBe(1);
    expect(consumer.count('resumed')).toBe(1);
    // a new delivery is written as usual
    const a2 = deliver(channel, encodeAgentResult(result(CHECK_A, 2)));
    await until(() => writer.started.at(-1) === 'A2');
    writer.release('A2');
    await until(() => channel.acked.length === 3);
    expect(channel.acked[2]).toBe(a2);
  });

  it('tells a lost connection from other errors; a timeout without SQLSTATE is only a candidate for the probe (review N1)', () => {
    expect(isConnectionLost(new DbError('connection'))).toBe(true);
    expect(isConnectionLost(new DbError('connection', { sqlState: '08006' }))).toBe(true);
    expect(isConnectionLost(new DbError('connection', { sqlState: '57P01' }))).toBe(true);
    expect(isConnectionLost(new DbError('connection', { sqlState: '57P03' }))).toBe(true);
    // credentials, resources, other operator interventions: not certainly a lost connection
    expect(isConnectionLost(new DbError('connection', { sqlState: '28P01' }))).toBe(false);
    expect(isConnectionLost(new DbError('connection', { sqlState: '53300' }))).toBe(false);
    expect(isConnectionLost(new DbError('connection', { sqlState: '57000' }))).toBe(false);
    // a timeout may be a slow write against a live database
    expect(isConnectionLost(new DbError('timeout'))).toBe(false);
    expect(isTimeoutWithoutState(new DbError('timeout'))).toBe(true);
    expect(isTimeoutWithoutState(new DbError('timeout', { sqlState: '57014' }))).toBe(false);
    expect(isTimeoutWithoutState(new DbError('timeout', { sqlState: '55P03' }))).toBe(false);
    expect(isConnectionLost(new DbError('serialization_failure', { sqlState: '40001' }))).toBe(false);
    expect(isConnectionLost(new Error('connection'))).toBe(false);
  });

  it('a write slower than the scope timeout against a live database is an ordinary failure: no pause, the tries count (review N1)', async () => {
    const probes: string[] = [];
    const { consumer, channel } = await setup(
      {
        write: () => Promise.reject(new DbError('timeout')),
        answers: (orgId) => {
          probes.push(orgId);
          return Promise.resolve(true);
        },
      },
      2,
    );
    const a1 = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    await until(() => channel.nacked.length === 1);
    expect(channel.nacked).toEqual([{ message: a1, requeue: true }]);
    expect(probes).toEqual([ORG, ORG]);
    expect(consumer.count('failed')).toBe(2);
    expect(consumer.count('unreachable')).toBe(0);
    expect(consumer.count('paused')).toBe(0);
    expect(channel.active).toBe(true);
  });

  it('a timeout without SQLSTATE after which the database does not answer the probe holds the message and pauses (review N1)', async () => {
    let answers = false;
    let writes = 0;
    const { consumer, channel } = await setup(
      {
        write: () => {
          writes += 1;
          return answers ? Promise.resolve('written') : Promise.reject(new DbError('timeout'));
        },
        answers: () => Promise.resolve(answers),
      },
      2,
    );
    const a1 = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    await until(() => writes >= 5);
    expect(consumer.paused).toBe(true);
    expect(channel.active).toBe(false);
    expect(channel.nacked).toEqual([]);
    expect(consumer.count('failed')).toBe(0);
    answers = true;
    await until(() => channel.acked.length === 1);
    expect(channel.acked).toEqual([a1]);
    await until(() => !consumer.paused && channel.active);
  });

  it('one message is held at most maxHoldMs: then its failures are ordinary, it goes back to the queue and the consumer resumes (review N1, N2)', async () => {
    let writes = 0;
    const { consumer, channel } = await setup(
      {
        write: () => {
          writes += 1;
          return Promise.reject(new DbError('connection'));
        },
      },
      2,
      1,
      1,
      { maxHoldMs: 40 },
    );
    const a1 = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    await until(() => consumer.paused);
    await until(() => channel.nacked.length === 1);
    expect(channel.nacked).toEqual([{ message: a1, requeue: true }]);
    expect(consumer.count('unreachable')).toBeGreaterThan(1);
    expect(consumer.count('failed')).toBe(2);
    expect(writes).toBe(consumer.count('unreachable') + 2);
    // nothing is left to hold: the subscription is back
    await until(() => !consumer.paused && channel.active);
    expect(channel.consumed).toEqual(['tag1', 'tag2']);
  });

  it('paused, then ordinary failures up to the tries (a failover: read-only errors): the message is requeued and the consumer subscribes again (review N2)', async () => {
    const writer = new GatedWriter();
    const { consumer, channel } = await setup(writer, 2);
    const a1 = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    await until(() => writer.started.length === 1);
    writer.release('A1', new DbError('connection'));
    await until(() => consumer.paused && !channel.active);
    for (let i = 0; i < 2; i += 1) {
      await until(() => writer.started.length === i + 2);
      writer.release('A1', new DbError('unknown', { sqlState: '25006' }));
    }
    await until(() => channel.nacked.length === 1);
    expect(channel.nacked).toEqual([{ message: a1, requeue: true }]);
    await until(() => !consumer.paused && channel.active);
    expect(consumer.subscribed).toBe(true);
    expect(consumer.count('resumed')).toBe(1);
    // a new delivery is taken and written
    const a2 = deliver(channel, encodeAgentResult(result(CHECK_A, 2)));
    await until(() => writer.started.length === 4);
    writer.release('A2');
    await until(() => channel.acked.length === 1);
    expect(channel.acked).toEqual([a2]);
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

  it('stop: no new delivery is taken, a write in progress finishes within the grace, a message between tries goes back to the queue at once', async () => {
    const writer = new GatedWriter();
    const { consumer, channel } = await setup(writer, 100, 1, 60_000);
    const a = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    const b = deliver(channel, encodeAgentResult(result(CHECK_B, 1)));
    await until(() => writer.started.length === 2);
    writer.release('A1', new Error('engine failed'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const stopped = consumer.stop(5_000);
    await until(() => channel.cancelled.length === 1);
    // after the stop began, a delivery is not handled: it goes back to the queue
    const late = deliver(channel, encodeAgentResult(result(CHECK_B, 2)));
    writer.release('B1');
    await stopped;
    expect(channel.acked).toEqual([b]);
    expect(channel.nacked).toHaveLength(2);
    expect(channel.nacked).toContainEqual({ message: a, requeue: true });
    expect(channel.nacked).toContainEqual({ message: late, requeue: true });
    expect(writer.started).toEqual(['A1', 'B1']);
    expect(consumer.inFlight).toBe(0);
  });

  it('stop: deliveries waiting behind a write of their check go back to the queue at once, the write in progress is acknowledged', async () => {
    const writer = new GatedWriter();
    const { consumer, channel } = await setup(writer, 100);
    const a1 = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    const a2 = deliver(channel, encodeAgentResult(result(CHECK_A, 2)));
    const a3 = deliver(channel, encodeAgentResult(result(CHECK_A, 3)));
    await until(() => writer.started.length === 1);
    const stopped = consumer.stop(5_000);
    await until(() => channel.nacked.length === 2);
    // returned before the write in progress ended
    expect(channel.nacked).toEqual([
      { message: a2, requeue: true },
      { message: a3, requeue: true },
    ]);
    expect(channel.acked).toEqual([]);
    writer.release('A1');
    await stopped;
    expect(channel.acked).toEqual([a1]);
    expect(writer.started).toEqual(['A1']);
    expect(consumer.inFlight).toBe(0);
  });

  it('stop while the database is unreachable: the held messages go back to the queue at once', async () => {
    const writer = new GatedWriter();
    const { consumer, channel } = await setup(writer, 2, 60_000);
    const a1 = deliver(channel, encodeAgentResult(result(CHECK_A, 1)));
    await until(() => writer.started.length === 1);
    writer.release('A1', new DbError('connection'));
    await until(() => consumer.paused);
    await consumer.stop(5_000);
    expect(channel.nacked).toEqual([{ message: a1, requeue: true }]);
    expect(writer.started).toEqual(['A1']);
    expect(consumer.inFlight).toBe(0);
  });

  it('the broker reconnects before an old channel write fails with a lost connection: the new subscription is not paused and keeps consuming (T-318)', async () => {
    const writer = new GatedWriter();
    const { consumer, channel: old, reconnect } = await setup(writer, 2, 60_000);
    deliver(old, encodeAgentResult(result(CHECK_A, 1)));
    await until(() => writer.started.length === 1);
    // a network blip: the connection (and with it the channel) is lost, the broker is back first
    await old.close();
    const { channel: fresh } = await reconnect();
    expect(fresh.active).toBe(true);
    // then the database connection of the write in progress is lost as well
    writer.release('A1', new DbError('connection'));
    await until(() => consumer.inFlight === 0);
    expect(consumer.paused).toBe(false);
    expect(consumer.count('paused')).toBe(0);
    expect(fresh.cancelled).toEqual([]);
    expect(fresh.active).toBe(true);
    // the old delivery is left to the broker (it redelivers it), never tried again here
    expect(writer.started).toEqual(['A1']);
    expect(old.acked).toEqual([]);
    expect(old.nacked).toEqual([]);
    // the new subscription takes and writes deliveries as usual
    const b1 = deliver(fresh, encodeAgentResult(result(CHECK_B, 1)));
    await until(() => writer.started.length === 2);
    writer.release('B1');
    await until(() => fresh.acked.length === 1);
    expect(fresh.acked).toEqual([b1]);
    await consumer.stop(0);
  });

  it('a lost connection of a delivery of the new channel still pauses it after a reconnect, and its success resumes it (T-318)', async () => {
    const writer = new GatedWriter();
    const { consumer, channel: old, reconnect } = await setup(writer, 2);
    await old.close();
    const { channel: fresh } = await reconnect();
    const a1 = deliver(fresh, encodeAgentResult(result(CHECK_A, 1)));
    await until(() => writer.started.length === 1);
    writer.release('A1', new DbError('connection'));
    await until(() => consumer.paused && !fresh.active);
    await until(() => writer.started.length === 2);
    writer.release('A1');
    await until(() => fresh.acked.length === 1 && !consumer.paused && fresh.active);
    expect(fresh.acked).toEqual([a1]);
    await consumer.stop(0);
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
