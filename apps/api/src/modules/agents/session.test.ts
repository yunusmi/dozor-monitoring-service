// One agent connection with a stand-in socket and store: order, acknowledgement after storage, refusals, silence, offline judgement.
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../app/logger.ts';
import { INTERIM_AGENT_PARAMS } from './params.ts';
import { AGENT_CLOSE, AgentRegistry } from './registry.ts';
import { AgentSession, MAX_PENDING, type AgentSocket, type SessionStore } from './session.ts';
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
    seen: () => Promise.resolve(true),
    configSync: () => Promise.resolve(SYNC),
    writeResult: async (_agent, message): Promise<WriteOutcome> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      log.push(`stored ${message.payload?.['n'] === undefined ? '' : String(message.payload['n'])}`);
      return 'written';
    },
    markOffline: () => Promise.resolve({ opened: 1, noData: 2, skipped: false }),
    ...overrides,
  };
}

const resultFrame = (n: number): Buffer =>
  Buffer.from(JSON.stringify({ type: 'result', check_id: CHECK, env_id: ENV, ok: false, latency_ms: 1, error: 'x', payload: { n, outcome: 'fail' } }));

function start(store: SessionStore, now: () => number = Date.now, registry = new AgentRegistry(), log: string[] = []) {
  const socket = new FakeSocket(log);
  const statuses: string[] = [];
  const session = new AgentSession(socket, AGENT, '10.0.0.1', {
    store,
    registry,
    logger: createLogger(() => undefined),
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

  it('too many messages waiting closes with 1013', async () => {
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
    const markOffline = vi.fn(() => Promise.resolve({ opened: 1, noData: 0, skipped: false }));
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

  it('a second connection of the same agent replaces the first (4409)', async () => {
    const registry = new AgentRegistry();
    const first = start(fakeStore([]), Date.now, registry);
    const second = start(fakeStore([]), Date.now, registry);
    expect(first.socket.closedWith).toBe(AGENT_CLOSE.replaced);
    expect(second.socket.closedWith).toBeNull();
    registry.disconnect(AGENT.agentId, 'removed');
    expect(second.socket.closedWith).toBe(AGENT_CLOSE.removed);
    registry.stop();
  });
});
