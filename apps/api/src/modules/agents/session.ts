// One connection of an agent, after its token was accepted at the upgrade (gateway.ts).
//
// Acknowledgement (T-071 review A): the agent acknowledges a batch of results by a ping and keeps them until the pong arrives. The
// WebSocket of the gateway is created with autoPong false, and the pong is sent here only after every message received before the ping
// has been handled: a result is in the database (or refused for good) before its pong leaves. A result that cannot be stored (the
// database fails) ends the connection with 1011 instead: no pong, the agent sends its batch again after reconnecting, and the server
// de-duplicates on (check_id, env_id, agent, at). So a pong means storage, never only "read".
//
// Messages are handled one after another, in order. What waits is bounded by count and by bytes: above PAUSE_BYTES the socket stops
// reading (TCP pushes back on the agent) until the backlog is below RESUME_BYTES; above MAX_PENDING messages or MAX_PENDING_BYTES the
// connection closes with 1013. A budget per minute (messages and bytes) bounds parsing and transactions over time. A connection without any frame for lostAfterMs (the agent beats every 15 s) is dropped; the agent is then judged offline
// by its stored last_seen_at (store.markOffline) after the same time.
import type { Logger } from '../../app/index.ts';
import type { AgentParams } from './params.ts';
import { decodeAgentMessage } from './protocol.ts';
import { AGENT_CLOSE, type AgentRegistry, type LiveConnection } from './registry.ts';
import type { AgentPrincipal, AgentStore, SeenOutcome, WriteOutcome } from './store.ts';

/** The part of a ws WebSocket the session uses. */
export interface AgentSocket {
  readonly readyState: number;
  send(data: string): void;
  pong(data: Buffer): void;
  close(code: number, reason: string): void;
  terminate(): void;
  /** Stops reading from the socket (ws 8). */
  pause(): void;
  resume(): void;
  on(event: 'message', listener: (data: unknown, isBinary: boolean) => void): unknown;
  on(event: 'ping', listener: (data: Buffer) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
}

const OPEN = 1;
// What a real agent needs: at most 500 results and 4 MiB in flight before it waits for a pong (apps/agent connection.ts WINDOW_COUNT,
// WINDOW_BYTES), one ping per batch of 100. Its config.sync has at most MAX_AGENT_CHECKS (5000) checks; with two environments each at
// the shortest interval (30 s) that is 20,000 results a minute at the very most, typically a few KiB each (payload cut by the agent).
/** Messages waiting at most (the window of the agent plus its pings, with room). */
export const MAX_PENDING = 600;
/** Bytes of waiting frames above which the socket is paused, and below which it reads again. */
export const PAUSE_BYTES = 8 * 1024 * 1024;
export const RESUME_BYTES = 4 * 1024 * 1024;
/** Bytes of waiting frames at which the connection is closed (1013): the agent did not respect the pause. */
export const MAX_PENDING_BYTES = 16 * 1024 * 1024;
/** Frames per minute: 20,000 results of the largest agent, its pings (one per 100 results) and heartbeats, with 20 % room. */
export const MAX_PER_MINUTE = 25_000;
/** Bytes per minute: the 20,000 results at 3 KiB on average, with room; a flood of 512 KiB frames hits this after 128 of them. */
export const MAX_BYTES_PER_MINUTE = 64 * 1024 * 1024;
/** Heartbeats are written at most this often (the agent beats every 15 s). */
const SEEN_EVERY_MS = 10_000;
/** Dropped results are logged at most once per this interval, as counts. */
const DROP_LOG_EVERY_MS = 60_000;
/** A stored last_seen_at this close to the session's last frame is the session's own write (offline judgement, session.ts ended). */
const OWN_WRITE_TOLERANCE_MS = 5_000;

/** What a session needs of the store. */
export type SessionStore = Pick<AgentStore, 'connected' | 'seen' | 'configSync' | 'writeResult' | 'markOffline'>;

export interface SessionDeps {
  readonly store: SessionStore;
  readonly registry: AgentRegistry;
  readonly logger: Logger;
  readonly params: AgentParams;
  readonly now: () => number;
  /** A committed status change (online/offline) for the realtime feed. */
  readonly onStatus?: (agent: AgentPrincipal, status: 'online' | 'offline', at: number) => void;
}

function bytesOf(data: unknown): Buffer | null {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data) && data.every((part) => Buffer.isBuffer(part))) return Buffer.concat(data);
  return null;
}

