// The handoff of agent results to the worker (T-215) on a stand-in broker: the message, and every way a publish fails.
import { EventEmitter } from 'node:events';
import type { ChannelModel } from 'amqplib';
import { parseAgentResult } from '@dozor/contracts/agents';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../app/logger.ts';
import {
  AGENT_RESULTS_QUEUE,
  BrokerResultSink,
  encodeWire,
  MAX_AGENT_RESULT_BYTES,
  PUBLISH_SEQ_HEADER,
  ResultHandoff,
  ResultsUnavailableError,
  toWire,
  wireId,
} from './handoff.ts';
import { INTERIM_AGENT_PARAMS } from './params.ts';
import { readResult, type ResultMessage } from './results.ts';

const AGENT = { agentId: '0190A5B0-0000-7000-8000-0000000000A1', orgId: '0190a5b0-0000-7000-8000-0000000000b1' };
const CHECK = '0190A5B0-0000-7000-8000-000000000001';
const ENV = '0190a5b0-0000-7000-8000-0000000000e1';
const NOW = Date.parse('2026-12-05T10:00:00Z');

const message = (payload: Record<string, unknown> | null, extra: Partial<ResultMessage> = {}): ResultMessage =>
  ({ type: 'result', check_id: CHECK, env_id: ENV, ok: false, latency_ms: 5.4, error: 'refused', payload, ...extra }) as ResultMessage;

type Confirm = 'ack' | 'nack' | 'never' | 'return';

class FakeChannel extends EventEmitter {
  readonly published: { exchange: string; key: string; body: Buffer; options: Record<string, unknown> }[] = [];
  confirm: Confirm = 'ack';
  /** publish() answers false: the socket buffer is full (amqplib still buffers the message). */
  full = false;
  closed = false;
  /** Callbacks without a confirm: amqplib fails them with 'channel closed' when the channel closes. */
  readonly waiting: ((error: Error | null) => void)[] = [];
  fail(): void {
    this.closed = true;
    for (const callback of this.waiting.splice(0)) callback(new Error('channel closed'));
  }
  publish(exchange: string, key: string, body: Buffer, options: Record<string, unknown>, callback: (error: Error | null) => void): boolean {
    if (this.closed) throw Object.assign(new Error('Channel closed'), { name: 'IllegalOperationError' });
    this.published.push({ exchange, key, body, options });
    const mode = this.confirm;
    if (mode === 'never') {
      this.waiting.push(callback);
      return true;
    }
    queueMicrotask(() => {
      if (mode === 'return') this.emit('return', { content: body, fields: {}, properties: { headers: options['headers'] } });
      callback(mode === 'nack' ? new Error('message nacked') : null);
    });
    return !this.full;
  }
}

class FakeModel extends EventEmitter {
  readonly channel = new FakeChannel();
  closed = false;
  createConfirmChannel = () => Promise.resolve(this.channel);
  close = () => {
    if (!this.closed) {
      this.closed = true;
      this.channel.fail();
      this.emit('close');
    }
    return Promise.resolve();
  };
}

async function until(condition: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function handoff(options: { failConnects?: number; confirmTimeoutMs?: number; logged?: string[]; maxInFlightBytes?: number } = {}) {
  const models: FakeModel[] = [];
  let failures = options.failConnects ?? 0;
  const urls: string[] = [];
  const instance = new ResultHandoff({
    url: 'amqp://user:secret-pass@127.0.0.1:5672/vhost',
    logger: createLogger((_level, line) => options.logged?.push(line)),
    backoff: { initialMs: 1, maxMs: 2, factor: 1 },
    random: () => 0,
    confirmTimeoutMs: options.confirmTimeoutMs ?? 1_000,
    ...(options.maxInFlightBytes === undefined ? {} : { maxInFlightBytes: options.maxInFlightBytes }),
    connect: (url) => {
      urls.push(url);
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(Object.assign(new Error('connect ECONNREFUSED secret-pass'), { code: 'ECONNREFUSED' }));
      }
      const model = new FakeModel();
      models.push(model);
      return Promise.resolve(model as unknown as ChannelModel);
    },
  });
  return { instance, models, urls };
}

