// AgentCommands (T-253): the holder side (company check, cooldown per agent and check) and the way to the other processes.
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AgentTestOutcome, AgentTestRequest } from './check-test.ts';
import type { AskOutcome, CommandFanout, CommandHandler, RunNowRequest, TestAskOutcome, TestHandler, TestRelayRequest } from './command-relay.ts';
import { AgentCommands, MAX_COOLDOWN_ENTRIES, RUN_NOW_COOLDOWN_MS } from './commands.ts';
import { AgentRegistry, type LiveConnection, type RunNowOutcome } from './registry.ts';

const ORG = randomUUID();
const AGENT = randomUUID();
const CHECK = randomUUID();
const ENV = randomUUID();

const ANSWER = { ok: true, status: null, latency_ms: 3, phases: { dns: null, tcp: 3, tls: null, ttfb: null }, body_preview: null, assertions: [], error: null };
const TEST: AgentTestRequest = { kind: 'tcp', config: { host: '10.0.0.5', port: 5432 }, envId: ENV, baseUrl: null, timeoutMs: 1000 };

class FakeLive implements LiveConnection {
  readonly asked: string[] = [];
  readonly tested: AgentTestRequest[] = [];
  answer: RunNowOutcome = 'sent';
  testAnswer: AgentTestOutcome = { outcome: 'answer', answer: ANSWER };
  failure: Error | null = null;
  gate: Promise<void> | null = null;
  constructor(readonly agent: { readonly agentId: string; readonly orgId: string }) {}
  close(): void {}
  pressureChanged(): void {}
  async runNow(checkId: string): Promise<RunNowOutcome> {
    this.asked.push(checkId);
    if (this.gate !== null) await this.gate;
    if (this.failure !== null) throw this.failure;
    return this.answer;
  }
  test(request: AgentTestRequest): Promise<AgentTestOutcome> {
    this.tested.push(request);
    return Promise.resolve(this.testAnswer);
  }
}

/** A fan-out that answers what the test says and records what was asked. */
class StubFanout implements CommandFanout {
  readonly asked: RunNowRequest[] = [];
  readonly askedTests: TestRelayRequest[] = [];
  handler: CommandHandler | null = null;
  testHandler: TestHandler | null = null;
  testAnswer: TestAskOutcome = { outcome: 'no_reply' };
  started = 0;
  stopped = 0;
  constructor(private readonly answer: AskOutcome) {}
  serve(handler: CommandHandler): void {
    this.handler = handler;
  }
  serveTest(handler: TestHandler): void {
    this.testHandler = handler;
  }
  askTest(request: TestRelayRequest): Promise<TestAskOutcome> {
    this.askedTests.push(request);
    return Promise.resolve(this.testAnswer);
  }
  start(): void {
    this.started += 1;
  }
  stop(): Promise<void> {
    this.stopped += 1;
    return Promise.resolve();
  }
  ask(request: RunNowRequest): Promise<AskOutcome> {
    this.asked.push(request);
    return Promise.resolve(this.answer);
  }
}

function holder(clock: { now: number } = { now: 1_000_000 }, fanout: CommandFanout | null = null): { commands: AgentCommands; live: FakeLive; registry: AgentRegistry; clock: { now: number } } {
  const registry = new AgentRegistry();
  const live = new FakeLive({ agentId: AGENT, orgId: ORG });
  registry.add(AGENT, live);
  return { commands: new AgentCommands(registry, { relay: fanout, now: () => clock.now }), live, registry, clock };
}