export class AgentSession implements LiveConnection {
  private chain: Promise<void> = Promise.resolve();
  private pending = 0;
  private pendingBytes = 0;
  private paused = false;
  private closed = false;
  private windowStart = 0;
  private windowCount = 0;
  private windowBytes = 0;
  private readonly dropped = new Map<string, number>();
  private lastDropLog = 0;
  private lastFrame: number;
  private lastSeenWrite = 0;
  private silence: NodeJS.Timeout | null = null;
  private resync: NodeJS.Timeout | null = null;
  private lastSync: string | null = null;
  /** Outcomes of results, for logs and tests. */
  readonly counts = new Map<WriteOutcome | 'refused', number>();

  constructor(
    private readonly socket: AgentSocket,
    readonly agent: AgentPrincipal,
    private readonly ip: string | null,
    private readonly deps: SessionDeps,
  ) {
    this.lastFrame = deps.now();
  }

  start(): void {
    this.deps.registry.add(this.agent.agentId, this);
    this.socket.on('message', (data, isBinary) => this.received(data, isBinary));
    this.socket.on('ping', (data) => this.pinged(data));
    this.socket.on('close', () => this.ended());
    this.armSilence();
    this.enqueue(async () => {
      const at = this.deps.now();
      const state = await this.deps.store.connected(this.agent, this.ip, at);
      if (state === null) {
        this.close(AGENT_CLOSE.removed, 'removed');
        return;
      }
      this.lastSeenWrite = at;
      if (state.wasOffline) this.deps.onStatus?.(this.agent, 'online', at);
      await this.sync();
    }, 0);
    this.resync = setInterval(() => this.enqueue(() => this.sync(), 0), this.deps.params.resyncMs);
    this.resync.unref();
  }