/** A handoff whose first connect completes only when the test opens it (an API restart while the broker connection is being made). */
function gatedHandoff(options: { confirmTimeoutMs: number; maxInFlightBytes?: number; blockedAtConnect?: boolean }) {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const models: FakeModel[] = [];
  const instance = new ResultHandoff({
    url: 'amqp://127.0.0.1:5672/vhost',
    logger: createLogger(() => undefined),
    backoff: { initialMs: 1, maxMs: 2, factor: 1 },
    random: () => 0,
    confirmTimeoutMs: options.confirmTimeoutMs,
    ...(options.maxInFlightBytes === undefined ? {} : { maxInFlightBytes: options.maxInFlightBytes }),
    connect: async () => {
      await opened;
      const model = new FakeModel();
      if (options.blockedAtConnect === true) {
        // the broker blocks the connection before the channel is open (its listeners are attached by then)
        model.createConfirmChannel = () => {
          model.emit('blocked', 'low on memory');
          return Promise.resolve(model.channel);
        };
      }
      models.push(model);
      return model as unknown as ChannelModel;
    },
  });
  return { instance, models, open: () => open() };
}

/** The state of a promise after the pending callbacks ran. */
async function stateOf(promise: Promise<unknown>): Promise<'pending' | 'resolved' | 'rejected'> {
  let state: 'pending' | 'resolved' | 'rejected' = 'pending';
  promise.then(
    () => (state = 'resolved'),
    () => (state = 'rejected'),
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  return state;
}

/** Watches a publish from the call on (no rejection goes unhandled): 'pending', 'confirmed', or the code it failed with. */
function watch(promise: Promise<void>): () => string {
  let state = 'pending';
  promise.then(
    () => (state = 'confirmed'),
    (error: unknown) => (state = error instanceof ResultsUnavailableError ? error.code : 'other'),
  );
  return () => state;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('the message of a result', () => {
  it('carries the authenticated company and agent, lower-case ids, the read outcome, time and bounds', () => {
    const at = new Date(NOW - 1_000).toISOString();
    const msg = message({ v: 1, at, outcome: 'fail', details: { status: 503 } });
    const reading = readResult(msg, NOW, { maxSkewMs: INTERIM_AGENT_PARAMS.maxSkewMs, maxAgeMs: INTERIM_AGENT_PARAMS.maxResultAgeMs });
    if (!reading.ok) throw new Error('refused');
    const wire = toWire(AGENT, msg, reading.result, NOW, 2);
    expect(wire).toEqual({
      v: 1,
      org_id: AGENT.orgId,
      agent_id: AGENT.agentId.toLowerCase(),
      check_id: CHECK.toLowerCase(),
      env_id: ENV,
      at: NOW - 1_000,
      received_at: NOW,
      outcome: 'fail',
      latency_ms: 5,
      status: 503,
      error: 'refused',
      payload: { v: 1, at, outcome: 'fail', details: { status: 503 }, keys_dropped: 2 },
    });
    expect(wireId(wire)).toBe(`${AGENT.agentId.toLowerCase()}/${CHECK.toLowerCase()}/${ENV}/${NOW - 1_000}`);
    expect(JSON.parse(encodeWire(wire).toString('utf8'))).toEqual(wire);
  });

  it('stays within the bound of the worker with the largest payload and error the store keeps', () => {
    const msg = message({ outcome: 'fail', pad: '\u0001'.repeat(10_000) }, { error: '\ud800'.repeat(5_000) });
    const reading = readResult(msg, NOW, { maxSkewMs: 1, maxAgeMs: 1 });
    if (!reading.ok) throw new Error('refused');
    const body = encodeWire(toWire(AGENT, msg, reading.result, NOW, 0));
    expect(body.length).toBeLessThanOrEqual(MAX_AGENT_RESULT_BYTES);
    expect(parseAgentResult(JSON.parse(body.toString('utf8')))).not.toBeNull();
  });

  it('is the shared message of the contract, which the worker reads: every outcome, nulls, the largest error (T-318)', () => {
    const cases: ResultMessage[] = [
      message({ v: 1, at: new Date(NOW).toISOString(), outcome: 'ok' }, { ok: true, error: null, latency_ms: null }),
      message({ outcome: 'no_data', judges_target: false }),
      message(null, { error: '😀'.repeat(5_000) }),
    ];
    for (const msg of cases) {
      const reading = readResult(msg, NOW, { maxSkewMs: 60_000, maxAgeMs: 60_000 });
      if (!reading.ok) throw new Error('refused');
      const body = encodeWire(toWire(AGENT, msg, reading.result, NOW, 1));
      expect(parseAgentResult(JSON.parse(body.toString('utf8')))).toEqual(JSON.parse(body.toString('utf8')));
    }
  });
});

describe('the sink of a process with a broker', () => {
  it('refuses a result out of time without publishing; publishes the others with their run id and their size', async () => {
    const published: { body: Buffer; id: string; order: string | null | undefined }[] = [];
    const sink = new BrokerResultSink(
      {
        publish: (body, id, order) => {
          published.push({ body, id, order });
          return Promise.resolve();
        },
      },
      INTERIM_AGENT_PARAMS,
    );
    const old = new Date(Date.now() - INTERIM_AGENT_PARAMS.maxResultAgeMs - 60_000).toISOString();
    expect(await sink.submit(AGENT, message({ at: old }), Date.now(), 0)).toEqual({ outcome: 'too_old' });
    const ahead = new Date(Date.now() + INTERIM_AGENT_PARAMS.maxSkewMs + 60_000).toISOString();
    expect(await sink.submit(AGENT, message({ at: ahead }), Date.now(), 0)).toEqual({ outcome: 'at_in_future' });
    expect(published).toEqual([]);
    const submitted = await sink.submit(AGENT, message({ outcome: 'no_data', judges_target: false }), NOW, 0);
    expect(submitted.outcome).toBe('queued');
    await submitted.confirmed;
    expect(published).toHaveLength(1);
    expect(submitted).toMatchObject({ bytes: published[0]?.body.length });
    expect(JSON.parse(published[0]?.body.toString('utf8') ?? '')).toMatchObject({ outcome: 'no_data', at: NOW, payload: { at_by_server: true } });
    expect(published[0]?.id).toBe(`${AGENT.agentId.toLowerCase()}/${CHECK.toLowerCase()}/${ENV}/${NOW}`);
    // T-320: the order key is the authenticated agent (one connection per agent), lower-case as on the wire
    expect(published[0]?.order).toBe(`${AGENT.orgId}/${AGENT.agentId.toLowerCase()}`);
  });
});

describe('the handoff', () => {
  it('publishes persistent and mandatory to the queue through the default exchange, and resolves on the confirm', async () => {
    const { instance, models, urls } = handoff();
    instance.start();
    await until(() => instance.connected);
    await instance.publish(Buffer.from('{}'), 'id-1');
    const [sent] = models[0]?.channel.published ?? [];
    expect(sent).toMatchObject({ exchange: '', key: AGENT_RESULTS_QUEUE, options: { persistent: true, mandatory: true, messageId: 'id-1', headers: { [PUBLISH_SEQ_HEADER]: 1 } } });
    expect(urls[0]).toContain('heartbeat=');
    await instance.stop();
  });

  it.each([
    ['nacked (a full queue)', 'nack', 'nacked'],
    ['returned (no queue)', 'return', 'returned'],
    ['never confirmed', 'never', 'timeout'],
  ] as const)('a publish %s fails with ResultsUnavailableError', async (_name, mode, code) => {
    const { instance, models } = handoff({ confirmTimeoutMs: 20 });
    instance.start();
    await until(() => instance.connected);
    const channel = models[0]?.channel;
    if (channel === undefined) throw new Error('no channel');
    channel.confirm = mode;
    await expect(instance.publish(Buffer.from('{}'), 'id')).rejects.toMatchObject({ name: 'ResultsUnavailableError', code });
    // the next publish of the same connection is not affected
    channel.confirm = 'ack';
    await expect(instance.publish(Buffer.from('{}'), 'id')).resolves.toBeUndefined();
    await instance.stop();
  });

  it('not connected, lost before the confirm, or stopped: the publish fails; the connection comes back and publishes again', async () => {
    const logged: string[] = [];
    const { instance, models } = handoff({ failConnects: 2, logged });
    await expect(instance.publish(Buffer.from('{}'), 'id')).rejects.toBeInstanceOf(ResultsUnavailableError);
    instance.start();
    await until(() => instance.connected);
    expect(logged.filter((line) => line.includes('agents.results_connect_failed'))).toHaveLength(2);
    // never the URL, the password or the text of a broker error
    expect(logged.join('\n')).not.toContain('secret-pass');
    const first = models[0];
    if (first === undefined) throw new Error('no model');
    first.channel.confirm = 'never';
    const pending = instance.publish(Buffer.from('{}'), 'id');
    // the channel closes before the confirm: amqplib fails the callback with 'channel closed'
    const [sent] = first.channel.published;
    expect(sent).toBeDefined();
    await first.close();
    await expect(pending).rejects.toMatchObject({ code: 'channel_closed' });
    await expect(instance.publish(Buffer.from('{}'), 'id')).rejects.toMatchObject({ code: 'not_connected' });
    await until(() => instance.connected && models.length === 2);
    await expect(instance.publish(Buffer.from('{}'), 'id')).resolves.toBeUndefined();
    await instance.stop();
    expect(models[1]?.closed).toBe(true);
    await expect(instance.publish(Buffer.from('{}'), 'id')).rejects.toMatchObject({ code: 'stopped' });
  });

  it('after start, results wait for the first connect instead of failing at once, and are published in the order of the calls (T-318)', async () => {
    const { instance, models, open } = gatedHandoff({ confirmTimeoutMs: 5_000 });
    instance.start();
    const first = instance.publish(Buffer.from('{"n":1}'), 'id-1');
    const second = instance.publish(Buffer.from('{"n":2}'), 'id-2');
    expect(await stateOf(first)).toBe('pending');
    expect(instance.inFlightBytes).toBe(14);
    open();
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    // a later publish goes straight to the channel, after the waiting ones
    await instance.publish(Buffer.from('{"n":3}'), 'id-3');
    const published = models[0]?.channel.published ?? [];
    expect(published.map((p) => [p.options['messageId'], p.options['headers']])).toEqual([
      ['id-1', { [PUBLISH_SEQ_HEADER]: 1 }],
      ['id-2', { [PUBLISH_SEQ_HEADER]: 2 }],
      ['id-3', { [PUBLISH_SEQ_HEADER]: 3 }],
    ]);
    expect(instance.inFlightBytes).toBe(0);
    await instance.stop();
  });

  it('the wait for the first connect is bounded by the confirm timeout: then not_connected, its bytes released (T-318)', async () => {
    const { instance, open } = gatedHandoff({ confirmTimeoutMs: 40 });
    instance.start();
    const started = Date.now();
    const waiting = instance.publish(Buffer.from('{}'), 'id');
    expect(await stateOf(waiting)).toBe('pending');
    await expect(waiting).rejects.toMatchObject({ name: 'ResultsUnavailableError', code: 'not_connected' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
    expect(instance.inFlightBytes).toBe(0);
    open();
    await until(() => instance.connected);
    await instance.stop();
  });

  it('a waiter that times out fails those of its session queued after it, never the others: no r2, r1, r2 in the queue (T-320)', async () => {
    // Margins of 150 ms: the timers of Windows tick at about 15 ms.
    const { instance, models, open } = gatedHandoff({ confirmTimeoutMs: 300 });
    instance.start();
    const c0 = watch(instance.publish(Buffer.from('{"c":0}'), 'c0', 'agent-c'));
    const r1 = watch(instance.publish(Buffer.from('{"r":1}'), 'r1', 'agent-a'));
    await pause(150);
    const r2 = watch(instance.publish(Buffer.from('{"r":2}'), 'r2', 'agent-a'));
    const b1 = watch(instance.publish(Buffer.from('{"b":1}'), 'b1', 'agent-b'));
    const n1 = watch(instance.publish(Buffer.from('{"n":1}'), 'n1'));
    const r3 = watch(instance.publish(Buffer.from('{"r":3}'), 'r3', 'agent-a'));
    await until(() => r1() !== 'pending');
    // r1 failed (its session closes, the agent sends r1, r2, r3 again): r2 and r3 fail with it, 150 ms before their own timeout
    expect([r1(), r2(), r3()]).toEqual(['not_connected', 'not_connected', 'not_connected']);
    // c0 was queued before r1 and timed out on its own; b1 (another session) and n1 (no key) still wait
    expect([c0(), b1(), n1()]).toEqual(['not_connected', 'pending', 'pending']);
    expect(instance.inFlightBytes).toBe(14);
    open();
    await until(() => b1() !== 'pending' && n1() !== 'pending');
    expect([b1(), n1()]).toEqual(['confirmed', 'confirmed']);
    // never r2 or r3 after r1 failed
    expect(models[0]?.channel.published.map((p) => p.options['messageId'])).toEqual(['b1', 'n1']);
    expect(instance.inFlightBytes).toBe(0);
    await instance.stop();
  });

  it('a waiter without an order key that times out fails alone (T-320)', async () => {
    const { instance, models, open } = gatedHandoff({ confirmTimeoutMs: 300 });
    instance.start();
    const first = watch(instance.publish(Buffer.from('{}'), 'n1'));
    await pause(150);
    const second = watch(instance.publish(Buffer.from('{}'), 'n2'));
    await until(() => first() !== 'pending');
    expect([first(), second()]).toEqual(['not_connected', 'pending']);
    open();
    await until(() => second() !== 'pending');
    expect(second()).toBe('confirmed');
    expect(models[0]?.channel.published.map((p) => p.options['messageId'])).toEqual(['n2']);
    await instance.stop();
  });

  it('the sink keys the order of its publishes by the agent of the session (T-320)', async () => {
    const { instance, models, open } = gatedHandoff({ confirmTimeoutMs: 300 });
    instance.start();
    const sink = new BrokerResultSink(instance, INTERIM_AGENT_PARAMS);
    const other = { agentId: '0190a5b0-0000-7000-8000-0000000000a2', orgId: AGENT.orgId };
    const submit = async (agent: typeof AGENT, at: number): Promise<() => string> => {
      const submitted = await sink.submit(agent, message({ outcome: 'fail', at: new Date(at).toISOString() }), Date.now(), 0);
      if (submitted.outcome !== 'queued') throw new Error(submitted.outcome);
      return watch(submitted.confirmed);
    };
    const now = Date.now();
    const r1 = await submit(AGENT, now - 3_000);
    await pause(150);
    const r2 = await submit(AGENT, now - 2_000);
    const b1 = await submit(other, now - 1_000);
    await until(() => r1() !== 'pending');
    expect([r1(), r2(), b1()]).toEqual(['not_connected', 'not_connected', 'pending']);
    open();
    await until(() => b1() !== 'pending');
    expect(b1()).toBe('confirmed');
    expect(models[0]?.channel.published.map((p) => p.options['messageId'])).toEqual([
      `${other.agentId}/${CHECK.toLowerCase()}/${ENV}/${now - 1_000}`,
    ]);
    await instance.stop();
  });

  it('waiting results count toward the byte cap of the process, and stop fails them at once (T-318)', async () => {
    const { instance, open } = gatedHandoff({ confirmTimeoutMs: 60_000, maxInFlightBytes: 150 });
    instance.start();
    const body = Buffer.alloc(100, 0x20);
    const waiting = instance.publish(body, 'a');
    await expect(instance.publish(body, 'b')).rejects.toMatchObject({ code: 'overloaded' });
    expect(instance.inFlightBytes).toBe(100);
    open();
    const stopped = instance.stop();
    await expect(waiting).rejects.toMatchObject({ code: 'stopped' });
    expect(instance.inFlightBytes).toBe(0);
    await stopped;
    expect(instance.connected).toBe(false);
  });

  it('only the first connect is waited for: once connected, a lost connection fails a publish at once (T-318)', async () => {
    const { instance, models, open } = gatedHandoff({ confirmTimeoutMs: 60_000 });
    instance.start();
    open();
    await until(() => instance.connected);
    const model = models[0];
    if (model === undefined) throw new Error('no model');
    await model.close();
    expect(instance.connected).toBe(false);
    await expect(instance.publish(Buffer.from('{}'), 'id')).rejects.toMatchObject({ code: 'not_connected' });
    await instance.stop();
  });

  it('a connection blocked (resource alarm) at its first connect fails the waiting results with blocked, without writing them (T-318)', async () => {
    const { instance, models, open } = gatedHandoff({ confirmTimeoutMs: 60_000, blockedAtConnect: true });
    instance.start();
    const waiting = instance.publish(Buffer.from('{}'), 'id');
    open();
    await expect(waiting).rejects.toMatchObject({ code: 'blocked' });
    expect(instance.connected).toBe(true);
    expect(models[0]?.channel.published).toHaveLength(0);
    expect(instance.inFlightBytes).toBe(0);
    await instance.stop();
  });

  it('a publish on a channel that is closing fails at once and the connection is dropped for a reconnect', async () => {
    const { instance, models } = handoff();
    instance.start();
    await until(() => instance.connected);
    const first = models[0];
    if (first === undefined) throw new Error('no model');
    first.channel.closed = true;
    await expect(instance.publish(Buffer.from('{}'), 'id')).rejects.toMatchObject({ code: 'channel_closed' });
    expect(first.closed).toBe(true);
    await until(() => models.length === 2 && instance.connected);
    await instance.stop();
  });

  it('a blocked connection (resource alarm) fails a publish at once without writing; unblocked, it publishes again (review I1)', async () => {
    const { instance, models } = handoff();
    instance.start();
    await until(() => instance.connected);
    const model = models[0];
    if (model === undefined) throw new Error('no model');
    model.emit('blocked', 'low on memory');
    await expect(instance.publish(Buffer.from('{}'), 'id')).rejects.toMatchObject({ code: 'blocked' });
    expect(model.channel.published).toHaveLength(0);
    expect(instance.inFlightBytes).toBe(0);
    model.emit('unblocked');
    await expect(instance.publish(Buffer.from('{}'), 'id')).resolves.toBeUndefined();
    expect(model.channel.published).toHaveLength(1);
    await instance.stop();
  });

  it('a full socket buffer does not refuse the next publishes: a burst on a healthy broker is bounded by the byte cap only (review N3)', async () => {
    const { instance, models } = handoff();
    instance.start();
    await until(() => instance.connected);
    const channel = models[0]?.channel;
    if (channel === undefined) throw new Error('no channel');
    channel.full = true;
    const first = instance.publish(Buffer.from('{}'), 'id-1');
    const second = instance.publish(Buffer.from('{}'), 'id-2');
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    expect(channel.published.map((p) => p.options['messageId'])).toEqual(['id-1', 'id-2']);
    await instance.stop();
  });

  it('bytes written and not confirmed are capped for the process; they count past the confirm timeout until the channel settles them (review I1)', async () => {
    const { instance, models } = handoff({ confirmTimeoutMs: 20, maxInFlightBytes: 250 });
    instance.start();
    await until(() => instance.connected);
    const model = models[0];
    if (model === undefined) throw new Error('no model');
    model.channel.confirm = 'never';
    const body = Buffer.alloc(100, 0x20);
    const a = instance.publish(body, 'a');
    const b = instance.publish(body, 'b');
    await expect(instance.publish(body, 'c')).rejects.toMatchObject({ code: 'overloaded' });
    expect(model.channel.published).toHaveLength(2);
    // the sessions' confirm timeouts pass: the bytes are still in the socket, still counted
    await expect(a).rejects.toMatchObject({ code: 'timeout' });
    await expect(b).rejects.toMatchObject({ code: 'timeout' });
    expect(instance.inFlightBytes).toBe(200);
    await expect(instance.publish(body, 'd')).rejects.toMatchObject({ code: 'overloaded' });
    // the channel closes: amqplib fails the waiting callbacks, the bytes are released; the reconnect publishes again
    await model.close();
    expect(instance.inFlightBytes).toBe(0);
    await until(() => models.length === 2 && instance.connected);
    await expect(instance.publish(body, 'e')).resolves.toBeUndefined();
    expect(instance.inFlightBytes).toBe(0);
    await instance.stop();
  });
});