describe('the holder: a live connection of this process', () => {
  it('asks only a connection of the same company; ids in any case', async () => {
    const { commands, live } = holder();
    expect(await commands.runNow(randomUUID(), AGENT, CHECK)).toBe('not_connected');
    expect(await commands.runNow(ORG, randomUUID(), CHECK)).toBe('not_connected');
    expect(live.asked).toEqual([]);
    expect(await commands.runNow(ORG.toUpperCase(), AGENT.toUpperCase(), CHECK.toUpperCase())).toBe('sent');
    expect(live.asked).toEqual([CHECK]);
  });

  it('passes the outcomes of the connection on', async () => {
    for (const answer of ['not_assigned', 'sync_too_large', 'busy', 'not_connected'] as const) {
      const { commands, live } = holder();
      live.answer = answer;
      expect(await commands.runNow(ORG, AGENT, CHECK)).toBe(answer);
    }
  });

  it('one run_now per agent and check per cooldown: refused inside it, allowed exactly at its end', async () => {
    const { commands, live, clock } = holder();
    expect(await commands.runNow(ORG, AGENT, CHECK)).toBe('sent');
    clock.now += RUN_NOW_COOLDOWN_MS - 1;
    expect(await commands.runNow(ORG, AGENT, CHECK)).toBe('rate_limited');
    // Another check of the same agent is not held back.
    expect(await commands.runNow(ORG, AGENT, randomUUID())).toBe('sent');
    clock.now += 1;
    expect(await commands.runNow(ORG, AGENT, CHECK)).toBe('sent');
    expect(live.asked.filter((id) => id === CHECK)).toHaveLength(2);
  });

  it('two requests at once: one is sent, the other refused (reserved before the first await)', async () => {
    const { commands, live } = holder();
    let open: () => void = () => undefined;
    live.gate = new Promise((resolve) => (open = resolve));
    const first = commands.runNow(ORG, AGENT, CHECK);
    const second = commands.runNow(ORG, AGENT, CHECK);
    open();
    expect(await Promise.all([first, second])).toEqual(['sent', 'rate_limited']);
    expect(live.asked).toHaveLength(1);
  });

  it('nothing sent gives the reservation back; a store failure too, and rejects', async () => {
    const { commands, live } = holder();
    live.answer = 'not_assigned';
    expect(await commands.runNow(ORG, AGENT, CHECK)).toBe('not_assigned');
    live.failure = new Error('database down');
    await expect(commands.runNow(ORG, AGENT, CHECK)).rejects.toThrow('database down');
    live.failure = null;
    live.answer = 'sent';
    expect(await commands.runNow(ORG, AGENT, CHECK)).toBe('sent');
  });

  it('keeps at most MAX_COOLDOWN_ENTRIES entries; expired ones go first', async () => {
    const { commands, registry, clock } = holder();
    const many = new FakeLive({ agentId: randomUUID(), orgId: ORG });
    registry.add(many.agent.agentId, many);
    for (let i = 0; i < MAX_COOLDOWN_ENTRIES + 5; i += 1) await commands.runNow(ORG, many.agent.agentId, randomUUID());
    expect(commands.cooldowns).toBe(MAX_COOLDOWN_ENTRIES);
    clock.now += RUN_NOW_COOLDOWN_MS;
    await commands.runNow(ORG, AGENT, CHECK);
    expect(commands.cooldowns).toBe(1);
  });

  it('the cooldown runs on a monotonic clock: a wall clock moved forward or back changes nothing (T-360)', async () => {
    const registry = new AgentRegistry();
    const live = new FakeLive({ agentId: AGENT, orgId: ORG });
    registry.add(AGENT, live);
    // The wall clock is replaced before the commands are built, so a clock taken from Date would be this one.
    const real = Date.now.bind(Date);
    const wall = { offset: 0 };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => real() + wall.offset);
    try {
      const commands = new AgentCommands(registry, { cooldownMs: 50 });
      expect(await commands.runNow(ORG, AGENT, CHECK)).toBe('sent');
      // An hour forward at once: the cooldown is not over.
      wall.offset = 3_600_000;
      expect(await commands.runNow(ORG, AGENT, CHECK)).toBe('rate_limited');
      // An hour back: the cooldown still ends after its 50 ms.
      wall.offset = -3_600_000;
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(await commands.runNow(ORG, AGENT, CHECK)).toBe('sent');
    } finally {
      spy.mockRestore();
    }
    expect(live.asked).toEqual([CHECK, CHECK]);
  });

  it('refuses a cooldown that is not a non-negative integer', () => {
    for (const cooldownMs of [-1, 1.5, Number.NaN]) expect(() => new AgentCommands(new AgentRegistry(), { cooldownMs })).toThrow(RangeError);
  });
});