  close(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.socket.readyState === OPEN) this.socket.close(code, reason);
    else this.socket.terminate();
  }

  /** Resolves when everything received so far has been handled (tests). */
  idle(): Promise<void> {
    return this.chain;
  }

  private count(key: WriteOutcome | 'refused'): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }

  private armSilence(): void {
    if (this.silence !== null) clearTimeout(this.silence);
    this.silence = setTimeout(() => {
      this.deps.logger.warn('agents.connection_silent', { agentId: this.agent.agentId });
      this.socket.terminate();
    }, this.deps.params.lostAfterMs);
    this.silence.unref();
  }

  /** Bytes of frames received and not handled yet (tests). */
  get backlogBytes(): number {
    return this.pendingBytes;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** Accounts one frame of `size` bytes; false when the connection was closed for it. */
  private frame(size: number): boolean {
    if (this.closed) return false;
    const now = this.deps.now();
    this.lastFrame = now;
    this.armSilence();
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now;
      this.windowCount = 0;
      this.windowBytes = 0;
    }
    this.windowCount += 1;
    this.windowBytes += size;
    const flooded = this.windowCount > MAX_PER_MINUTE || this.windowBytes > MAX_BYTES_PER_MINUTE;
    if (flooded || this.pending >= MAX_PENDING || this.pendingBytes + size > MAX_PENDING_BYTES) {
      this.deps.logger.warn('agents.too_many_messages', { agentId: this.agent.agentId, flooded });
      this.close(AGENT_CLOSE.tryLater, 'too many messages');
      return false;
    }
    return true;
  }

  /** Queues `work`; `size` bytes of the frame it came from count as waiting until it is done. */
  private enqueue(work: () => Promise<void>, size: number): void {
    this.pending += 1;
    this.pendingBytes += size;
    if (!this.paused && this.pendingBytes > PAUSE_BYTES && !this.closed) {
      this.paused = true;
      this.socket.pause();
    }
    this.chain = this.chain
      .then(async () => {
        if (!this.closed) await work();
      })
      .catch((error: unknown) => {
        // Nothing after a failure is acknowledged: the connection ends, the agent sends again.
        this.deps.logger.error('agents.handling_failed', error);
        this.close(AGENT_CLOSE.serverError, 'server error');
      })
      .finally(() => {
        this.pending -= 1;
        this.pendingBytes -= size;
        if (this.paused && this.pendingBytes < RESUME_BYTES) {
          this.paused = false;
          if (!this.closed) this.socket.resume();
        }
      });
  }

  /** A result that was not stored (not assigned, out of time): counted, logged as counts at most once per interval. */
  private noteDropped(reason: string, now: number): void {
    this.dropped.set(reason, (this.dropped.get(reason) ?? 0) + 1);
    if (now - this.lastDropLog >= DROP_LOG_EVERY_MS) this.flushDropped(now);
  }

  private flushDropped(now: number): void {
    if (this.dropped.size === 0) return;
    this.lastDropLog = now;
    this.deps.logger.info('agents.results_dropped', { agentId: this.agent.agentId, ...Object.fromEntries(this.dropped) });
    this.dropped.clear();
  }

  private comeBack(outcome: SeenOutcome, at: number): void {
    if (outcome === 'gone') this.close(AGENT_CLOSE.removed, 'removed');
    else if (outcome === 'back_online') this.deps.onStatus?.(this.agent, 'online', at);
  }

  private received(data: unknown, isBinary: boolean): void {
    const bytes = bytesOf(data);
    const size = bytes === null ? 0 : bytes.length;
    if (!this.frame(size)) return;
    const decoded = bytes === null ? ({ ok: false, reason: 'binary' } as const) : decodeAgentMessage(bytes, isBinary);
    if (!decoded.ok) {
      // A message that does not pass the protocol is a broken or hostile agent: no partial reading, the connection ends.
      this.count('refused');
      this.deps.logger.warn('agents.message_refused', { agentId: this.agent.agentId, reason: decoded.reason });
      this.close(AGENT_CLOSE.policy, 'message refused');
      return;
    }
    const at = this.deps.now();
    const message = decoded.message;
    switch (message.type) {
      case 'result':
        this.enqueue(async () => {
          const outcome = await this.deps.store.writeResult(this.agent, message, at, decoded.droppedKeys);
          this.count(outcome);
          if (outcome !== 'written' && outcome !== 'duplicate' && outcome !== 'extra_run') this.noteDropped(outcome, at);
          await this.seen(at);
        }, size);
        return;
      case 'hello':
        this.enqueue(async () => {
          this.lastSeenWrite = at;
          this.comeBack(await this.deps.store.seen(this.agent, at, message.version), at);
        }, size);
        return;
      case 'heartbeat':
        this.enqueue(() => this.seen(at), size);
        return;
      case 'discover.result':
        // Discovery (T-074) is not stored by this gateway yet: accepted and counted only.
        this.deps.logger.info('agents.discovery_ignored', { agentId: this.agent.agentId, items: message.items.length });
        return;
    }
  }

  private async seen(at: number): Promise<void> {
    if (at - this.lastSeenWrite < SEEN_EVERY_MS) return;
    this.lastSeenWrite = at;
    this.comeBack(await this.deps.store.seen(this.agent, at), at);
  }

  private pinged(data: Buffer): void {
    if (!this.frame(data.length)) return;
    // The pong only after everything received before the ping was handled (stored).
    this.enqueue(() => {
      if (this.socket.readyState === OPEN) this.socket.pong(data);
      return Promise.resolve();
    }, data.length);
  }

  private async sync(): Promise<void> {
    const built = await this.deps.store.configSync(this.agent);
    if (built === null) {
      this.close(AGENT_CLOSE.removed, 'removed');
      return;
    }
    if (built.skipped > 0) this.deps.logger.warn('agents.checks_skipped', { agentId: this.agent.agentId, count: built.skipped });
    const text = JSON.stringify(built.message);
    if (text === this.lastSync) return;
    if (Buffer.byteLength(text, 'utf8') > 16 * 1024 * 1024) {
      // The agent would refuse it whole; it keeps its last configuration instead.
      this.deps.logger.error('agents.sync_too_large', new RangeError('config.sync above 16 MiB'));
      return;
    }
    this.lastSync = text;
    if (this.socket.readyState === OPEN) this.socket.send(text);
  }

  private ended(): void {
    this.closed = true;
    if (this.silence !== null) clearTimeout(this.silence);
    if (this.resync !== null) clearInterval(this.resync);
    this.flushDropped(this.deps.now());
    this.deps.registry.remove(this.agent.agentId, this);
    // Judged offline once it has been silent longer than the threshold, by the stored last_seen_at (another connection keeps it fresh).
    this.judgeLater(this.lastFrame);
  }

  /**
   * An offline judgement at `seenAt` + the threshold. A skip ("seen too recently") is judged again when the stored time is this
   * session's own (its connection or its last frames were written after the timer was set); a later time belongs to another
   * connection, which judges it itself when it ends.
   */
  private judgeLater(seenAt: number): void {
    const wait = seenAt + this.deps.params.lostAfterMs + 1000 - this.deps.now();
    this.deps.registry.later(wait, async () => {
      try {
        const at = this.deps.now();
        const report = await this.deps.store.markOffline(this.agent, at);
        if (!report.skipped) {
          this.deps.logger.info('agents.offline', { agentId: this.agent.agentId, opened: report.opened, noData: report.noData });
          this.deps.onStatus?.(this.agent, 'offline', at);
          return;
        }
        const stored = report.lastSeenAt;
        if (stored !== null && stored > seenAt && stored <= this.lastFrame + OWN_WRITE_TOLERANCE_MS) {
          this.judgeLater(stored);
        }
      } catch (error) {
        this.deps.logger.error('agents.offline_failed', error);
      }
    });
  }
}
