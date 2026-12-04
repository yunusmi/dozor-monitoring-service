// One agent connection with a stand-in socket and store: order, acknowledgement after storage, refusals, silence, offline judgement.
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../app/logger.ts';
import { INTERIM_AGENT_PARAMS } from './params.ts';
import { AGENT_CLOSE, AgentRegistry } from './registry.ts';
import { AgentSession, MAX_BYTES_PER_MINUTE, MAX_PENDING, MAX_PENDING_BYTES, PAUSE_BYTES, RESUME_BYTES, type AgentSocket, type SessionStore } from './session.ts';
import type { BuiltSync, WriteOutcome } from './store.ts';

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
  }
  resume(): void {
    this.resumes += 1;
  }
  send(data: string): void {
    this.sent.push(data);
    this.log.push('sync');
  }
  pong(data: Buffer): void {
    this.log.push(`pong ${data.toString('hex')}`);
  }
  close(code: number): void {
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
    connected: () => Promise.resolve({ wasOffline: true, closed: 1 }),
    seen: () => Promise.resolve('seen' as const),
    configSync: () => Promise.resolve(SYNC),
    writeResult: async (_agent, message): Promise<WriteOutcome> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const n = message.payload?.['n'];
      log.push(`stored ${typeof n === 'number' ? n : ''}`);
      return 'written';
    },
    markOffline: () => Promise.resolve({ opened: 1, noData: 2, skipped: false, lastSeenAt: 0 }),
    ...overrides,
  };
}

const resultFrame = (n: number): Buffer =>
  Buffer.from(JSON.stringify({ type: 'result', check_id: CHECK, env_id: ENV, ok: false, latency_ms: 1, error: 'x', payload: { n, outcome: 'fail' } }));

function start(store: SessionStore, now: () => number = Date.now, registry = new AgentRegistry(), log: string[] = [], logged: string[] = []) {
  const socket = new FakeSocket(log);
  const statuses: string[] = [];
  const session = new AgentSession(socket, AGENT, '10.0.0.1', {
    store,
    registry,
    logger: createLogger((_level, line) => logged.push(line)),
    params: INTERIM_AGENT_PARAMS,
    now,
    onStatus: (_agent, status) => statuses.push(status),
  });
  session.start();
  return { socket, session, statuses, registry };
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
    const markOffline = vi.fn(() => Promise.resolve({ opened: 1, noData: 0, skipped: false, lastSeenAt: 0 }));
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

  it('the frames per minute are bounded (pings count too)', () => {
    let clock = 0;
    const { socket } = start(fakeStore([]), () => clock);
    const ping = Buffer.alloc(125);
    let pings = 0;
    while (socket.closedWith === null && pings < 30_000) {
      socket.emit('ping', ping);
      pings += 1;
      clock += 1;
    }
    expect(socket.closedWith).toBe(AGENT_CLOSE.tryLater);
    expect(pings).toBeLessThanOrEqual(25_001);
  });

  it('the bytes per minute are bounded: a flood of large frames is closed even when each is handled at once', async () => {
    const clock = 1_000_000;
    const { socket, session } = start(fakeStore([], { writeResult: () => Promise.resolve('written' as const) }), () => clock);
    const big = Buffer.from(JSON.stringify({ type: 'result', check_id: CHECK, env_id: ENV, ok: false, latency_ms: 1, error: 'x', payload: { pad: Array.from({ length: 31 }, () => 'q'.repeat(15_000)) } }));
    let frames = 0;
    while (socket.closedWith === null && frames < 1000) {
      socket.emit('message', big, false);
      frames += 1;
      await session.idle();
    }
    expect(socket.closedWith).toBe(AGENT_CLOSE.tryLater);
    expect(frames).toBe(Math.floor(MAX_BYTES_PER_MINUTE / big.length) + 1);
  });

  it('a heartbeat that finds the agent offline (judged by another process) reports it online again', async () => {
    let clock = 1_000_000;
    const { socket, session, statuses } = start(fakeStore([], { connected: () => Promise.resolve({ wasOffline: false, closed: 0 }), seen: () => Promise.resolve('back_online' as const) }), () => clock);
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

  it('a skipped offline judgement is judged again when the stored time is the own write of the session', async () => {
    vi.useFakeTimers();
    let clock = 1_000_000;
    const replies = [
      // connected() of this session stored a time 2 s after the session's last frame: skipped, judged again later
      { opened: 0, noData: 0, skipped: true, lastSeenAt: 1_002_000 },
      { opened: 1, noData: 0, skipped: false, lastSeenAt: 1_002_000 },
    ];
    const markOffline = vi.fn(() => Promise.resolve(replies.shift() ?? { opened: 0, noData: 0, skipped: true, lastSeenAt: null }));
    const { socket, statuses } = start(fakeStore([], { markOffline, connected: () => Promise.resolve({ wasOffline: false, closed: 0 }) }), () => clock);
    await vi.advanceTimersByTimeAsync(0);
    socket.close(1000);
    clock += 61_000;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(markOffline).toHaveBeenCalledTimes(1);
    clock += 2_000;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(markOffline).toHaveBeenCalledTimes(2);
    expect(statuses).toEqual(['offline']);
  });

  it('a skipped judgement whose stored time is far later belongs to another connection: not judged again here', async () => {
    vi.useFakeTimers();
    let clock = 1_000_000;
    const markOffline = vi.fn(() => Promise.resolve({ opened: 0, noData: 0, skipped: true, lastSeenAt: 1_050_000 }));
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