describe('the other API processes', () => {
  it('without a relay: not_connected, as before T-253', async () => {
    const commands = new AgentCommands(new AgentRegistry());
    expect(await commands.runNow(ORG, AGENT, CHECK)).toBe('not_connected');
  });

  it('not held here: asked through the relay with lower-case ids; its answer is the answer', async () => {
    for (const answer of ['sent', 'not_connected', 'not_assigned', 'sync_too_large', 'busy', 'rate_limited', 'unreachable'] as const) {
      const fanout = new StubFanout(answer);
      const commands = new AgentCommands(new AgentRegistry(), { relay: fanout });
      expect(await commands.runNow(ORG.toUpperCase(), AGENT.toUpperCase(), CHECK.toUpperCase())).toBe(answer);
      expect(fanout.asked).toEqual([{ orgId: ORG, agentId: AGENT, checkId: CHECK }]);
    }
  });

  it('a holder that failed is unreachable for the asking process', async () => {
    const commands = new AgentCommands(new AgentRegistry(), { relay: new StubFanout('failed') });
    expect(await commands.runNow(ORG, AGENT, CHECK)).toBe('unreachable');
  });

  it('held here: the relay is not asked; another company is never sent to the relay as held', async () => {
    const fanout = new StubFanout('sent');
    const { commands } = holder(undefined, fanout);
    expect(await commands.runNow(ORG, AGENT, CHECK)).toBe('sent');
    expect(fanout.asked).toEqual([]);
  });

  it('requests of other processes run on the local connection with the same company check and cooldown', async () => {
    const fanout = new StubFanout('not_connected');
    const { live } = holder(undefined, fanout);
    const serve = fanout.handler;
    expect(serve).not.toBeNull();
    if (serve === null) return;
    expect(await serve({ orgId: randomUUID(), agentId: AGENT, checkId: CHECK }, new AbortController().signal)).toBe('not_connected');
    expect(await serve({ orgId: ORG, agentId: AGENT, checkId: CHECK }, new AbortController().signal)).toBe('sent');
    expect(await serve({ orgId: ORG, agentId: AGENT, checkId: CHECK }, new AbortController().signal)).toBe('rate_limited');
    expect(live.asked).toEqual([CHECK]);
  });

  it('a request past its deadline is skipped: nothing is sent and no cooldown is reserved (T-360)', async () => {
    const fanout = new StubFanout('not_connected');
    const { live, commands } = holder(undefined, fanout);
    const serve = fanout.handler;
    expect(serve).not.toBeNull();
    if (serve === null) return;
    const request = { orgId: ORG, agentId: AGENT, checkId: CHECK };
    expect(await serve(request, AbortSignal.abort())).toBe('not_connected');
    expect(live.asked).toEqual([]);
    expect(commands.cooldowns).toBe(0);
    // The next request in time is sent, not refused by a cooldown the skipped one would have reserved.
    expect(await serve(request, new AbortController().signal)).toBe('sent');
    expect(live.asked).toEqual([CHECK]);
  });

  it('the relay starts with the module and stops at shutdown', async () => {
    const fanout = new StubFanout('sent');
    const commands = new AgentCommands(new AgentRegistry(), { relay: fanout });
    commands.onModuleInit();
    await commands.onApplicationShutdown();
    expect([fanout.started, fanout.stopped]).toEqual([1, 1]);
  });
});

