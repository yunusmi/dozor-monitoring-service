// One agent connection with a stand-in socket and store: order, acknowledgement after storage, refusals, silence, offline judgement.
import { EventEmitter } from 'node:events';
import { getHeapStatistics } from 'node:v8';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../app/logger.ts';
import { INTERIM_AGENT_PARAMS } from './params.ts';
import { AGENT_TEST_WAIT_GRACE_MS, type AgentTestRequest, MAX_TESTS_WAITING } from './check-test.ts';
import type { CommandFanout, CommandHandler } from './command-relay.ts';
import { AgentCommands } from './commands.ts';
import { defineAgentGateway } from './gateway.ts';
import { AGENT_CLOSE, AgentRegistry, limitsForHeap, maxConnectionsForHeap } from './registry.ts';
import { BYTE_BURST, FRAME_BURST, MAX_PAUSE_MS } from './budget.ts';
import {
  AgentSession,
  MAX_PENDING,
  MAX_PENDING_BYTES,
  MAX_RUN_NOW_WAITING,
  PAUSE_BYTES,
  RESUME_BYTES,
  type AgentSocket,
  type SessionStore,
} from './session.ts';
import type { BuiltSync, DiscoveryOutcome, WriteOutcome } from './store.ts';
import type { Discovery } from './discoveries.ts';
import { ResultsUnavailableError, type ResultSink, type Submitted } from './handoff.ts';
import { MAX_UNCONFIRMED, MAX_UNCONFIRMED_BYTES } from './session.ts';

const AGENT = { agentId: '0190a5b0-0000-7000-8000-0000000000a1', orgId: '0190a5b0-0000-7000-8000-0000000000b1' };
const CHECK = '0190a5b0-0000-7000-8000-000000000001';
const ENV = '0190a5b0-0000-7000-8000-0000000000e1';

class FakeSocket extends EventEmitter implements AgentSocket {
  readyState = 1;
  readonly sent: string[] = [];
  constructor(readonly log: string[] = []) {
    super();
  }
  closedWith: number | null = null;
  terminated = false;
  pauses = 0;
  resumes = 0;
  pause(): void {
    this.pauses += 1;
    this.calls.push('pause');
  }
  resume(): void {
    this.resumes += 1;
    this.calls.push('resume');
  }
  /** pause / resume / close / terminate in order. */
  readonly calls: string[] = [];
  send(data: string): void {
    this.sent.push(data);
    this.log.push('sync');
  }
  pong(data: Buffer): void {
    this.log.push(`pong ${data.toString('hex')}`);
  }
  close(code: number): void {
    this.calls.push(`close ${code}`);
    this.closedWith = code;
    this.readyState = 3;
    this.emit('close');
  }
  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
    this.emit('close');
  }
}

const SYNC: BuiltSync = { message: { type: 'config.sync', checks: [], secrets_needed: [] }, skipped: 0 };

function fakeStore(log: string[], overrides: Partial<SessionStore> = {}): SessionStore {
  return {
    connected: () => Promise.resolve({ wasOffline: true, closed: 1, lastSeenAt: 5_000 }),
    seen: () => Promise.resolve({ outcome: 'seen' as const, lastSeenAt: 5_000 }),
    configSync: () => Promise.resolve(SYNC),
    writeResult: async (_agent, message): Promise<WriteOutcome> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const n = message.payload?.['n'];
      log.push(`stored ${typeof n === 'number' ? n : ''}`);
      return 'written';
    },
    markOffline: () => Promise.resolve({ opened: 1, noData: 2, skipped: false, lastSeenAt: 0, retryInMs: null, judgedAt: 7_000 }),
    writeDiscoveries: async (_agent, items, connectedAt): Promise<DiscoveryOutcome> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      log.push(`discovered ${items.length} @${connectedAt}`);
      return 'written';
    },
    suggestTrafficDeps: () => Promise.resolve({ written: 0, more: false }),
    ...overrides,
  };
}

const resultFrame = (n: number): Buffer =>
  Buffer.from(JSON.stringify({ type: 'result', check_id: CHECK, env_id: ENV, ok: false, latency_ms: 1, error: 'x', payload: { n, outcome: 'fail' } }));

function start(store: SessionStore, now: () => number = Date.now, registry = new AgentRegistry(), log: string[] = [], logged: string[] = [], agent = AGENT) {
  const socket = new FakeSocket(log);
  const statuses: string[] = [];
  const times: [string, number][] = [];
  const session = new AgentSession(socket, agent, '10.0.0.1', {
    store,
    registry,
    logger: createLogger((_level, line) => logged.push(line)),
    params: INTERIM_AGENT_PARAMS,
    now,
    onStatus: (_agent, status, at) => {
      statuses.push(status);
      times.push([status, at]);
    },
  });
  session.start();
  return { socket, session, statuses, times, registry };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('an agent connection', () => {
  it('starts with online and config.sync, and acknowledges results with the pong only after they are stored, in order', async () => {
    const log: string[] = [];
    const { socket, session, statuses } = start(fakeStore(log), Date.now, new AgentRegistry(), log);
    socket.emit('message', resultFrame(1), false);
    socket.emit('message', resultFrame(2), false);
    socket.emit('ping', Buffer.from([0, 0, 0, 1]));
    socket.emit('message', resultFrame(3), false);
    await session.idle();
    expect(socket.sent.map((text) => JSON.parse(text) as { type: string }).map((m) => m.type)).toEqual(['config.sync']);
    // the pong of the ping is sent after results 1 and 2 are stored, before 3
    expect(log).toEqual(['sync', 'stored 1', 'stored 2', 'pong 00000001', 'stored 3']);
    expect(statuses).toEqual(['online']);
    expect(session.counts.get('written')).toBe(3);
  });

  it('a result that cannot be stored ends the connection with 1011 and its ping is never answered', async () => {
    const log: string[] = [];
    const { socket, session } = start(fakeStore(log, { writeResult: () => Promise.reject(new Error('database down')) }));
    socket.emit('message', resultFrame(1), false);
    socket.emit('ping', Buffer.from([0, 0, 0, 2]));
    await session.idle();
    expect(socket.closedWith).toBe(AGENT_CLOSE.serverError);
    expect(socket.log.filter((entry) => entry.startsWith('pong'))).toEqual([]);
  });

  it('a message that does not pass the protocol ends the connection (1008); nothing of it is stored', async () => {
    const log: string[] = [];
    const { socket, session } = start(fakeStore(log));
    socket.emit('message', Buffer.from('{"type":"result","__proto__":1'), false);
    socket.emit('message', resultFrame(1), false);
    await session.idle();
    expect(socket.closedWith).toBe(AGENT_CLOSE.policy);
    expect(log).toEqual([]);
    expect(session.counts.get('refused')).toBe(1);
  });

  it('too many messages waiting closes with 1013', () => {
    const log: string[] = [];
    const { socket, session } = start(fakeStore(log, { writeResult: () => new Promise<WriteOutcome>(() => undefined) }));
    for (let i = 0; i <= MAX_PENDING + 1; i += 1) socket.emit('message', resultFrame(i), false);
    expect(socket.closedWith).toBe(AGENT_CLOSE.tryLater);
    void session;
  });

  it('a removed agent (gone at the connection) is closed with 4401', async () => {
    const { socket, session } = start(fakeStore([], { connected: () => Promise.resolve(null) }));
    await session.idle();
    expect(socket.closedWith).toBe(AGENT_CLOSE.removed);
  });

  it('silence for 60 s drops the connection; after the threshold the agent is judged offline once, by the store', async () => {
    vi.useFakeTimers();
    let clock = 1_000_000;
    const markOffline = vi.fn(() => Promise.resolve({ opened: 1, noData: 0, skipped: false, lastSeenAt: 0, retryInMs: null, judgedAt: 7_000 }));
    const { socket, statuses, registry } = start(fakeStore([], { markOffline }), () => clock);
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.has(AGENT.agentId)).toBe(true);
    clock += 59_999;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(socket.terminated).toBe(false);
    clock += 1;
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.terminated).toBe(true);
    expect(registry.has(AGENT.agentId)).toBe(false);
    expect(markOffline).not.toHaveBeenCalled();
    clock += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(markOffline).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(['online', 'offline']);
  });

  it('the agent.status times are the database times the store returned, never the clock of this process (T-287)', async () => {
    vi.useFakeTimers();
    // the process clock is far from the database clock on purpose
    let clock = 1_000_000;
    const markOffline = vi.fn(() => Promise.resolve({ opened: 1, noData: 0, skipped: false, lastSeenAt: 5_000, retryInMs: null, judgedAt: 66_123 }));
    const seen = vi.fn(() => Promise.resolve({ outcome: 'back_online' as const, lastSeenAt: 9_000 }));
    const { socket, session, times } = start(fakeStore([], { markOffline, seen, connected: () => Promise.resolve({ wasOffline: true, closed: 0, lastSeenAt: 5_000 }) }), () => clock);
    await vi.advanceTimersByTimeAsync(0);
    // a frame that finds the agent judged offline by another process meanwhile: back online at the time the store wrote
    clock += 20_000;
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat' })), false);
    await session.idle();
    clock += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.terminated).toBe(true);
    clock += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(markOffline).toHaveBeenCalledTimes(1);
    expect(times).toEqual([
      ['online', 5_000],
      ['online', 9_000],
      ['offline', 66_123],
    ]);
  });

  it('a second connection of the same agent replaces the first (4409)', () => {
    const registry = new AgentRegistry();
    const first = start(fakeStore([]), Date.now, registry);
    const second = start(fakeStore([]), Date.now, registry);
    expect(first.socket.closedWith).toBe(AGENT_CLOSE.replaced);
    expect(second.socket.closedWith).toBeNull();
    registry.disconnect(AGENT.agentId, 'removed');
    expect(second.socket.closedWith).toBe(AGENT_CLOSE.removed);
    registry.stop();
  });

  it('a backlog of large frames pauses the socket above 8 MiB and resumes it below 4 MiB', async () => {
    const release: (() => void)[] = [];
    const store = fakeStore([], { writeResult: () => new Promise<WriteOutcome>((resolve) => release.push(() => resolve('written'))) });
    const { socket, session } = start(store);
    // frames of about 500 KiB (within the 512 KiB of the protocol), all waiting for the store
    const big = (n: number): Buffer =>
      Buffer.from(JSON.stringify({ type: 'result', check_id: CHECK, env_id: ENV, ok: false, latency_ms: 1, error: 'x', payload: { n, pad: 'p'.repeat(15_000), more: Array.from({ length: 30 }, () => 'q'.repeat(15_000)) } }));
    const size = big(0).length;
    expect(size).toBeLessThanOrEqual(512 * 1024);
    let sent = 0;
    while (session.backlogBytes <= PAUSE_BYTES) {
      socket.emit('message', big(sent), false);
      sent += 1;
    }
    expect(socket.pauses).toBe(1);
    expect(session.isPaused).toBe(true);
    expect(socket.closedWith).toBeNull();
    // the store catches up: below 4 MiB the socket reads again, once
    await new Promise((r) => setTimeout(r, 0));
    while (session.backlogBytes >= RESUME_BYTES) {
      const next = release.shift();
      if (next === undefined) {
        await new Promise((r) => setTimeout(r, 1));
        continue;
      }
      next();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(socket.resumes).toBe(1);
    expect(session.isPaused).toBe(false);
    expect(socket.closedWith).toBeNull();
  });

  it('an agent that ignores the pause is closed with 1013 at the hard cap of waiting bytes', () => {
    const store = fakeStore([], { writeResult: () => new Promise<WriteOutcome>(() => undefined) });
    const { socket, session } = start(store);
    const big = Buffer.from(JSON.stringify({ type: 'result', check_id: CHECK, env_id: ENV, ok: false, latency_ms: 1, error: 'x', payload: { pad: Array.from({ length: 31 }, () => 'q'.repeat(15_000)) } }));
    for (let i = 0; i < 100 && socket.closedWith === null; i += 1) socket.emit('message', big, false);
    expect(socket.closedWith).toBe(AGENT_CLOSE.tryLater);
    expect(session.backlogBytes).toBeLessThanOrEqual(MAX_PENDING_BYTES);
  });

  it('a heartbeat that finds the agent offline (judged by another process) reports it online again', async () => {
    let clock = 1_000_000;
    const { socket, session, statuses } = start(fakeStore([], { connected: () => Promise.resolve({ wasOffline: false, closed: 0, lastSeenAt: 5_000 }), seen: () => Promise.resolve({ outcome: 'back_online' as const, lastSeenAt: 5_000 }) }), () => clock);
    await session.idle();
    clock += 20_000;
    socket.emit('message', Buffer.from('{"type":"heartbeat"}'), false);
    await session.idle();
    expect(statuses).toEqual(['online']);
    socket.close(1000);
  });

  it('dropped results are logged as counts, once per interval', async () => {
    let clock = 1_000_000;
    const logged: string[] = [];
    const { socket, session } = start(fakeStore([], { writeResult: () => Promise.resolve('not_assigned' as const) }), () => clock, new AgentRegistry(), [], logged);
    for (let i = 0; i < 50; i += 1) socket.emit('message', resultFrame(i), false);
    await session.idle();
    clock += 61_000;
    socket.emit('message', resultFrame(99), false);
    await session.idle();
    const drops = logged.filter((line) => line.includes('agents.results_dropped'));
    expect(drops).toHaveLength(2);
    expect(drops[0]).toContain('"not_assigned":1');
    expect(drops[1]).toContain('"not_assigned":50');
  });

  it('a skipped judgement whose stored time is the own write of the session is judged again after the delay the database named, whatever the clock of the process says', async () => {
    vi.useFakeTimers();
    // The database clock is an hour behind this process, and the write came 7 s after the last frame: no comparison of the two clocks.
    let clock = 1_000_000;
    const dbWrite = clock - 3_600_000 + 7_000;
    const replies = [
      { opened: 0, noData: 0, skipped: true, lastSeenAt: dbWrite, retryInMs: 6_000, judgedAt: null },
      { opened: 1, noData: 0, skipped: false, lastSeenAt: dbWrite, retryInMs: null, judgedAt: 7_000 },
    ];
    const markOffline = vi.fn(() => Promise.resolve(replies.shift() ?? { opened: 0, noData: 0, skipped: true, lastSeenAt: null, retryInMs: null, judgedAt: null }));
    const { socket, statuses } = start(
      fakeStore([], { markOffline, connected: () => Promise.resolve({ wasOffline: false, closed: 0, lastSeenAt: dbWrite }) }),
      () => clock,
    );
    await vi.advanceTimersByTimeAsync(0);
    socket.close(1000);
    clock += 61_000;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(markOffline).toHaveBeenCalledTimes(1);
    // retryInMs 6 s + 1 s
    clock += 6_999;
    await vi.advanceTimersByTimeAsync(6_999);
    expect(markOffline).toHaveBeenCalledTimes(1);
    clock += 1;
    await vi.advanceTimersByTimeAsync(1);
    expect(markOffline).toHaveBeenCalledTimes(2);
    expect(statuses).toEqual(['offline']);
  });

  it('a skipped judgement whose stored time is later than anything this session stored belongs to another connection: not judged again here', async () => {
    vi.useFakeTimers();
    let clock = 1_000_000;
    const markOffline = vi.fn(() => Promise.resolve({ opened: 0, noData: 0, skipped: true, lastSeenAt: 6_000, retryInMs: 50_000, judgedAt: null }));
    const { socket } = start(fakeStore([], { markOffline }), () => clock);
    await vi.advanceTimersByTimeAsync(0);
    socket.close(1000);
    clock += 61_000;
    await vi.advanceTimersByTimeAsync(61_000);
    clock += 120_000;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(markOffline).toHaveBeenCalledTimes(1);
  });
});

