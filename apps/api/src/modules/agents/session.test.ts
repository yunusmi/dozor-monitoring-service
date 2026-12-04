// One agent connection with a stand-in socket and store: order, acknowledgement after storage, refusals, silence, offline judgement.
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../app/logger.ts';
import { INTERIM_AGENT_PARAMS } from './params.ts';
import { AgentCommands } from './commands.ts';
import { AGENT_CLOSE, AgentRegistry } from './registry.ts';
import {
  AgentSession,
  HARD_BYTES_PER_MINUTE,
  HARD_PER_MINUTE,
  MAX_BYTES_PER_MINUTE,
  MAX_PENDING,
  MAX_PENDING_BYTES,
  MAX_PER_MINUTE,
  MAX_RUN_NOW_WAITING,
  PAUSE_BYTES,
  RESUME_BYTES,
  type AgentSocket,
  type SessionStore,
} from './session.ts';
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

function start(store: SessionStore, now: () => number = Date.now, registry = new AgentRegistry(), log: string[] = [], logged: string[] = [], agent = AGENT) {
  const socket = new FakeSocket(log);
  const statuses: string[] = [];
  const session = new AgentSession(socket, agent, '10.0.0.1', {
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

const HEARTBEAT = Buffer.from('{"type":"heartbeat"}');
const MIB = 1024 * 1024;
/** A result frame of about 465 KiB (within the 512 KiB of the protocol). */
const bigFrame = (n = 0): Buffer =>
  Buffer.from(JSON.stringify({ type: 'result', check_id: CHECK, env_id: ENV, ok: false, latency_ms: 1, error: 'x', payload: { n, pad: Array.from({ length: 31 }, () => 'q'.repeat(15_000)) } }));
const OTHER = { agentId: '0190a5b0-0000-7000-8000-0000000000a2', orgId: AGENT.orgId };
const THIRD = { agentId: '0190a5b0-0000-7000-8000-0000000000a3', orgId: AGENT.orgId };

/** Sends `n` copies of `frame`, letting the session handle them every 500 (so only the budget, never MAX_PENDING, is reached). */
async function send(socket: FakeSocket, session: AgentSession, frame: Buffer, n: number): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    socket.emit('message', frame, false);
    if (i % 500 === 499) await session.idle();
  }
  await session.idle();
}

describe('the budget of a minute (T-070 review 2 m1, m2)', () => {
  it('a spent frame budget pauses the socket until the minute is over instead of closing; silence does not count and last_seen_at stays fresh meanwhile', async () => {
    vi.useFakeTimers();
    let clock = 1_000_000;
    const seen = vi.fn(() => Promise.resolve('seen' as const));
    const { socket, session } = start(fakeStore([], { seen }), () => clock);
    await vi.advanceTimersByTimeAsync(0);
    await send(socket, session, HEARTBEAT, MAX_PER_MINUTE - 1);
    expect(socket.pauses).toBe(0);
    // exactly at the budget: this frame is handled, the next ones wait
    socket.emit('message', HEARTBEAT, false);
    expect(socket.pauses).toBe(1);
    expect(session.isPaused).toBe(true);
    await session.idle();
    expect(socket.closedWith).toBeNull();
    seen.mockClear();
    for (let i = 0; i < 5; i += 1) {
      clock += 10_000;
      await vi.advanceTimersByTimeAsync(10_000);
    }
    clock += 9_999;
    await vi.advanceTimersByTimeAsync(9_999);
    expect(socket.terminated).toBe(false);
    expect(seen).toHaveBeenCalledTimes(5);
    expect(socket.resumes).toBe(0);
    clock += 1;
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.resumes).toBe(1);
    expect(session.isPaused).toBe(false);
    // a new minute: read again, with a whole budget, and silence counts again
    socket.emit('message', HEARTBEAT, false);
    await session.idle();
    expect(socket.pauses).toBe(1);
    clock += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.terminated).toBe(true);
  });

  it('a peer that goes on sending after the pause is closed with 1013 at twice the budget, not before; the paused socket is resumed before the close', async () => {
    const clock = 1_000_000;
    const { socket, session } = start(fakeStore([]), () => clock);
    await send(socket, session, HEARTBEAT, HARD_PER_MINUTE);
    expect(socket.pauses).toBe(1);
    expect(socket.closedWith).toBeNull();
    socket.emit('message', HEARTBEAT, false);
    expect(socket.closedWith).toBe(AGENT_CLOSE.tryLater);
    expect(socket.calls).toEqual(['pause', 'resume', `close ${AGENT_CLOSE.tryLater}`]);
  });

  it('a spent byte budget pauses too; the hard cap of bytes closes at twice the budget', async () => {
    const clock = 1_000_000;
    const { socket, session } = start(fakeStore([], { writeResult: () => Promise.resolve('written' as const) }), () => clock);
    const big = bigFrame();
    let frames = 0;
    while (socket.pauses === 0 && frames < 1000) {
      socket.emit('message', big, false);
      frames += 1;
      await session.idle();
    }
    expect(frames).toBe(Math.ceil(MAX_BYTES_PER_MINUTE / big.length));
    expect(socket.closedWith).toBeNull();
    while (socket.closedWith === null && frames < 1000) {
      socket.emit('message', big, false);
      frames += 1;
      await session.idle();
    }
    expect(socket.closedWith).toBe(AGENT_CLOSE.tryLater);
    expect(frames).toBe(Math.floor(HARD_BYTES_PER_MINUTE / big.length) + 1);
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

describe('the backlog of the process (T-070 review 2 m3)', () => {
  it('above the global mark every session pauses (also one without backlog, and one that connects meanwhile); below the low mark all read again', async () => {
    const registry = new AgentRegistry({ pauseBytes: 2 * MIB, resumeBytes: 1 * MIB });
    const release: (() => void)[] = [];
    const slow = fakeStore([], { writeResult: () => new Promise<WriteOutcome>((resolve) => release.push(() => resolve('written'))) });
    const busy = start(slow, Date.now, registry);
    const quiet = start(fakeStore([]), Date.now, registry, [], [], OTHER);
    await quiet.session.idle();
    let sent = 0;
    while (registry.backlogBytes <= 2 * MIB) {
      busy.socket.emit('message', bigFrame(sent), false);
      sent += 1;
    }
    // the busy session is far below its own mark (8 MiB): the pause is the process's
    expect(busy.session.backlogBytes).toBeLessThan(PAUSE_BYTES);
    expect(registry.overloaded).toBe(true);
    expect(busy.session.isPaused).toBe(true);
    expect(quiet.session.isPaused).toBe(true);
    const late = start(fakeStore([]), Date.now, registry, [], [], THIRD);
    expect(late.session.isPaused).toBe(true);
    expect(late.socket.pauses).toBe(1);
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
    for (const one of [busy, quiet, late]) {
      expect(one.session.isPaused).toBe(false);
      expect(one.socket.resumes).toBe(1);
      expect(one.socket.closedWith).toBeNull();
    }
  });

  it('the marks are checked: 0 < resume < pause, finite', () => {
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