describe('tests of drafts through an agent (T-410)', () => {
  it('held here: the connection of the same company runs it; another company is never asked', async () => {
    const fanout = new StubFanout('sent');
    const { commands, live } = holder(undefined, fanout);
    expect(await commands.test(ORG.toUpperCase(), AGENT.toUpperCase(), TEST)).toEqual({ outcome: 'answer', answer: ANSWER });
    expect(live.tested).toEqual([TEST]);
    expect(fanout.askedTests).toEqual([]);
    // another company's request for this agent: not held here for it, so asked of the others (whose holders check the company too)
    expect(await commands.test(randomUUID(), AGENT, TEST)).toEqual({ outcome: 'no_reply' });
    expect(live.tested).toHaveLength(1);
  });

  it('the outcomes of the connection are passed on; not connected without a relay is unreachable', async () => {
    for (const outcome of ['busy', 'timeout', 'invalid'] as const) {
      const { commands, live } = holder();
      live.testAnswer = { outcome };
      expect(await commands.test(ORG, AGENT, TEST)).toEqual({ outcome });
    }
    expect(await new AgentCommands(new AgentRegistry()).test(ORG, AGENT, TEST)).toEqual({ outcome: 'unreachable' });
  });

  it('not held here: asked through the relay with lower-case ids; an aborted request is not asked', async () => {
    const fanout = new StubFanout('sent');
    fanout.testAnswer = { outcome: 'answer', answer: ANSWER };
    const commands = new AgentCommands(new AgentRegistry(), { relay: fanout });
    expect(await commands.test(ORG.toUpperCase(), AGENT.toUpperCase(), TEST)).toEqual({ outcome: 'answer', answer: ANSWER });
    expect(fanout.askedTests).toEqual([{ orgId: ORG, agentId: AGENT, test: TEST }]);
    expect(await commands.test(ORG, AGENT, TEST, AbortSignal.abort())).toEqual({ outcome: 'timeout' });
    expect(fanout.askedTests).toHaveLength(1);
  });

  it('requests of other processes run only on a local connection of the company they name', async () => {
    const fanout = new StubFanout('not_connected');
    const { live } = holder(undefined, fanout);
    const serve = fanout.testHandler;
    expect(serve).not.toBeNull();
    if (serve === null) return;
    expect(await serve({ orgId: randomUUID(), agentId: AGENT, test: TEST }, new AbortController().signal)).toEqual({ outcome: 'not_connected' });
    expect(await serve({ orgId: ORG, agentId: randomUUID(), test: TEST }, new AbortController().signal)).toEqual({ outcome: 'not_connected' });
    expect(await serve({ orgId: ORG, agentId: AGENT, test: TEST }, AbortSignal.abort())).toEqual({ outcome: 'not_connected' });
    expect(live.tested).toEqual([]);
    expect(await serve({ orgId: ORG, agentId: AGENT, test: TEST }, new AbortController().signal)).toEqual({ outcome: 'answer', answer: ANSWER });
    expect(live.tested).toEqual([TEST]);
  });
});

describe('commandSettings (module.ts)', () => {
  it('the option as given, else AMQP_URL, else none; a URL that is not amqp is refused', async () => {
    const { commandSettings } = await import('./module.ts');
    expect(commandSettings(null, { AMQP_URL: 'amqp://x' })).toBeNull();
    expect(commandSettings({ url: 'amqp://given' }, { AMQP_URL: 'amqp://x' })).toEqual({ url: 'amqp://given' });
    expect(commandSettings(undefined, { AMQP_URL: 'amqps://broker/vhost' })).toEqual({ url: 'amqps://broker/vhost' });
    expect(commandSettings(undefined, {})).toBeNull();
    expect(commandSettings(undefined, { AMQP_URL: '' })).toBeNull();
    expect(() => commandSettings(undefined, { AMQP_URL: 'http://broker' })).toThrow(/amqp/);
  });
});