const HEARTBEAT = Buffer.from('{"type":"heartbeat"}');
const MIB = 1024 * 1024;
/** A result frame of about 465 KiB (within the 512 KiB of the protocol). */
const bigFrame = (n = 0): Buffer =>
  Buffer.from(JSON.stringify({ type: 'result', check_id: CHECK, env_id: ENV, ok: false, latency_ms: 1, error: 'x', payload: { n, pad: Array.from({ length: 31 }, () => 'q'.repeat(15_000)) } }));
const OTHER = { agentId: '0190a5b0-0000-7000-8000-0000000000a2', orgId: AGENT.orgId };
const THIRD = { agentId: '0190a5b0-0000-7000-8000-0000000000a3', orgId: AGENT.orgId };

/** Emits frames until the socket is paused (or closed), letting the session handle them every 500; the number emitted. */
async function untilPaused(socket: FakeSocket, session: AgentSession, frame: Buffer, max = 100_000): Promise<number> {
  let n = 0;
  while (!session.isPaused && socket.closedWith === null && n < max) {
    socket.emit('message', frame, false);
    n += 1;
    if (n % 500 === 0) await session.idle();
  }
  await session.idle();
  return n;
}

describe('the budget over time (T-070 review 2 m1, T-218 review 1)', () => {
  it('an agent ahead of its rate is paused, not closed, only after its burst; each pause ends within MAX_PAUSE_MS', async () => {
    vi.useFakeTimers();
    const { socket, session } = start(fakeStore([]));
    await vi.advanceTimersByTimeAsync(0);
    // the burst: ceil(FRAME_BURST) frames, the frame that goes below zero is still read and pauses
    expect(await untilPaused(socket, session, HEARTBEAT)).toBe(Math.ceil(FRAME_BURST));
    expect(session.isPaused).toBe(true);
    // a peer that keeps to the pause is metered, never closed: each pause ends within MAX_PAUSE_MS
    for (let round = 0; round < 6; round += 1) {
      await vi.advanceTimersByTimeAsync(MAX_PAUSE_MS);
      expect(session.isPaused).toBe(false);
      expect(await untilPaused(socket, session, HEARTBEAT)).toBeGreaterThan(0);
      expect(socket.closedWith).toBeNull();
    }
  });

  it('a peer that does not stop while paused is closed with 1013 at a debt of a whole burst; the paused socket is resumed before the close (m2)', async () => {
    vi.useFakeTimers();
    const { socket, session } = start(fakeStore([]));
    await vi.advanceTimersByTimeAsync(0);
    let frames = 0;
    while (socket.closedWith === null && frames < 100_000) {
      socket.emit('message', HEARTBEAT, false);
      frames += 1;
      // let the chain run now and then, so only the budget (never MAX_PENDING) is reached
      if (frames % 500 === 0) await session.idle();
    }
    expect(socket.closedWith).toBe(AGENT_CLOSE.tryLater);
    expect(frames).toBe(Math.floor(2 * FRAME_BURST) + 1);
    expect(socket.calls).toEqual(['pause', 'resume', `close ${AGENT_CLOSE.tryLater}`]);
  });

  it('bytes count too: large frames pause after the byte burst; the pause of the deepest byte debt is still within MAX_PAUSE_MS', async () => {
    vi.useFakeTimers();
    const { socket, session } = start(fakeStore([], { writeResult: () => Promise.resolve('written' as const) }));
    const big = bigFrame();
    let frames = 0;
    while (!session.isPaused && frames < 1000) {
      socket.emit('message', big, false);
      frames += 1;
      await session.idle();
    }
    expect(frames).toBe(Math.floor(BYTE_BURST / big.length) + 1);
    // deeper, just short of the hard cap
    while ((frames + 2) * big.length < 2 * BYTE_BURST) {
      socket.emit('message', big, false);
      frames += 1;
      await session.idle();
    }
    expect(socket.closedWith).toBeNull();
    // the first pause was set for the first, shallow debt: over after 500 ms; the next frame pauses for the deep debt, long but capped
    await vi.advanceTimersByTimeAsync(500);
    expect(session.isPaused).toBe(false);
    socket.emit('message', HEARTBEAT, false);
    expect(session.isPaused).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(session.isPaused).toBe(true);
    await vi.advanceTimersByTimeAsync(MAX_PAUSE_MS - 5_000);
    expect(session.isPaused).toBe(false);
    expect(socket.closedWith).toBeNull();
  });

  it('the budget is the agent\'s, not the connection\'s: a reconnect does not start with a fresh one', async () => {
    vi.useFakeTimers();
    const registry = new AgentRegistry();
    const first = start(fakeStore([]), Date.now, registry);
    await vi.advanceTimersByTimeAsync(0);
    expect(await untilPaused(first.socket, first.session, HEARTBEAT)).toBe(Math.ceil(FRAME_BURST));
    first.socket.close(1000);
    const second = start(fakeStore([]), Date.now, registry);
    await vi.advanceTimersByTimeAsync(0);
    expect(await untilPaused(second.socket, second.session, HEARTBEAT)).toBe(1);
    // another agent has its own budget
    const other = start(fakeStore([]), Date.now, registry, [], [], OTHER);
    expect(await untilPaused(other.socket, other.session, HEARTBEAT, 100)).toBe(100);
    expect(other.session.isPaused).toBe(false);
  });

  it('silence counts while paused: a dead agent behind a paused socket is dropped at lostAfterMs, and the store is written only for real frames', async () => {
    vi.useFakeTimers();
    const seenAt: number[] = [];
    const markOffline = vi.fn(() => Promise.resolve({ opened: 1, noData: 0, skipped: false, lastSeenAt: 0, retryInMs: null, judgedAt: 7_000 }));
    const { socket, session } = start(
      fakeStore([], {
        seen: () => {
          seenAt.push(Date.now());
          return Promise.resolve({ outcome: 'seen' as const, lastSeenAt: 5_000 });
        },
        markOffline,
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    await untilPaused(socket, session, HEARTBEAT);
    const lastFrame = Date.now();
    await vi.advanceTimersByTimeAsync(INTERIM_AGENT_PARAMS.lostAfterMs - 1);
    expect(socket.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.terminated).toBe(true);
    expect(seenAt.length).toBeGreaterThan(0);
    expect(Math.max(...seenAt)).toBeLessThanOrEqual(lastFrame);
    await vi.advanceTimersByTimeAsync(1000);
    expect(markOffline).toHaveBeenCalledTimes(1);
  });

  it('closing a socket paused for its backlog resumes it first, so ws does not wait 30 s for the close frame (m2)', () => {
    const registry = new AgentRegistry();
    const { socket, session } = start(fakeStore([], { writeResult: () => new Promise<WriteOutcome>(() => undefined) }), Date.now, registry);
    const big = bigFrame();
    while (!session.isPaused) socket.emit('message', big, false);
    expect(socket.closedWith).toBeNull();
    registry.disconnect(AGENT.agentId, 'removed');
    expect(socket.calls).toEqual(['pause', 'resume', `close ${AGENT_CLOSE.removed}`]);
    expect(session.isPaused).toBe(false);
  });
});

describe('the backlog of the process (T-070 review 2 m3, T-218 review 1)', () => {
  const NOISY_ORG = '0190a5b0-0000-7000-8000-0000000000b2';
  const noisyAgent = (n: number) => ({ agentId: `0190a5b0-0000-7000-8000-00000000010${n}`, orgId: NOISY_ORG });

  it('many noisy agents of one company cannot stall a quiet agent of another: only sessions at their fair share pause, and each reads again once its own queue drained below half of it; silence counts meanwhile', async () => {
    vi.useFakeTimers();
    const registry = new AgentRegistry({ pauseBytes: 2 * MIB, resumeBytes: 1 * MIB }, 5);
    const releases = new Map<string, (() => void)[]>();
    const noisy = [1, 2, 3, 4].map((n) => {
      const agent = noisyAgent(n);
      const queue: (() => void)[] = [];
      releases.set(agent.agentId, queue);
      return start(fakeStore([], { writeResult: () => new Promise<WriteOutcome>((resolve) => queue.push(() => resolve('written'))) }), Date.now, registry, [], [], agent);
    });
    const quietLog: string[] = [];
    const quiet = start(fakeStore(quietLog), Date.now, registry, quietLog, [], AGENT);
    await vi.advanceTimersByTimeAsync(0);
    const share = registry.fairShare;
    expect(share).toBe(Math.floor((1 * MIB) / 5));
    const big = bigFrame();
    for (const one of noisy) for (let i = 0; i < 3; i += 1) one.socket.emit('message', big, false);
    expect(registry.overloaded).toBe(true);
    for (const one of noisy) {
      expect(one.session.backlogBytes).toBeGreaterThanOrEqual(share);
      expect(one.session.isPaused).toBe(true);
    }
    // the quiet agent reads on, and its results are stored and acknowledged
    quiet.socket.emit('message', resultFrame(1), false);
    quiet.socket.emit('ping', Buffer.from([0, 0, 0, 3]));
    await vi.advanceTimersByTimeAsync(10);
    await quiet.session.idle();
    expect(quiet.session.isPaused).toBe(false);
    expect(quiet.socket.pauses).toBe(0);
    expect(quietLog).toContain('pong 00000003');
    // no timer ends a global pause: ten seconds later the noisy ones still wait for their own store
    await vi.advanceTimersByTimeAsync(10_000);
    for (const one of noisy) expect(one.session.isPaused).toBe(true);
    // the first one's store drains its queue: it reads again, though the process is still above its low mark
    // (the chain is serial: one write of the session waits at a time)
    const firstQueue = releases.get(noisyAgent(1).agentId) ?? [];
    for (let i = 0; i < 3; i += 1) {
      firstQueue.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(registry.overloaded).toBe(true);
    expect(noisy[0]?.session.backlogBytes).toBeLessThan(share / 2);
    expect(noisy[0]?.session.isPaused).toBe(false);
    for (const one of noisy.slice(1)) expect(one.session.isPaused).toBe(true);
    // silence counts during the global pause: the noisy agents, silent since their frames, are dropped at lostAfterMs
    await vi.advanceTimersByTimeAsync(INTERIM_AGENT_PARAMS.lostAfterMs);
    for (const one of noisy) expect(one.socket.terminated).toBe(true);
  });

  it('under sustained overload of 50 noisy agents over a slow store, the process stays below pauseBytes + cap x (share + frame) + frame, through many pause and resume cycles', async () => {
    vi.useFakeTimers();
    const registry = new AgentRegistry({ pauseBytes: 2 * MIB, resumeBytes: 1 * MIB }, 50);
    const waiting: (() => void)[] = [];
    const slow = fakeStore([], { writeResult: () => new Promise<WriteOutcome>((resolve) => waiting.push(() => resolve('written'))) });
    const sessions = Array.from({ length: 50 }, (_, n) =>
      start(slow, Date.now, registry, [], [], { agentId: `0190a5b0-0000-7000-8000-${String(200 + n).padStart(12, '0')}`, orgId: NOISY_ORG }),
    );
    await vi.advanceTimersByTimeAsync(0);
    // results of about 20 KiB: the budget (10.7 MiB burst per agent) is never the reason of a pause here
    const frame = Buffer.from(JSON.stringify({ type: 'result', check_id: CHECK, env_id: ENV, ok: false, latency_ms: 1, error: 'x', payload: { pad: Array.from({ length: 2 }, () => 'q'.repeat(10_000)) } }));
    const bound = (): number => registry.limits.pauseBytes + registry.maxConnections * (registry.fairShare + frame.length) + frame.length;
    let highest = 0;
    let overloadedSteps = 0;
    for (let step = 0; step < 400; step += 1) {
      // every agent that may send sends (an honest peer: nothing while paused)
      for (const one of sessions) if (!one.session.isPaused && one.socket.closedWith === null) one.socket.emit('message', frame, false);
      highest = Math.max(highest, registry.backlogBytes);
      expect(registry.backlogBytes).toBeLessThanOrEqual(bound());
      if (registry.overloaded) overloadedSteps += 1;
      // the store is slower than the agents: it handles 30 of the waiting results per step
      for (const release of waiting.splice(0, 30)) release();
      await vi.advanceTimersByTimeAsync(0);
      expect(registry.backlogBytes).toBeLessThanOrEqual(bound());
    }
    expect(overloadedSteps).toBeGreaterThan(300);
    expect(highest).toBeGreaterThan(registry.limits.pauseBytes);
    for (const one of sessions) {
      expect(one.socket.closedWith).toBeNull();
      expect(one.socket.pauses).toBeGreaterThanOrEqual(3);
      expect(one.socket.resumes).toBeGreaterThanOrEqual(2);
    }
  });

  it('a session that connects while the process is above its mark reads (it holds nothing); below the low mark all paused ones read again', async () => {
    const registry = new AgentRegistry({ pauseBytes: 2 * MIB, resumeBytes: 1 * MIB });
    const release: (() => void)[] = [];
    const slow = fakeStore([], { writeResult: () => new Promise<WriteOutcome>((resolve) => release.push(() => resolve('written'))) });
    const busy = start(slow, Date.now, registry);
    let sent = 0;
    while (registry.backlogBytes <= 2 * MIB) {
      busy.socket.emit('message', bigFrame(sent), false);
      sent += 1;
    }
    expect(busy.session.backlogBytes).toBeLessThan(PAUSE_BYTES);
    expect(busy.session.isPaused).toBe(true);
    const late = start(fakeStore([]), Date.now, registry, [], [], THIRD);
    expect(late.session.isPaused).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    while (registry.backlogBytes >= 1 * MIB) {
      const next = release.shift();
      if (next === undefined) {
        await new Promise((r) => setTimeout(r, 1));
        continue;
      }
      next();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(registry.overloaded).toBe(false);
    expect(busy.session.isPaused).toBe(false);
    expect(busy.socket.resumes).toBe(1);
    expect(late.socket.pauses).toBe(0);
  });

  it('sessions that join during an overload, one after another: the share is fixed, so the bytes stay within pauseBytes + cap x (share + frame) + frame at every step; a quiet joiner is never paused (T-266)', async () => {
    vi.useFakeTimers();
    const CAP = 20;
    const registry = new AgentRegistry({ pauseBytes: 8 * MIB, resumeBytes: 4 * MIB }, CAP);
    const slow = fakeStore([], { writeResult: () => new Promise<WriteOutcome>(() => undefined) });
    const frame = Buffer.from(JSON.stringify({ type: 'result', check_id: CHECK, env_id: ENV, ok: false, latency_ms: 1, error: 'x', payload: { pad: ['q'.repeat(10_000), 'q'.repeat(10_000)] } }));
    const agentOf = (n: number) => ({ agentId: `0190a5b0-0000-7000-8000-${String(400 + n).padStart(12, '0')}`, orgId: NOISY_ORG });
    const sessions: ReturnType<typeof start>[] = [];
    const share = registry.fairShare;
    expect(share).toBe(Math.floor((4 * MIB) / CAP));
    const bound = registry.limits.pauseBytes + CAP * (share + frame.length) + frame.length;
    let highest = 0;
    const send = (one: ReturnType<typeof start>): void => {
      one.socket.emit('message', frame, false);
      highest = Math.max(highest, registry.backlogBytes);
      expect(registry.backlogBytes).toBeLessThanOrEqual(bound);
    };
    for (let n = 1; n <= 3; n += 1) sessions.push(start(slow, Date.now, registry, [], [], agentOf(n)));
    await vi.advanceTimersByTimeAsync(0);
    for (let guard = 0; !registry.overloaded && guard < 10_000; guard += 1) for (const one of sessions) if (!registry.overloaded) send(one);
    expect(registry.overloaded).toBe(true);
    const checkShares = (): void => {
      for (const one of sessions) {
        if (one.session.backlogBytes >= share) expect(one.session.isPaused).toBe(true);
        if (one.session.backlogBytes < share / 2) expect(one.session.isPaused).toBe(false);
      }
    };
    checkShares();
    for (let n = 4; n <= CAP; n += 1) {
      const joiner = start(slow, Date.now, registry, [], [], agentOf(n));
      sessions.push(joiner);
      // a joiner holds nothing: it reads, however many others hold their share; the share did not move
      expect(joiner.session.isPaused).toBe(false);
      expect(joiner.socket.pauses).toBe(0);
      expect(registry.fairShare).toBe(share);
      for (const one of sessions) {
        while (!one.session.isPaused) send(one);
        expect(one.socket.closedWith).toBeNull();
      }
      checkShares();
    }
    expect(registry.size).toBe(CAP);
    expect(highest).toBeGreaterThan(registry.limits.pauseBytes);
    // every session holds its share or a little more, and a paused session always has queued work: it drains, no deadlock
    for (const one of sessions) {
      expect(one.session.isPaused).toBe(true);
      expect(one.session.backlogBytes).toBeGreaterThanOrEqual(share);
    }
    // one more connection is not accepted, so the bound is the bound of the process
    expect(registry.full(agentOf(CAP + 1).agentId)).toBe(true);
  });

  it('the process holds at most maxConnections: one more is terminated at start() before anything is stored, none is accepted until one leaves; a reconnect of a connected agent replaces its connection (T-266)', async () => {
    const registry = new AgentRegistry({ pauseBytes: 2 * MIB, resumeBytes: 1 * MIB }, 3);
    const connected: string[] = [];
    const store = fakeStore([], { connected: (agent) => (connected.push(agent.agentId), Promise.resolve({ wasOffline: false, closed: 0, lastSeenAt: 5_000 })) });
    const agentOf = (n: number) => ({ agentId: `0190a5b0-0000-7000-8000-${String(500 + n).padStart(12, '0')}`, orgId: NOISY_ORG });
    const taken = [1, 2, 3].map((n) => start(store, Date.now, registry, [], [], agentOf(n)));
    expect(registry.size).toBe(3);
    const refusedLogged: string[] = [];
    const fourth = start(store, Date.now, registry, [], refusedLogged, agentOf(4));
    // terminated, not closed: no close handshake, the first burst of the agent is not read
    expect(fourth.socket.terminated).toBe(true);
    expect(fourth.socket.closedWith).toBeNull();
    expect(registry.size).toBe(3);
    expect(registry.has(agentOf(4).agentId)).toBe(false);
    expect(refusedLogged.join('')).toContain('agents.connections_refused');
    fourth.socket.emit('message', resultFrame(1), false);
    await fourth.session.idle();
    await Promise.all(taken.map((one) => one.session.idle()));
    expect(connected).not.toContain(agentOf(4).agentId);
    expect(fourth.session.backlogBytes).toBe(0);
    expect(registry.backlogBytes).toBe(0);
    const fifth = start(store, Date.now, registry, [], [], agentOf(5));
    expect(fifth.socket.terminated).toBe(true);
    // an agent that has a connection here may reconnect: the old one is replaced, the count stays
    const again = start(store, Date.now, registry, [], [], agentOf(2));
    expect(again.socket.terminated).toBe(false);
    expect(taken[1]?.socket.closedWith).toBe(AGENT_CLOSE.replaced);
    expect(registry.size).toBe(3);
    // one leaves: exactly one more is accepted
    taken[0]?.socket.close(1000);
    expect(registry.size).toBe(2);
    const sixth = start(store, Date.now, registry, [], [], agentOf(6));
    expect(sixth.socket.terminated).toBe(false);
    expect(registry.size).toBe(3);
    const seventh = start(store, Date.now, registry, [], [], agentOf(7));
    expect(seventh.socket.terminated).toBe(true);
  });

  it('refusals because the process is full are logged as one count per 60 s', () => {
    const registry = new AgentRegistry({ pauseBytes: 2 * MIB, resumeBytes: 1 * MIB }, 1);
    expect(registry.noteRefused(1_000_000)).toBe(1);
    for (let i = 0; i < 5; i += 1) expect(registry.noteRefused(1_000_000 + 10_000 + i)).toBeNull();
    expect(registry.noteRefused(1_000_000 + 59_999)).toBeNull();
    expect(registry.noteRefused(1_000_000 + 60_000)).toBe(7);
    expect(registry.noteRefused(1_000_000 + 60_001)).toBeNull();
    expect(registry.noteRefused(1_000_000 + 120_000)).toBe(2);
    // through the sessions: many refused, one line
    const logged: string[] = [];
    const full = new AgentRegistry({ pauseBytes: 2 * MIB, resumeBytes: 1 * MIB }, 1);
    start(fakeStore([]), Date.now, full, [], logged, AGENT);
    for (const agent of [OTHER, THIRD]) start(fakeStore([]), Date.now, full, [], logged, agent);
    expect(logged.filter((line) => line.includes('agents.connections_refused'))).toHaveLength(1);
  });

  it('disconnect() while overloaded: the session leaves and is closed (resumed first), the others stay as they are; its queued bytes stay counted until its in-flight store call returns, then are released', async () => {
    vi.useFakeTimers();
    const registry = new AgentRegistry({ pauseBytes: 2 * MIB, resumeBytes: 1 * MIB }, 5);
    const inflight = new Map<string, () => void>();
    const store = (id: string) => fakeStore([], { writeResult: () => new Promise<WriteOutcome>((resolve) => inflight.set(id, () => resolve('written'))) });
    const agents = [1, 2, 3].map((n) => ({ agentId: `0190a5b0-0000-7000-8000-${String(600 + n).padStart(12, '0')}`, orgId: NOISY_ORG }));
    const sessions = agents.map((agent) => start(store(agent.agentId), Date.now, registry, [], [], agent));
    await vi.advanceTimersByTimeAsync(0);
    const big = bigFrame();
    for (let guard = 0; !registry.overloaded && guard < 100; guard += 1) for (const one of sessions) if (!one.session.isPaused) one.socket.emit('message', big, false);
    expect(registry.overloaded).toBe(true);
    const [gone, ...rest] = sessions;
    expect(gone?.session.isPaused).toBe(true);
    const held = gone?.session.backlogBytes ?? 0;
    const total = registry.backlogBytes;
    registry.disconnect(agents[0]?.agentId ?? '', 'removed');
    expect(registry.size).toBe(2);
    expect(gone?.socket.calls.slice(-3)).toEqual(['pause', 'resume', `close ${AGENT_CLOSE.removed}`]);
    expect(rest.every((one) => one.socket.closedWith === null)).toBe(true);
    // still counted: the in-flight write of the closed session has not returned
    expect(registry.backlogBytes).toBe(total);
    inflight.get(agents[0]?.agentId ?? '')?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.backlogBytes).toBe(total - held);
    expect(registry.overloaded).toBe(true);
    // a seat is free again
    expect(registry.full('0190a5b0-0000-7000-8000-000000000999')).toBe(false);
  });

  it('a full process answers the upgrade with 503 after the token is checked: no socket, nothing stored; an agent that is connected here may reconnect; the refusals are one log line (T-266)', async () => {
    const registry = new AgentRegistry({ pauseBytes: 2 * MIB, resumeBytes: 1 * MIB }, 2);
    const held = start(fakeStore([]), Date.now, registry, [], [], AGENT);
    start(fakeStore([]), Date.now, registry, [], [], OTHER);
    const calls: string[] = [];
    const logged: string[] = [];
    const principals = new Map([
      ['Bearer connected', AGENT],
      ['Bearer newcomer', THIRD],
    ]);
    const store = {
      authenticate: (header: string | undefined) => {
        calls.push(`authenticate ${header ?? ''}`);
        return Promise.resolve(principals.get(header ?? '') ?? null);
      },
    };
    const limiter = { hit: () => null };
    const Gateway = defineAgentGateway();
    Reflect.construct(Gateway, [
      store,
      registry,
      INTERIM_AGENT_PARAMS,
      () => undefined,
      { address: limiter, caller: limiter },
      createLogger((_level, line) => logged.push(line)),
      () => new Date(),
      { httpAdapter: { getInstance: () => undefined } },
    ]);
    const options: unknown = Reflect.getMetadata('websockets:gateway_options', Gateway);
    const verifyClient: unknown = typeof options === 'object' && options !== null ? Reflect.get(options, 'verifyClient') : undefined;
    if (typeof verifyClient !== 'function') throw new Error('the gateway has no verifyClient');
    const verdict = (authorization: string): Promise<unknown[]> =>
      new Promise((resolve) => {
        Reflect.apply(verifyClient, undefined, [{ req: { headers: { authorization }, socket: { remoteAddress: '10.0.0.9' } } }, (...args: unknown[]) => resolve(args)]);
      });
    expect(await verdict('Bearer newcomer')).toEqual([false, 503]);
    expect(await verdict('Bearer newcomer')).toEqual([false, 503]);
    expect(await verdict('Bearer unknown')).toEqual([false, 401]);
    // an agent that has a connection here is let through (it replaces it)
    expect(await verdict('Bearer connected')).toEqual([true]);
    expect(registry.size).toBe(2);
    expect(held.socket.closedWith).toBeNull();
    expect(calls).toHaveLength(4);
    expect(logged.filter((line) => line.includes('agents.connections_refused'))).toHaveLength(1);
  });

  it('the cap follows the heap limit (one connection per 8 MiB: the share is one 512 KiB frame, the bound a quarter of the heap), with a fallback; an explicit cap is a positive integer', () => {
    for (const heap of [2 * 1024 * MIB, 4 * 1024 * MIB]) {
      const limits = limitsForHeap(heap);
      const registry = new AgentRegistry(limits, maxConnectionsForHeap(heap));
      expect(registry.fairShare).toBe(512 * 1024);
      expect(limits.pauseBytes + registry.maxConnections * (registry.fairShare + 512 * 1024) + 512 * 1024).toBe(heap / 4 + 512 * 1024);
    }
    expect(maxConnectionsForHeap(2 * 1024 * MIB)).toBe(256);
    expect(maxConnectionsForHeap(4 * 1024 * MIB)).toBe(512);
    expect(maxConnectionsForHeap(Number.NaN)).toBe(256);
    expect(maxConnectionsForHeap(0)).toBe(256);
    expect(new AgentRegistry().maxConnections).toBe(maxConnectionsForHeap());
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new AgentRegistry({ pauseBytes: 2 * MIB, resumeBytes: MIB }, bad)).toThrow(RangeError);
    }
  });

  it('the marks follow the heap limit (1/8 and 1/16), with a fallback; an explicit pair is checked: 0 < resume < pause, finite', () => {
    expect(limitsForHeap(2 * 1024 * MIB)).toEqual({ pauseBytes: 256 * MIB, resumeBytes: 128 * MIB });
    expect(limitsForHeap(4 * 1024 * MIB)).toEqual({ pauseBytes: 512 * MIB, resumeBytes: 256 * MIB });
    expect(limitsForHeap(Number.NaN)).toEqual({ pauseBytes: 256 * MIB, resumeBytes: 128 * MIB });
    expect(limitsForHeap(0)).toEqual({ pauseBytes: 256 * MIB, resumeBytes: 128 * MIB });
    const heap = getHeapStatistics().heap_size_limit;
    expect(new AgentRegistry().limits).toEqual({ pauseBytes: Math.floor(heap / 8), resumeBytes: Math.floor(heap / 16) });
    expect(() => new AgentRegistry({ pauseBytes: MIB, resumeBytes: MIB })).toThrow(RangeError);
    expect(() => new AgentRegistry({ pauseBytes: Number.NaN, resumeBytes: MIB })).toThrow(RangeError);
    expect(() => new AgentRegistry({ pauseBytes: MIB, resumeBytes: 0 })).toThrow(RangeError);
    expect(new AgentRegistry().overloaded).toBe(false);
  });
});

describe('check.run_now', () => {
  const syncWith = (ids: string[]): BuiltSync => ({ message: { type: 'config.sync', checks: ids.map((id) => ({ id })), secrets_needed: [] }, skipped: 0 });
  const parsedSent = (socket: FakeSocket): unknown[] => socket.sent.map((text) => JSON.parse(text) as unknown);

  it('is sent only after a config.sync that contains the check, in the order of the connection', async () => {
    const syncs = [syncWith([]), syncWith([CHECK])];
    const { socket, session } = start(fakeStore([], { configSync: () => Promise.resolve(syncs.shift() ?? syncWith([CHECK])) }));
    await session.idle();
    expect(await session.runNow(CHECK.toUpperCase())).toBe('sent');
    expect(parsedSent(socket)).toEqual([syncWith([]).message, syncWith([CHECK]).message, { type: 'check.run_now', check_id: CHECK }]);
  });

  it('a check that is not in the config.sync of this agent, or a malformed id, is never sent', async () => {
    const configSync = vi.fn(() => Promise.resolve(syncWith(['0190a5b0-0000-7000-8000-000000000002'])));
    const { socket, session } = start(fakeStore([], { configSync }));
    await session.idle();
    expect(await session.runNow(CHECK)).toBe('not_assigned');
    const calls = configSync.mock.calls.length;
    expect(await session.runNow('not-a-uuid')).toBe('not_assigned');
    expect(await session.runNow(`${CHECK}"}`)).toBe('not_assigned');
    expect(configSync.mock.calls.length).toBe(calls);
    expect(parsedSent(socket).filter((m) => (m as { type: string }).type === 'check.run_now')).toEqual([]);
  });

  it('a removed agent is closed with 4401 and nothing is sent', async () => {
    const syncs: (BuiltSync | null)[] = [syncWith([CHECK]), null];
    const { socket, session } = start(fakeStore([], { configSync: () => Promise.resolve(syncs.shift() ?? null) }));
    await session.idle();
    expect(await session.runNow(CHECK)).toBe('not_connected');
    expect(socket.closedWith).toBe(AGENT_CLOSE.removed);
    expect(await session.runNow(CHECK)).toBe('not_connected');
  });

  it('a failing store fails the request only: the connection and its acknowledgements go on', async () => {
    let fail = false;
    const log: string[] = [];
    const { socket, session } = start(fakeStore(log, { configSync: () => (fail ? Promise.reject(new Error('database down')) : Promise.resolve(syncWith([CHECK]))) }), Date.now, new AgentRegistry(), log);
    await session.idle();
    fail = true;
    await expect(session.runNow(CHECK)).rejects.toThrow('database down');
    expect(socket.closedWith).toBeNull();
    socket.emit('ping', Buffer.from([0, 0, 0, 9]));
    await session.idle();
    expect(log).toContain('pong 00000009');
  });

  it('at most MAX_RUN_NOW_WAITING wait on a connection, then busy; they never count against the frames of the agent', async () => {
    let calls = 0;
    const { socket, session } = start(fakeStore([], { configSync: () => (calls++ === 0 ? Promise.resolve(syncWith([CHECK])) : new Promise<BuiltSync>(() => undefined)) }));
    await session.idle();
    const waiting = Array.from({ length: MAX_RUN_NOW_WAITING }, () => session.runNow(CHECK));
    expect(await session.runNow(CHECK)).toBe('busy');
    for (let i = 0; i < MAX_PENDING - 1; i += 1) socket.emit('message', HEARTBEAT, false);
    expect(socket.closedWith).toBeNull();
    void waiting;
  });

  it('requests waiting together share one config.sync build; a later request builds again', async () => {
    let gate: () => void = () => undefined;
    let builds = 0;
    const configSync = (): Promise<BuiltSync> => {
      builds += 1;
      if (builds === 2) return new Promise<BuiltSync>((resolve) => (gate = () => resolve(syncWith([CHECK]))));
      return Promise.resolve(syncWith([CHECK]));
    };
    const { socket, session } = start(fakeStore([], { configSync }));
    await session.idle();
    const asked = Array.from({ length: 5 }, () => session.runNow(CHECK));
    await new Promise((r) => setTimeout(r, 0));
    gate();
    expect(await Promise.all(asked)).toEqual(['sent', 'sent', 'sent', 'sent', 'sent']);
    expect(builds).toBe(2);
    expect(await session.runNow(CHECK)).toBe('sent');
    expect(builds).toBe(3);
    expect(socket.sent.filter((text) => text.includes('check.run_now'))).toHaveLength(6);
  });

  it('a config.sync above what the agent accepts answers sync_too_large, never not_connected; nothing is asked', async () => {
    const huge: BuiltSync = { message: { type: 'config.sync', checks: [{ id: CHECK, pad: 'x'.repeat(16 * 1024 * 1024) }], secrets_needed: [] }, skipped: 0 };
    const { socket, session } = start(fakeStore([], { configSync: () => Promise.resolve(huge) }));
    await session.idle();
    expect(await session.runNow(CHECK)).toBe('sync_too_large');
    expect(socket.sent).toEqual([]);
    expect(socket.closedWith).toBeNull();
  });

  it('a request of another process that starts in time but whose config.sync build outlasts its deadline: nothing sent, cooldown given back (T-360)', async () => {
    let release: () => void = () => undefined;
    let builds = 0;
    const configSync = (): Promise<BuiltSync> => {
      builds += 1;
      // The build for the request stalls (a slow store) until the test lets it go.
      if (builds === 2) return new Promise<BuiltSync>((resolve) => (release = () => resolve(syncWith([CHECK]))));
      return Promise.resolve(syncWith([CHECK]));
    };
    const registry = new AgentRegistry();
    const { socket, session } = start(fakeStore([], { configSync }), Date.now, registry);
    await session.idle();
    const served: { handler: CommandHandler | null } = { handler: null };
    const fanout: CommandFanout = {
      serve: (handler) => {
        served.handler = handler;
      },
      serveTest: () => undefined,
      start: () => undefined,
      stop: () => Promise.resolve(),
      ask: () => Promise.resolve('not_connected'),
      askTest: () => Promise.resolve({ outcome: 'no_reply' }),
    };
    const commands = new AgentCommands(registry, { relay: fanout });
    const serve = served.handler;
    expect(serve).not.toBeNull();
    if (serve === null) return;
    const request = { orgId: AGENT.orgId, agentId: AGENT.agentId, checkId: CHECK };
    const deadline = new AbortController();
    const handled = serve(request, deadline.signal);
    // In time: the cooldown is reserved and the build started.
    expect(commands.cooldowns).toBe(1);
    await vi.waitFor(() => expect(builds).toBe(2));
    deadline.abort();
    release();
    expect(await handled).toBe('not_connected');
    expect(socket.sent.filter((text) => text.includes('check.run_now'))).toEqual([]);
    expect(commands.cooldowns).toBe(0);
    // The config.sync it built went out (the agent needs it anyway); the next request in time is sent at once.
    expect(await serve(request, new AbortController().signal)).toBe('sent');
    expect(socket.sent.filter((text) => text.includes('check.run_now'))).toHaveLength(1);
  });

  it('a request already past its deadline, or whose deadline passes while it waits for its turn, starts no build (T-360)', async () => {
    let builds = 0;
    let gate: () => void = () => undefined;
    const configSync = (): Promise<BuiltSync> => {
      builds += 1;
      if (builds === 2) return new Promise<BuiltSync>((resolve) => (gate = () => resolve(syncWith([CHECK]))));
      return Promise.resolve(syncWith([CHECK]));
    };
    const { socket, session } = start(fakeStore([], { configSync }));
    await session.idle();
    expect(await session.runNow(CHECK, AbortSignal.abort())).toBe('not_connected');
    expect(builds).toBe(1);
    // The first waits on a build; the second waits behind it and its deadline passes meanwhile.
    const first = session.runNow(CHECK);
    await vi.waitFor(() => expect(builds).toBe(2));
    const later = new AbortController();
    const second = session.runNow(CHECK, later.signal);
    later.abort();
    gate();
    expect(await first).toBe('sent');
    expect(await second).toBe('not_connected');
    expect(builds).toBe(2);
    expect(socket.sent.filter((text) => text.includes('check.run_now'))).toHaveLength(1);
  });

  it('AgentCommands asks only a live connection of the same company', async () => {
    const registry = new AgentRegistry();
    const { socket } = start(fakeStore([], { configSync: () => Promise.resolve(syncWith([CHECK])) }), Date.now, registry);
    const commands = new AgentCommands(registry);
    expect(await commands.runNow(OTHER.orgId.replace('b1', 'b2'), AGENT.agentId, CHECK)).toBe('not_connected');
    expect(await commands.runNow(AGENT.orgId, OTHER.agentId, CHECK)).toBe('not_connected');
    expect(socket.sent.some((text) => text.includes('check.run_now'))).toBe(false);
    expect(await commands.runNow(AGENT.orgId.toUpperCase(), AGENT.agentId.toUpperCase(), CHECK)).toBe('sent');
  });
});

/** A sink whose confirms the test settles; `published` in the order the session handed results over. */
class HeldSink implements ResultSink {
  readonly published: number[] = [];
  readonly confirms: { resolve: () => void; reject: (error: Error) => void }[] = [];
  refuse: WriteOutcome | null = null;
  bytes = 100;
  submit(_agent: unknown, message: { payload: Record<string, unknown> | null }): Promise<Submitted> {
    if (this.refuse !== null) return Promise.resolve({ outcome: this.refuse });
    const n = message.payload?.['n'];
    this.published.push(typeof n === 'number' ? n : -1);
    let settle: { resolve: () => void; reject: (error: Error) => void } = { resolve: () => undefined, reject: () => undefined };
    const confirmed = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    confirmed.catch(() => undefined);
    this.confirms.push(settle);
    return Promise.resolve({ outcome: 'queued', confirmed, bytes: this.bytes });
  }
}

function startWithSink(sink: ResultSink, registry = new AgentRegistry(), logged: string[] = []) {
  const log: string[] = [];
  const socket = new FakeSocket(log);
  const store = fakeStore(log, { writeResult: () => Promise.reject(new Error('the store must not write results with a sink')) });
  const session = new AgentSession(socket, AGENT, '10.0.0.1', {
    store,
    registry,
    logger: createLogger((_level, line) => logged.push(line)),
    params: INTERIM_AGENT_PARAMS,
    now: Date.now,
    results: sink,
  });
  session.start();
  return { socket, session, log, registry };
}

/** Lets the session's queue run (never idle(): a ping waiting for its confirms holds the queue on purpose). */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
};

describe('results handed to the worker through the broker (T-215)', () => {
  it('results are published in order without waiting for confirms; the pong waits until all before the ping are confirmed', async () => {
    const sink = new HeldSink();
    const registry = new AgentRegistry();
    const { socket, session, log } = startWithSink(sink, registry);
    socket.emit('message', resultFrame(1), false);
    socket.emit('message', resultFrame(2), false);
    socket.emit('ping', Buffer.from([0, 0, 0, 1]));
    socket.emit('message', resultFrame(3), false);
    await flush();
    // all three handed over; the ping is not answered while 1 and 2 wait for their confirm
    expect(sink.published).toEqual([1, 2]);
    expect(log.filter((entry) => entry.startsWith('pong'))).toEqual([]);
    expect(registry.backlogBytes).toBeGreaterThanOrEqual(200);
    sink.confirms[1]?.resolve();
    await flush();
    expect(log.filter((entry) => entry.startsWith('pong'))).toEqual([]);
    sink.confirms[0]?.resolve();
    await flush();
    expect(log.filter((entry) => entry.startsWith('pong'))).toEqual(['pong 00000001']);
    expect(sink.published).toEqual([1, 2, 3]);
    sink.confirms[2]?.resolve();
    await flush();
    expect(session.unconfirmedCount).toBe(0);
    expect(registry.backlogBytes).toBe(0);
    expect(session.counts.get('queued')).toBe(3);
    expect(socket.closedWith).toBeNull();
  });

  it('a result the broker does not confirm ends the connection with 1011 and no pong: the agent sends its window again', async () => {
    const sink = new HeldSink();
    const logged: string[] = [];
    const { socket, log } = startWithSink(sink, new AgentRegistry(), logged);
    socket.emit('message', resultFrame(1), false);
    socket.emit('message', resultFrame(2), false);
    socket.emit('ping', Buffer.from([0, 0, 0, 2]));
    await flush();
    sink.confirms[0]?.resolve();
    sink.confirms[1]?.reject(new ResultsUnavailableError('nacked'));
    await flush();
    expect(socket.closedWith).toBe(AGENT_CLOSE.serverError);
    expect(log.filter((entry) => entry.startsWith('pong'))).toEqual([]);
    // broker trouble is counted by the handoff, not logged per connection
    expect(logged.some((line) => line.includes('agents.handoff_failed'))).toBe(false);
  });

  it('a result that is not published (out of time) is counted as dropped and does not hold the pong', async () => {
    const sink = new HeldSink();
    sink.refuse = 'too_old';
    const { socket, session, log } = startWithSink(sink);
    socket.emit('message', resultFrame(1), false);
    socket.emit('ping', Buffer.from([0, 0, 0, 3]));
    await flush();
    expect(log.filter((entry) => entry.startsWith('pong'))).toEqual(['pong 00000003']);
    expect(session.counts.get('too_old')).toBe(1);
  });

  it(`at most ${MAX_UNCONFIRMED} results wait for a confirm per connection: the next one waits until one is confirmed`, async () => {
    const sink = new HeldSink();
    const { socket, session } = startWithSink(sink);
    for (let n = 0; n <= MAX_UNCONFIRMED; n += 1) socket.emit('message', resultFrame(n), false);
    await flush();
    expect(sink.published).toHaveLength(MAX_UNCONFIRMED);
    expect(session.unconfirmedCount).toBe(MAX_UNCONFIRMED);
    sink.confirms[7]?.resolve();
    await flush();
    expect(sink.published).toHaveLength(MAX_UNCONFIRMED + 1);
    expect(sink.published.at(-1)).toBe(MAX_UNCONFIRMED);
    expect(socket.closedWith).toBeNull();
  });

  it('above the global mark, bytes waiting for their confirm count toward the fair share: such a session pauses, and reads again once its confirms drained below half of it (T-318)', async () => {
    const sink = new HeldSink();
    // three of them stay below MAX_UNCONFIRMED_BYTES, so no frame waits in the queue for a confirm
    sink.bytes = 80 * 1024;
    const registry = new AgentRegistry({ pauseBytes: 2 * MIB, resumeBytes: 1 * MIB }, 5);
    const share = registry.fairShare;
    const { socket, session } = startWithSink(sink, registry);
    const quiet = start(fakeStore([]), Date.now, registry, [], [], OTHER);
    for (let n = 0; n < 3; n += 1) socket.emit('message', resultFrame(n), false);
    await flush();
    // every frame handled: nothing of the agent waits in the queue, 240 KiB wait for their confirm
    expect(session.backlogBytes).toBe(0);
    expect(session.unconfirmedCount).toBe(3);
    expect(3 * sink.bytes).toBeGreaterThanOrEqual(share);
    expect(session.isPaused).toBe(false);
    // the backlog of other sessions puts the process above its mark
    registry.reserve(2 * MIB);
    expect(registry.overloaded).toBe(true);
    expect(session.isPaused).toBe(true);
    expect(quiet.session.isPaused).toBe(false);
    // 160 KiB still wait: not below half of the share
    sink.confirms[0]?.resolve();
    await flush();
    expect(2 * sink.bytes).toBeGreaterThanOrEqual(share / 2);
    expect(session.isPaused).toBe(true);
    // 80 KiB: below half of the share, it reads again although the process is still above its low mark
    sink.confirms[1]?.resolve();
    await flush();
    expect(sink.bytes).toBeLessThan(share / 2);
    expect(registry.overloaded).toBe(true);
    expect(session.isPaused).toBe(false);
    registry.release(2 * MIB);
    sink.confirms[2]?.resolve();
    await flush();
    expect(registry.backlogBytes).toBe(0);
    expect(socket.closedWith).toBeNull();
  });

  it(`at most ${MAX_UNCONFIRMED_BYTES} bytes wait for a confirm per connection (one message may pass it): the next waits for a confirm (review M6)`, async () => {
    const sink = new HeldSink();
    sink.bytes = 100 * 1024;
    const registry = new AgentRegistry();
    const { socket, session } = startWithSink(sink, registry);
    for (let n = 0; n < 5; n += 1) socket.emit('message', resultFrame(n), false);
    await flush();
    // 100 + 100 + 100 KiB passes 256 KiB with the third: the fourth is not handed over
    expect(sink.published).toEqual([0, 1, 2]);
    expect(registry.backlogBytes).toBeGreaterThanOrEqual(3 * 100 * 1024);
    sink.confirms[0]?.resolve();
    await flush();
    expect(sink.published).toEqual([0, 1, 2, 3]);
    sink.confirms[1]?.resolve();
    sink.confirms[2]?.resolve();
    await flush();
    expect(sink.published).toEqual([0, 1, 2, 3, 4]);
    expect(session.unconfirmedCount).toBe(2);
    expect(socket.closedWith).toBeNull();
  });
});

describe('discover.result (T-252)', () => {
  const discoverFrame = (items: unknown, extra: Record<string, unknown> = {}): Buffer => Buffer.from(JSON.stringify({ type: 'discover.result', items, ...extra }));

  it('is stored before the pong, with the time of its connection; hosts in lower case, repeats merged, a bad item left out, never logged', async () => {
    const log: string[] = [];
    const logged: string[] = [];
    const written: Discovery[][] = [];
    const store = fakeStore(log, {
      writeDiscoveries: (_agent, items, connectedAt) => {
        written.push([...items]);
        log.push(`discovered ${items.length} @${connectedAt}`);
        return Promise.resolve('written' as const);
      },
    });
    const { socket, session } = start(store, Date.now, new AgentRegistry(), log, logged);
    socket.emit(
      'message',
      discoverFrame([
        { kind: 'postgres', host: 'DB.Local', port: 5432 },
        { kind: 'postgres', host: 'db.local', port: 5432 },
        { kind: 'mysql', host: 'db.local', port: 3306 },
        { kind: 'redis', host: 'cache one', port: 6379 },
        { kind: 'redis', host: '10.0.0.9', port: 6379 },
      ]),
      false,
    );
    socket.emit('ping', Buffer.from([0, 0, 0, 7]));
    await session.idle();
    expect(log).toEqual(['sync', 'discovered 2 @5000', 'pong 00000007']);
    expect(written).toEqual([
      [
        { kind: 'redis', host: '10.0.0.9', port: 6379 },
        { kind: 'postgres', host: 'db.local', port: 5432 },
      ],
    ]);
    const line = logged.find((l) => l.includes('agents.discovery_stored')) ?? '';
    expect(line).toContain('"items":2');
    // mysql by the contract, the repeat and "cache one" here
    expect(line).toContain('"dropped":3');
    expect(logged.join('\n')).not.toContain('db.local');
    expect(logged.join('\n')).not.toContain('10.0.0.9');
    expect(socket.closedWith).toBeNull();
  });

  it('dependencies are suggested after a written or unchanged list, before the pong; never after a stale one or a removed agent (T-401)', async () => {
    const run = async (outcome: DiscoveryOutcome) => {
      const log: string[] = [];
      const logged: string[] = [];
      const store = fakeStore(log, {
        writeDiscoveries: () => Promise.resolve(outcome),
        suggestTrafficDeps: () => {
          log.push('suggest');
          return Promise.resolve({ written: 3, more: true });
        },
      });
      const { socket, session } = start(store, Date.now, new AgentRegistry(), log, logged);
      socket.emit('message', discoverFrame([{ kind: 'postgres', host: '10.0.0.5', port: 5432 }]), false);
      socket.emit('ping', Buffer.from([0, 0, 0, 7]));
      await session.idle();
      return { log, logged: logged.join('\n') };
    };
    for (const outcome of ['written', 'unchanged'] as const) {
      const { log, logged } = await run(outcome);
      expect(log).toEqual(['sync', 'suggest', 'pong 00000007']);
      expect(logged).toContain('agents.traffic_deps');
      expect(logged).toContain('"written":3');
      expect(logged).not.toContain('10.0.0.5');
    }
    expect((await run('stale')).log).toEqual(['sync', 'pong 00000007']);
    expect((await run('gone')).log).not.toContain('suggest');
  });

  it('a failed suggestion is logged under a fixed event and the connection stays open; the list is acknowledged (T-401)', async () => {
    const log: string[] = [];
    const logged: string[] = [];
    const store = fakeStore(log, { suggestTrafficDeps: () => Promise.reject(Object.assign(new Error('deadlock detected'), { code: '40P01' })) });
    const { socket, session } = start(store, Date.now, new AgentRegistry(), log, logged);
    socket.emit('message', discoverFrame([{ kind: 'postgres', host: '10.0.0.5', port: 5432 }]), false);
    socket.emit('ping', Buffer.from([0, 0, 0, 7]));
    await session.idle();
    expect(log).toEqual(['sync', 'discovered 1 @5000', 'pong 00000007']);
    expect(socket.closedWith).toBeNull();
    const line = logged.find((l) => l.includes('agents.traffic_deps_failed')) ?? '';
    expect(line).toContain('40P01');
    expect(logged.join('\n')).not.toContain('10.0.0.5');
  });

  it('nothing written and nothing left: no log line for the suggestion (T-401)', async () => {
    const logged: string[] = [];
    const { socket, session } = start(fakeStore([]), Date.now, new AgentRegistry(), [], logged);
    socket.emit('message', discoverFrame([]), false);
    await session.idle();
    expect(logged.some((l) => l.includes('agents.traffic_deps'))).toBe(false);
  });

  it('a list of an older connection is not stored and still acknowledged', async () => {
    const log: string[] = [];
    const logged: string[] = [];
    const { socket, session } = start(fakeStore(log, { writeDiscoveries: () => Promise.resolve('stale' as const) }), Date.now, new AgentRegistry(), log, logged);
    socket.emit('message', discoverFrame([{ kind: 'http', host: 'web', port: 80 }]), false);
    socket.emit('ping', Buffer.from([0, 0, 0, 8]));
    await session.idle();
    expect(log).toEqual(['sync', 'pong 00000008']);
    expect(logged.some((l) => l.includes('agents.discovery_stale'))).toBe(true);
    expect(socket.closedWith).toBeNull();
  });

  it('a list that cannot be stored ends the connection with 1011 and its ping is never answered', async () => {
    const log: string[] = [];
    const { socket, session } = start(fakeStore(log, { writeDiscoveries: () => Promise.reject(new Error('database down')) }), Date.now, new AgentRegistry(), log);
    socket.emit('message', discoverFrame([]), false);
    socket.emit('ping', Buffer.from([0, 0, 0, 9]));
    await session.idle();
    expect(socket.closedWith).toBe(AGENT_CLOSE.serverError);
    expect(log.some((entry) => entry.startsWith('pong'))).toBe(false);
  });

  it('a removed agent is closed with 4401, and nothing more is written for the frame (a written list is followed by last_seen_at)', async () => {
    let clock = 1_000_000;
    const run = async (outcome: DiscoveryOutcome) => {
      const seen = vi.fn(() => Promise.resolve({ outcome: 'seen' as const, lastSeenAt: 5_000 }));
      const { socket, session } = start(fakeStore([], { seen, writeDiscoveries: () => Promise.resolve(outcome) }), () => clock);
      await session.idle();
      // the frame comes more than 10 s after the connection: seen() would write last_seen_at
      clock += 20_000;
      socket.emit('message', discoverFrame([]), false);
      await session.idle();
      const closedWith = socket.closedWith;
      socket.close(1000);
      return { seen: seen.mock.calls.length, closedWith };
    };
    expect(await run('written')).toEqual({ seen: 1, closedWith: null });
    expect(await run('gone')).toEqual({ seen: 0, closedWith: AGENT_CLOSE.removed });
  });

  it('one list per connection: a second one is acknowledged and counted, not written', async () => {
    const log: string[] = [];
    let clock = 1_000_000;
    const logged: string[] = [];
    const { socket, session } = start(fakeStore(log), () => clock, new AgentRegistry(), log, logged);
    socket.emit('message', discoverFrame([{ kind: 'http', host: 'a', port: 80 }]), false);
    socket.emit('message', discoverFrame([{ kind: 'http', host: 'b', port: 80 }]), false);
    socket.emit('message', discoverFrame([{ kind: 'http', host: 'c', port: 80 }]), false);
    socket.emit('ping', Buffer.from([0, 0, 0, 10]));
    await session.idle();
    expect(log).toEqual(['sync', 'discovered 1 @5000', 'pong 0000000a']);
    // long after the interval a list on the same connection is still not written
    clock += 10 * INTERIM_AGENT_PARAMS.discoveryMinIntervalMs;
    socket.emit('message', discoverFrame([{ kind: 'http', host: 'd', port: 80 }]), false);
    await session.idle();
    expect(log).toEqual(['sync', 'discovered 1 @5000', 'pong 0000000a']);
    expect(logged.find((l) => l.includes('agents.results_dropped'))).toContain('"discovery_repeated":');
    expect(socket.closedWith).toBeNull();
  });

  it(`a reconnect within ${INTERIM_AGENT_PARAMS.discoveryMinIntervalMs} ms writes nothing (the registry keeps the time like the budget); after it, it writes`, async () => {
    const log: string[] = [];
    const logged: string[] = [];
    let clock = 1_000_000;
    const registry = new AgentRegistry();
    const first = start(fakeStore(log), () => clock, registry, log, logged);
    first.socket.emit('message', discoverFrame([{ kind: 'http', host: 'a', port: 80 }]), false);
    await first.session.idle();
    first.socket.close(1000);
    clock += INTERIM_AGENT_PARAMS.discoveryMinIntervalMs - 1;
    const second = start(fakeStore(log), () => clock, registry, log, logged);
    second.socket.emit('message', discoverFrame([{ kind: 'http', host: 'b', port: 80 }]), false);
    second.socket.emit('ping', Buffer.from([0, 0, 0, 11]));
    await second.session.idle();
    expect(log.filter((l) => l.startsWith('discovered'))).toEqual(['discovered 1 @5000']);
    expect(log).toContain('pong 0000000b');
    second.socket.close(1000);
    clock += 1;
    const third = start(fakeStore(log), () => clock, registry, log, logged);
    third.socket.emit('message', discoverFrame([{ kind: 'http', host: 'c', port: 80 }]), false);
    await third.session.idle();
    expect(log.filter((l) => l.startsWith('discovered'))).toEqual(['discovered 1 @5000', 'discovered 1 @5000']);
    third.socket.close(1000);
  });

  it('a failed write does not start the interval: the list sent again after the reconnect is written', async () => {
    const log: string[] = [];
    const registry = new AgentRegistry();
    const failing = start(fakeStore(log, { writeDiscoveries: () => Promise.reject(new Error('database down')) }), Date.now, registry, log);
    failing.socket.emit('message', discoverFrame([]), false);
    await failing.session.idle();
    expect(failing.socket.closedWith).toBe(AGENT_CLOSE.serverError);
    const again = start(fakeStore(log), Date.now, registry, log);
    again.socket.emit('message', discoverFrame([]), false);
    await again.session.idle();
    expect(log.filter((l) => l.startsWith('discovered'))).toEqual(['discovered 0 @5000']);
    again.socket.close(1000);
  });

  it('a stale list does not start the interval either; an unchanged one does', async () => {
    const registry = new AgentRegistry();
    const outcomes: DiscoveryOutcome[] = ['stale', 'unchanged', 'written'];
    const calls: DiscoveryOutcome[] = [];
    const store = () =>
      fakeStore([], {
        writeDiscoveries: () => {
          const outcome = outcomes.shift() ?? 'written';
          calls.push(outcome);
          return Promise.resolve(outcome);
        },
      });
    for (let i = 0; i < 3; i += 1) {
      const { socket, session } = start(store(), Date.now, registry);
      socket.emit('message', discoverFrame([]), false);
      await session.idle();
      socket.close(1000);
    }
    expect(calls).toEqual(['stale', 'unchanged']);
  });

  it('an empty list is stored (the agent found nothing); a broken envelope is refused with 1008', async () => {
    const log: string[] = [];
    const { socket, session } = start(fakeStore(log), Date.now, new AgentRegistry(), log);
    socket.emit('message', discoverFrame([]), false);
    await session.idle();
    expect(log).toEqual(['sync', 'discovered 0 @5000']);
    socket.emit('message', discoverFrame([], { extra: 1 }), false);
    await session.idle();
    expect(socket.closedWith).toBe(AGENT_CLOSE.policy);
    expect(log).toEqual(['sync', 'discovered 0 @5000']);
  });
});

describe('check.test of a draft (T-410)', () => {
  const TEST: AgentTestRequest = { kind: 'tcp', config: { host: '10.0.0.5', port: 5432 }, envId: ENV, baseUrl: null, timeoutMs: 1000 };
  const answerFrame = (requestId: string, extra: Record<string, unknown> = {}): Buffer =>
    Buffer.from(
      JSON.stringify({
        type: 'test.result',
        request_id: requestId,
        ok: true,
        status: null,
        latency_ms: 4,
        phases: { dns: null, tcp: 4, tls: null, ttfb: null },
        body_preview: null,
        assertions: [],
        error: null,
        ...extra,
      }),
    );
  const sentTests = (socket: FakeSocket): { type: string; request_id: string; check: { id: string; kind: string; targets: unknown; timeout_ms: number } }[] =>
    socket.sent.map((text) => JSON.parse(text) as { type: string; request_id: string; check: { id: string; kind: string; targets: unknown; timeout_ms: number } }).filter((m) => m.type === 'check.test');

  it('never sends a numeric draft without a capability in hello', async () => {
    const { socket, session } = start(fakeStore([]));
    await session.idle();
    const draft = { ...TEST, kind: 'http', config: { method: 'GET', path: '/', expect: { status: 200, json_path: '$.n', lte: 0 } } };
    expect(await session.test(draft)).toMatchObject({ outcome: 'answer', answer: { ok: false, error: 'Нет данных: обновите агента для сравнения чисел в JSON.' } });
    expect(sentTests(socket)).toEqual([]);
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'hello', version: '0.0.0', hostname: 'h', networks: [], json_bounds: true })), false);
    await session.idle();
    const pending = session.test(draft);
    const [sent] = sentTests(socket);
    expect(sent?.check).toMatchObject({ config: { expect: { lte: 0 } } });
    socket.emit('message', answerFrame(sent?.request_id ?? ''), false);
    expect((await pending).outcome).toBe('answer');
    session.close(1000, 'done');
  });

  it('sends check.test with a request id of its own and answers with the test.result of that id', async () => {
    const { socket, session } = start(fakeStore([]));
    await session.idle();
    const pending = session.test(TEST);
    const [sent] = sentTests(socket);
    expect(sent).toMatchObject({ type: 'check.test', check: { kind: 'tcp', targets: [{ env_id: ENV, base_url: null }], timeout_ms: 1000 } });
    expect(sent?.check.id).toBe(sent?.request_id);
    socket.emit('message', answerFrame(sent?.request_id.toUpperCase() ?? ''), false);
    expect(await pending).toEqual({ outcome: 'answer', answer: { ok: true, status: null, latency_ms: 4, phases: { dns: null, tcp: 4, tls: null, ttfb: null }, body_preview: null, assertions: [], error: null } });
    expect(session.testsWaiting).toBe(0);
    expect(socket.closedWith).toBeNull();
  });

  it('a test.result of an id it did not send, or a second one of an answered id, is dropped and the connection stays', async () => {
    const logged: string[] = [];
    vi.useFakeTimers();
    let clock = 1_000_000;
    const { socket, session } = start(fakeStore([]), () => clock, new AgentRegistry(), [], logged);
    await vi.advanceTimersByTimeAsync(0);
    const pending = session.test(TEST);
    const [sent] = sentTests(socket);
    // an answer to another connection's (or another company's) request: never matches here
    socket.emit('message', answerFrame('0190a5b0-0000-7000-8000-00000000ffff', { ok: false }), false);
    expect(session.testsWaiting).toBe(1);
    socket.emit('message', answerFrame(sent?.request_id ?? ''), false);
    expect(await pending).toMatchObject({ outcome: 'answer', answer: { ok: true } });
    socket.emit('message', answerFrame(sent?.request_id ?? ''), false);
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.closedWith).toBeNull();
    // counted, logged as counts (the first at once, the rest when the connection ends)
    clock += 1;
    socket.terminate();
    const drops = logged.filter((line) => line.includes('agents.results_dropped') && line.includes('test_unmatched'));
    expect(drops).toHaveLength(2);
    expect(logged.join('\n')).not.toContain(sent?.request_id ?? 'none');
  });

  it('no answer within the time-out and its grace: timeout; the answer after it is dropped', async () => {
    vi.useFakeTimers();
    const { socket, session } = start(fakeStore([]));
    await vi.advanceTimersByTimeAsync(0);
    const pending = session.test(TEST);
    const [sent] = sentTests(socket);
    await vi.advanceTimersByTimeAsync(TEST.timeoutMs + AGENT_TEST_WAIT_GRACE_MS - 1);
    expect(session.testsWaiting).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ outcome: 'timeout' });
    socket.emit('message', answerFrame(sent?.request_id ?? ''), false);
    expect(session.testsWaiting).toBe(0);
    expect(socket.closedWith).toBeNull();
  });

  it('the signal of the caller ends the wait as timeout; an aborted signal sends nothing', async () => {
    const { socket, session } = start(fakeStore([]));
    await session.idle();
    expect(await session.test(TEST, AbortSignal.abort())).toEqual({ outcome: 'not_connected' });
    expect(sentTests(socket)).toEqual([]);
    const deadline = new AbortController();
    const pending = session.test(TEST, deadline.signal);
    deadline.abort();
    expect(await pending).toEqual({ outcome: 'timeout' });
  });

  it(`at most ${String(MAX_TESTS_WAITING)} tests wait on one connection; more are busy and are not sent`, async () => {
    const { socket, session } = start(fakeStore([]));
    await session.idle();
    const waiting = Array.from({ length: MAX_TESTS_WAITING }, () => session.test(TEST));
    expect(await session.test(TEST)).toEqual({ outcome: 'busy' });
    expect(sentTests(socket)).toHaveLength(MAX_TESTS_WAITING);
    for (const sent of sentTests(socket)) socket.emit('message', answerFrame(sent.request_id), false);
    expect((await Promise.all(waiting)).map((o) => o.outcome)).toEqual(Array.from({ length: MAX_TESTS_WAITING }, () => 'answer'));
    // room again
    const again = session.test(TEST);
    expect(sentTests(socket)).toHaveLength(MAX_TESTS_WAITING + 1);
    socket.close(1000);
    expect(await again).toEqual({ outcome: 'not_connected' });
  });

  it('a draft the protocol cannot carry is invalid and nothing is sent; a closed connection is not_connected', async () => {
    const { socket, session } = start(fakeStore([]));
    await session.idle();
    expect(await session.test({ ...TEST, kind: 'heartbeat' })).toEqual({ outcome: 'invalid' });
    expect(await session.test({ ...TEST, config: { host: 'h' } })).toEqual({ outcome: 'invalid' });
    for (const timeoutMs of [0, 10_001, 1.5, Number.NaN]) expect(await session.test({ ...TEST, timeoutMs })).toEqual({ outcome: 'invalid' });
    expect(sentTests(socket)).toEqual([]);
    // exactly the longest test is sent
    const longest = session.test({ ...TEST, timeoutMs: 10_000 });
    expect(sentTests(socket)).toHaveLength(1);
    socket.terminate();
    expect(await longest).toEqual({ outcome: 'not_connected' });
  });

  it('the connection ending ends every waiting test as not_connected', async () => {
    const { socket, session } = start(fakeStore([]));
    await session.idle();
    const pending = [session.test(TEST), session.test(TEST)];
    socket.terminate();
    expect(await Promise.all(pending)).toEqual([{ outcome: 'not_connected' }, { outcome: 'not_connected' }]);
    expect(await session.test(TEST)).toEqual({ outcome: 'not_connected' });
  });

  it('a test.result that breaks the contract closes the connection like any refused message', async () => {
    const { socket, session } = start(fakeStore([]));
    await session.idle();
    void session.test(TEST);
    const [sent] = sentTests(socket);
    socket.emit('message', answerFrame(sent?.request_id ?? '', { status: 1000 }), false);
    expect(socket.closedWith).toBe(AGENT_CLOSE.policy);
  });
});
