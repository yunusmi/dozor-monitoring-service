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
// connection closes with 1013. The budget of the agent over time (budget.ts, kept per agent in the registry) bounds parsing and
// transactions: an agent ahead of its rate is paused for the time its rate needs (250 ms to MAX_PAUSE_MS), so an agent replaying its
// buffer after an outage is metered, never dropped (T-070 review 2 m1); only a debt of a whole burst closes with 1013. Above the
// registry's global mark, a session pauses once its waiting frames and its results waiting for their confirm reach the fair share
// (registry.fairShare, fixed: the low mark divided by the connection cap) and reads again when they have drained below half of it
// (T-218 review 2, T-318). A pause lasts as long as the session's own store or confirms need, and a quiet session (below the share)
// is never paused. The bytes of the process are bounded as registry.ts says: pauseBytes + cap x (share + frame) + frame for the
// frames, about a quarter of the heap, plus the unconfirmed results (at most MAX_IN_FLIGHT_BYTES, 16 MiB, in all). A process holding
// registry.maxConnections refuses the connection before the upgrade (gateway.ts, 503); start() ends one that raced past it with
// terminate(), so the agent's first burst is never read. Every pause but those that wait
// for the store is far below the agent's pong timeout (budget.ts AGENT_PONG_TIMEOUT_MS): a paused socket reads no ping.
// A connection without any frame for lostAfterMs (the agent beats every 15 s) is dropped, paused or not; the agent is then judged
// offline by its stored last_seen_at (store.markOffline) after the same time. last_seen_at is the database clock at the write of a real frame
// (store.connected / seen, T-246), never a time of this process; the session compares it only with what the store returned to it before.
//
// Results with a broker (T-215, handoff.ts): a result is read here and published to the worker; its work in the queue ends once the
// broker has the publish, not the confirm, so the next results are published without waiting (in order, on one channel). The pong of a
// ping waits until every result received before it is confirmed; a publish that fails (not connected, nacked, returned, timed out)
// closes the connection with 1011 and no pong. Results waiting for their confirm are bounded per connection (MAX_UNCONFIRMED,
// MAX_UNCONFIRMED_BYTES, one message of at most 64 KiB may pass it): beyond that the queue waits for confirms. Their bytes count in
// the registry like waiting frames, and toward the fair share of the session (updateGlobal, T-318).
import { randomUUID } from 'node:crypto';
import { needsJsonBounds, supportsJsonBounds, UPDATE_AGENT } from '@dozor/core/checks';
import { CheckRunNow } from '@dozor/contracts/agent-protocol';
import type { Logger } from '../../app/index.ts';
import { type AgentTestOutcome, type AgentTestRequest, answerOf, checkTestText, MAX_TESTS_WAITING, testWaitMs } from './check-test.ts';
import type { AgentParams } from './params.ts';
import { decodeAgentMessage } from './protocol.ts';
import { discoveriesOf } from './discoveries.ts';
import type { AgentBudget } from './budget.ts';
import { AGENT_CLOSE, type AgentRegistry, type LiveConnection, type RunNowOutcome } from './registry.ts';
import { type AgentPrincipal, type AgentStore, type BuiltSync, MAX_SYNC_BYTES, type SeenResult, type WriteOutcome } from './store.ts';
import { ResultsUnavailableError, type ResultSink } from './handoff.ts';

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
/** run_now requests waiting on one connection at most; more are answered `busy` (the caller's endpoint limits its rate itself). */
export const MAX_RUN_NOW_WAITING = 20;
/** Results handed to the broker and not confirmed yet, per connection, at most (the agent's window is 500 results). */
export const MAX_UNCONFIRMED = 500;
/** Bytes of messages handed to the broker and not confirmed yet, per connection, at most (one message may pass it). */
export const MAX_UNCONFIRMED_BYTES = 256 * 1024;
/** Heartbeats are written at most this often (the agent beats every 15 s). */
const SEEN_EVERY_MS = 10_000;
/** Dropped results are logged at most once per this interval, as counts. */
const DROP_LOG_EVERY_MS = 60_000;

/** What a session needs of the store. */
export type SessionStore = Pick<AgentStore, 'connected' | 'seen' | 'configSync' | 'writeResult' | 'markOffline' | 'writeDiscoveries' | 'suggestTrafficDeps'>;

export interface SessionDeps {
  readonly store: SessionStore;
  readonly registry: AgentRegistry;
  readonly logger: Logger;
  readonly params: AgentParams;
  readonly now: () => number;
  /**
   * A committed status change (online/offline) for the realtime feed. `at` is the database time the store wrote (T-287, from the T-246
   * review): the last_seen_at of the connection or frame that brought the agent back, so the panel's event time matches the stored
   * times; for an offline judgement the time of the judgement (markOffline judgedAt, the started_at of its incidents).
   */
  readonly onStatus?: (agent: AgentPrincipal, status: 'online' | 'offline', at: number) => void;
  /** Where results go (T-215, handoff.ts): the broker for the worker. Absent: store.writeResult (no broker, no incident engine). */
  readonly results?: ResultSink;
}

/** The id of a check of a built config.sync (its items passed the contract AgentCheck). */
function idOf(check: unknown): string | null {
  return typeof check === 'object' && check !== null && 'id' in check && typeof check.id === 'string' ? check.id.toLowerCase() : null;
}

function bytesOf(data: unknown): Buffer | null {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data) && data.every((part) => Buffer.isBuffer(part))) return Buffer.concat(data);
  return null;
}

export class AgentSession implements LiveConnection {
  private chain: Promise<void> = Promise.resolve();
  /** Frames of the agent waiting (work of the server itself is not counted). */
  private pending = 0;
  private runNowWaiting = 0;
  private pendingBytes = 0;
  /** Reasons to stop reading: the own backlog, the budget over time, the process's backlog (globalPaused). */
  private backlogPaused = false;
  private budgetPaused = false;
  private globalPaused = false;
  /** Whether socket.pause() is in force. */
  private paused = false;
  private budgetTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly budget: AgentBudget;
  /** config.sync builds started, and the last one's result (run_now shares a build started after it was asked). */
  private syncsStarted = 0;
  private jsonBounds: boolean | null = null;
  private lastBuilt: { readonly seq: number; readonly result: BuiltSync | 'too_large' } | null = null;
  private readonly dropped = new Map<string, number>();
  private lastDropLog = 0;
  private lastFrame: number;
  private lastSeenWrite = 0;
  /** The last last_seen_at this session stored (database clock, as the store returned it); null before the first write. */
  private stored: number | null = null;
  /** The last_seen_at connected() stored for this connection (database clock): the order of its discover.result lists (T-252). */
  private connectedAt: number | null = null;
  /** A discover.result was taken on this connection: at most one list per connection is written (T-252 review). */
  private discoveryTaken = false;
  private silence: NodeJS.Timeout | null = null;
  private resync: NodeJS.Timeout | null = null;
  private lastSync: string | null = null;
  /** Results handed to the broker, until confirmed (true) or failed (false); each removes itself when settled. */
  private readonly unconfirmed = new Set<Promise<boolean>>();
  private unconfirmedBytes = 0;
  /** Outcomes of results, for logs and tests. */
  readonly counts = new Map<WriteOutcome | 'queued' | 'refused', number>();
  /** `check.test` requests sent on this connection and waiting for their `test.result`, by the request id made here (T-410). */
  private readonly tests = new Map<string, (outcome: AgentTestOutcome) => void>();

  constructor(
    private readonly socket: AgentSocket,
    readonly agent: AgentPrincipal,
    private readonly ip: string | null,
    private readonly deps: SessionDeps,
  ) {
    this.lastFrame = deps.now();
    this.budget = deps.registry.budgetOf(agent.agentId, this.lastFrame);
  }

  start(): void {
    if (!this.deps.registry.add(this.agent.agentId, this)) {
      // The process is full (registry.maxConnections), and the check of the upgrade was raced: nothing is read, stored or judged for
      // this one. terminate(), not close(1013): the agent reads 1006 as any lost connection and retries after its backoff, and a
      // close handshake would leave the socket reading the agent's first burst.
      const now = this.deps.now();
      const count = this.deps.registry.noteRefused(now);
      if (count !== null) this.deps.logger.warn('agents.connections_refused', { count, max: this.deps.registry.maxConnections });
      this.closed = true;
      this.socket.terminate();
      return;
    }
    this.socket.on('message', (data, isBinary) => this.received(data, isBinary));
    this.socket.on('ping', (data) => this.pinged(data));
    this.socket.on('close', () => this.ended());
    this.armSilence();
    // A process above its global mark accepts the connection but reads nothing of it until the backlog is down.
    this.updatePause();
    this.enqueue(async () => {
      const at = this.deps.now();
      const state = await this.deps.store.connected(this.agent, this.ip);
      if (state === null) {
        this.close(AGENT_CLOSE.removed, 'removed');
        return;
      }
      this.stored = state.lastSeenAt;
      this.connectedAt = state.lastSeenAt;
      this.lastSeenWrite = at;
      if (state.wasOffline) this.deps.onStatus?.(this.agent, 'online', state.lastSeenAt);
      await this.sync();
    }, 0, false);
    this.resync = setInterval(() => this.enqueue(async () => void (await this.sync()), 0, false), this.deps.params.resyncMs);
    this.resync.unref();
  }

  close(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.clearPauseTimers();
    this.endTests();
    if (this.socket.readyState === OPEN) {
      // m2: ws waits for the agent's close frame (30 s) and reads nothing of a paused socket: read again, so the code still reaches the
      // agent and the agent's answer is read; frames after it are dropped by frame() (closed).
      if (this.paused) {
        this.paused = false;
        this.socket.resume();
      }
      this.socket.close(code, reason);
    } else {
      this.socket.terminate();
    }
  }

  pressureChanged(): void {
    this.updatePause();
  }

  /**
   * `check.run_now` of one check (commands.ts), in the order of the connection. The check must be in the config.sync of this agent as
   * built now (the same statement, scope and contract checks as every sync): a new sync is sent first when it changed, so the agent
   * knows the check it is asked to run. Requests waiting together share one build: a build started after a request was made is as
   * fresh as one of its own.
   *
   * `signal` (T-360) aborts at the deadline of a request of another process: the wait in the queue and the build may outlast it, so it
   * is checked when the turn of the request comes (no build is started for it) and again right before `check.run_now` is sent; aborted
   * means `not_connected` and nothing sent (a config.sync that changed is still sent: the agent needs it anyway).
   */
  async runNow(checkId: string, signal?: AbortSignal): Promise<RunNowOutcome> {
    const parsed = CheckRunNow.safeParse({ type: 'check.run_now', check_id: checkId });
    if (!parsed.success) return 'not_assigned';
    // Read each time (a function, so that no narrowing survives the awaits between the checks).
    const expired = (): boolean => signal?.aborted === true;
    if (this.closed || expired()) return 'not_connected';
    if (this.runNowWaiting >= MAX_RUN_NOW_WAITING) return 'busy';
    this.runNowWaiting += 1;
    const id = parsed.data.check_id.toLowerCase();
    const askedAt = this.syncsStarted;
    const box: { outcome: RunNowOutcome; failure: { readonly error: unknown } | null } = { outcome: 'not_connected', failure: null };
    await this.queue(async () => {
      try {
        if (expired()) return;
        const shared = this.lastBuilt !== null && this.lastBuilt.seq > askedAt ? this.lastBuilt.result : null;
        const built = shared ?? (await this.sync());
        if (built === 'too_large') {
          box.outcome = 'sync_too_large';
          return;
        }
        if (built === 'gone' || this.closed || this.socket.readyState !== OPEN) return;
        if (!built.message.checks.some((check) => idOf(check) === id)) {
          box.outcome = 'not_assigned';
          return;
        }
        // The deadline passed while waiting or building: nobody waits for the answer, and a run sent now would only take the cooldown.
        if (expired()) return;
        this.socket.send(JSON.stringify({ type: 'check.run_now', check_id: id }));
        box.outcome = 'sent';
      } catch (error) {
        // A failure of the caller's request: the connection and its acknowledgements are not concerned.
        box.failure = { error };
      } finally {
        this.runNowWaiting -= 1;
      }
    }, 0, false);
    if (box.failure !== null) throw box.failure.error;
    return box.outcome;
  }

  /**
   * `check.test` of a draft (T-410, check-test.ts), sent at once (it needs nothing of config.sync, so it does not wait in the queue
   * of the connection). The request id is made here for this request: only the `test.result` of that id ON THIS CONNECTION answers
   * it, so an answer of another agent (of any company) or a late one never matches. At most MAX_TESTS_WAITING wait at once; each
   * waits testWaitMs at most, less when `signal` aborts.
   */
  test(request: AgentTestRequest, signal?: AbortSignal): Promise<AgentTestOutcome> {
    if (this.closed || signal?.aborted === true || this.socket.readyState !== OPEN) return Promise.resolve({ outcome: 'not_connected' });
    if (request.kind === 'http' && needsJsonBounds(request.config) && this.jsonBounds !== true) {
      return Promise.resolve({ outcome: 'answer', answer: {
        ok: false, status: null, latency_ms: null, phases: { dns: null, tcp: null, tls: null, ttfb: null },
        body_preview: null, assertions: [], error: UPDATE_AGENT,
      } });
    }
    if (this.tests.size >= MAX_TESTS_WAITING) return Promise.resolve({ outcome: 'busy' });
    const requestId = randomUUID();
    const text = checkTestText(requestId, request);
    if (text === null) return Promise.resolve({ outcome: 'invalid' });
    return new Promise<AgentTestOutcome>((resolve) => {
      const armed: { timer: NodeJS.Timeout | null; onAbort: (() => void) | null } = { timer: null, onAbort: null };
      const finish = (outcome: AgentTestOutcome): void => {
        if (this.tests.get(requestId) !== finish) return;
        this.tests.delete(requestId);
        if (armed.timer !== null) clearTimeout(armed.timer);
        if (armed.onAbort !== null) signal?.removeEventListener('abort', armed.onAbort);
        resolve(outcome);
      };
      const onAbort = (): void => finish({ outcome: 'timeout' });
      this.tests.set(requestId, finish);
      armed.onAbort = onAbort;
      armed.timer = setTimeout(onAbort, testWaitMs(request.timeoutMs));
      armed.timer.unref();
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        this.socket.send(text);
      } catch (error) {
        // The socket is going away: the connection's close settles the others.
        this.deps.logger.warn('agents.test_send_failed', { agentId: this.agent.agentId, reason: error instanceof Error ? error.name : typeof error });
        finish({ outcome: 'not_connected' });
      }
    });
  }

  /** `check.test` requests waiting for their answer (tests). */
  get testsWaiting(): number {
    return this.tests.size;
  }

  /** Every waiting test ends `not_connected`: their answers can no longer come on this connection. */
  private endTests(): void {
    for (const finish of [...this.tests.values()]) finish({ outcome: 'not_connected' });
  }

  /** Resolves when everything received so far has been handled (tests). */
  idle(): Promise<void> {
    return this.chain;
  }

  private count(key: WriteOutcome | 'queued' | 'refused'): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }

  private armSilence(): void {
    if (this.silence !== null) clearTimeout(this.silence);
    this.silence = null;
    // Counted also while paused: every pause but the own backlog's is far shorter than lostAfterMs, and a dead agent behind a paused
    // socket must be dropped (and judged offline) as any other.
    if (this.closed) return;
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

  /** The socket reads or not, by the three reasons. */
  private updatePause(): void {
    if (this.closed) return;
    this.updateGlobal();
    const want = this.backlogPaused || this.budgetPaused || this.globalPaused;
    if (want === this.paused) return;
    this.paused = want;
    if (want) this.socket.pause();
    else this.socket.resume();
  }

  /**
   * The process's backlog (T-218 review 2): above the mark this session stops reading once what it holds (its own waiting frames and
   * its results waiting for their confirm, T-318) reaches the fair share, and reads again once that has drained below half of it (or
   * the process is below its low mark). Tied to the own queue and confirms only (each confirm settles within the handoff's confirm
   * timeout): never a timer, so the process's backlog stays within the bound of registry.ts however long the overload lasts.
   */
  private updateGlobal(): void {
    const registry = this.deps.registry;
    if (!registry.overloaded) {
      this.globalPaused = false;
      return;
    }
    const share = registry.fairShare;
    // What the session holds: frames waiting, and results handed to the broker and not confirmed yet (T-318). Both count in the registry.
    const held = this.pendingBytes + this.unconfirmedBytes;
    if (this.globalPaused) this.globalPaused = held >= share / 2;
    else this.globalPaused = held >= share;
  }

  private clearPauseTimers(): void {
    if (this.budgetTimer !== null) clearTimeout(this.budgetTimer);
    this.budgetTimer = null;
  }

  /** Accounts one frame of `size` bytes; false when the connection was closed for it (or is closed). */
  private frame(size: number): boolean {
    if (this.closed) return false;
    const now = this.deps.now();
    this.lastFrame = now;
    this.armSilence();
    const verdict = this.budget.take(size, now);
    const flooded = verdict === 'hard';
    if (flooded || this.pending >= MAX_PENDING || this.pendingBytes + size > MAX_PENDING_BYTES) {
      this.deps.logger.warn('agents.too_many_messages', { agentId: this.agent.agentId, flooded });
      this.close(AGENT_CLOSE.tryLater, 'too many messages');
      return false;
    }
    if (verdict > 0 && !this.budgetPaused) {
      // Ahead of its rate (this frame is still handled): nothing more is read until the budget is back, MAX_PAUSE_MS at most.
      this.budgetPaused = true;
      this.budgetTimer = setTimeout(() => {
        this.budgetTimer = null;
        this.budgetPaused = false;
        this.updatePause();
      }, verdict);
      this.budgetTimer.unref();
      this.updatePause();
    }
    return true;
  }

  /**
   * Queues `work`; `size` bytes of the frame it came from count as waiting until it is done. `frame` false: work of the server itself
   * (sync, run_now), never counted against the agent's MAX_PENDING.
   */
  private enqueue(work: () => Promise<void>, size: number, frame = true): void {
    // The chain never rejects (its catch closes the connection), so nothing is lost by not waiting here.
    void this.queue(work, size, frame);
  }

  /** enqueue() that resolves when `work` is done (never rejects). */
  private queue(work: () => Promise<void>, size: number, frame = true): Promise<void> {
    if (frame) this.pending += 1;
    this.pendingBytes += size;
    this.deps.registry.reserve(size);
    if (!this.backlogPaused && this.pendingBytes > PAUSE_BYTES) this.backlogPaused = true;
    this.updatePause();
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
        if (frame) this.pending -= 1;
        this.pendingBytes -= size;
        this.deps.registry.release(size);
        if (this.backlogPaused && this.pendingBytes < RESUME_BYTES) this.backlogPaused = false;
        this.updatePause();
      });
    return this.chain;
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

  private comeBack(result: SeenResult, at: number): void {
    const { outcome } = result;
    if (result.lastSeenAt !== null) this.stored = result.lastSeenAt;
    if (outcome === 'gone') this.close(AGENT_CLOSE.removed, 'removed');
    // The time the store wrote (store.seen always returns it with back_online); the time of this process only if it ever did not.
    else if (outcome === 'back_online') this.deps.onStatus?.(this.agent, 'online', result.lastSeenAt ?? at);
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
          const sink = this.deps.results;
          // Overwrite the reserved flag even if an old client supplied it. Both writers see the same evidence.
          const payload = message.payload;
          const result = payload !== null && (payload['details_dropped'] === true || 'bounds_supported' in payload)
            ? { ...message, payload: { ...payload, bounds_supported: this.jsonBounds === true } }
            : message;
          if (sink === undefined) {
            const outcome = await this.deps.store.writeResult(this.agent, result, at, decoded.droppedKeys);
            this.count(outcome);
            if (outcome !== 'written' && outcome !== 'duplicate' && outcome !== 'extra_run') this.noteDropped(outcome, at);
          } else {
            const submitted = await sink.submit(this.agent, result, at, decoded.droppedKeys);
            this.count(submitted.outcome);
            if (submitted.outcome === 'queued') await this.track(submitted.confirmed, submitted.bytes);
            else this.noteDropped(submitted.outcome, at);
          }
          await this.seen(at);
        }, size);
        return;
      case 'hello':
        this.enqueue(async () => {
          this.lastSeenWrite = at;
          this.comeBack(await this.deps.store.seen(this.agent, message.version), at);
          if (this.jsonBounds === null) {
            this.jsonBounds = supportsJsonBounds(message.version);
            const last = this.lastBuilt?.result;
            if (last !== 'too_large' && last?.waitingForBounds === true) await this.sync();
          }
        }, size);
        return;
      case 'heartbeat':
        this.enqueue(() => this.seen(at), size);
        return;
      case 'test.result': {
        // Only the request this connection sent and still waits for (T-410): any other id (late, never asked, made on another
        // connection) is dropped and counted. Settled at once, never queued behind results: a person waits for it.
        const finish = this.tests.get(message.request_id.toLowerCase());
        if (finish === undefined) this.noteDropped('test_unmatched', at);
        else finish({ outcome: 'answer', answer: answerOf(message) });
        this.enqueue(() => this.seen(at), size);
        return;
      }
      case 'discover.result': {
        // Stored before the pong like a result (T-252): a failed write ends the connection with 1011 and the agent sends it again.
        const droppedItems = decoded.droppedItems;
        this.enqueue(async () => {
          await this.discovered(message.items, droppedItems, at);
          if (!this.closed) await this.seen(at);
        }, size);
        return;
      }
    }
  }

  /**
   * The agent's list of discovered services replaces the stored one (store.writeDiscoveries); counts are logged, never hosts. Bounded
   * (T-252 review): the first list of a connection only, and only when this process stored none of the agent within
   * discoveryMinIntervalMs (kept in the registry, so a reconnect does not reset it). Any other list is acknowledged like a stored one,
   * not written, and counted in the dropped log (`discovery_repeated`, `discovery_throttled`). The real agent sends one list per process
   * start and again only after a reconnect that lost the acknowledgement, which the interval covers: the list is stored already.
   * Not covered: an agent restarted within the interval whose new scan ends within it too; its list is acknowledged and not stored,
   * until its next start.
   */
  private async discovered(items: Parameters<typeof discoveriesOf>[0], droppedByContract: number, at: number): Promise<void> {
    // Set by the first work of the queue (start); a connection whose connected() did not store it is closed, and nothing after runs.
    if (this.connectedAt === null) throw new RangeError('discover.result before the connection was stored');
    if (this.discoveryTaken) {
      this.noteDropped('discovery_repeated', at);
      return;
    }
    this.discoveryTaken = true;
    const { registry, params } = this.deps;
    const interval = params.discoveryMinIntervalMs;
    if (!registry.discoveryDue(this.agent.agentId, this.deps.now(), interval)) {
      this.noteDropped('discovery_throttled', at);
      return;
    }
    const list = discoveriesOf(items);
    const outcome = await this.deps.store.writeDiscoveries(this.agent, list.items, this.connectedAt);
    if (outcome === 'gone') {
      this.close(AGENT_CLOSE.removed, 'removed');
      return;
    }
    if (outcome !== 'stale') registry.noteDiscovery(this.agent.agentId, this.deps.now(), interval);
    this.deps.logger.info(outcome === 'stale' ? 'agents.discovery_stale' : 'agents.discovery_stored', {
      outcome,
      agentId: this.agent.agentId,
      items: list.items.length,
      dropped: droppedByContract + list.dropped,
    });
    if (outcome === 'written' || outcome === 'unchanged') await this.suggestTrafficDeps();
  }

  /**
   * Dependencies found by the agent from the list now stored (T-401, store.suggestTrafficDeps). A suggestion, never a reason to close
   * the connection: a failure is logged under a fixed event (the logger keeps name, code and message, redacted; never hosts or rows)
   * and the next stored list tries again.
   */
  private async suggestTrafficDeps(): Promise<void> {
    try {
      const { written, more } = await this.deps.store.suggestTrafficDeps(this.agent);
      if (written > 0 || more) this.deps.logger.info('agents.traffic_deps', { agentId: this.agent.agentId, written, more });
    } catch (error: unknown) {
      this.deps.logger.error('agents.traffic_deps_failed', error);
    }
  }

  private async seen(at: number): Promise<void> {
    if (at - this.lastSeenWrite < SEEN_EVERY_MS) return;
    this.lastSeenWrite = at;
    this.comeBack(await this.deps.store.seen(this.agent), at);
  }

  private pinged(data: Buffer): void {
    if (!this.frame(data.length)) return;
    // The pong only after everything received before the ping was handled (stored, or confirmed by the broker).
    this.enqueue(async () => {
      if (this.unconfirmed.size > 0 && !(await Promise.all([...this.unconfirmed])).every(Boolean)) return;
      if (!this.closed && this.socket.readyState === OPEN) this.socket.pong(data);
    }, data.length);
  }

  /**
   * A result handed to the broker: counted until its confirm, and the queue waits while too many wait for theirs. A failed confirm
   * closes the connection at once (1011): nothing after it is acknowledged, the agent sends its window again.
   */
  private async track(confirmed: Promise<void>, bytes: number): Promise<void> {
    this.unconfirmedBytes += bytes;
    this.deps.registry.reserve(bytes);
    // Above the global mark these bytes count toward the fair share at once, not only when the frame's work ends.
    this.updatePause();
    const settled: Promise<boolean> = confirmed
      .then(
        () => true,
        (error: unknown) => {
          // Broker trouble is logged by the handoff as counts; anything else is a defect.
          if (!(error instanceof ResultsUnavailableError)) this.deps.logger.error('agents.handoff_failed', error);
          this.close(AGENT_CLOSE.serverError, 'server error');
          return false;
        },
      )
      .finally(() => {
        this.unconfirmed.delete(settled);
        this.unconfirmedBytes -= bytes;
        this.deps.registry.release(bytes);
        this.updatePause();
      });
    this.unconfirmed.add(settled);
    while (!this.closed && this.unconfirmed.size > 0 && (this.unconfirmed.size >= MAX_UNCONFIRMED || this.unconfirmedBytes > MAX_UNCONFIRMED_BYTES)) {
      await Promise.race(this.unconfirmed);
    }
  }

  /** Results handed to the broker and not confirmed yet (tests). */
  get unconfirmedCount(): number {
    return this.unconfirmed.size;
  }

  /** Builds config.sync and sends it when it changed; 'gone' when the agent was removed (closed 4401), 'too_large' when not sent. */
  private async sync(): Promise<BuiltSync | 'gone' | 'too_large'> {
    this.syncsStarted += 1;
    const seq = this.syncsStarted;
    const built = await this.deps.store.configSync(this.agent, this.jsonBounds);
    if (built === null) {
      this.close(AGENT_CLOSE.removed, 'removed');
      return 'gone';
    }
    if (built.skipped > 0) this.deps.logger.warn('agents.checks_skipped', { agentId: this.agent.agentId, count: built.skipped });
    const text = JSON.stringify(built.message);
    if (text !== this.lastSync) {
      if (Buffer.byteLength(text, 'utf8') > MAX_SYNC_BYTES) {
        // The agent would refuse it whole; it keeps its last configuration instead (so nothing of this one may be asked of it).
        this.deps.logger.error('agents.sync_too_large', new RangeError('config.sync above 16 MiB'));
        this.lastBuilt = { seq, result: 'too_large' };
        return 'too_large';
      }
      this.lastSync = text;
      if (this.socket.readyState === OPEN) this.socket.send(text);
    }
    this.lastBuilt = { seq, result: built };
    return built;
  }

  private ended(): void {
    this.closed = true;
    this.endTests();
    if (this.silence !== null) clearTimeout(this.silence);
    if (this.resync !== null) clearInterval(this.resync);
    this.clearPauseTimers();
    this.flushDropped(this.deps.now());
    this.deps.registry.remove(this.agent.agentId, this);
    // Judged offline once it has been silent longer than the threshold, by the stored last_seen_at (another connection keeps it fresh).
    this.judgeLater(this.lastFrame + this.deps.params.lostAfterMs + 1000 - this.deps.now());
  }

  /**
   * An offline judgement after `wait` ms. A skip ("seen too recently") is judged again when the stored time is this session's own
   * write (not later than the last one the store returned to it: its connection or its last frames were written after the timer was
   * set), after the time the database says is left of the threshold; a later time belongs to another connection, which judges it
   * itself when it ends. No clock of this process is compared with one of the database.
   */
  private judgeLater(wait: number): void {
    this.deps.registry.later(wait, async () => {
      try {
        const report = await this.deps.store.markOffline(this.agent);
        if (!report.skipped) {
          this.deps.logger.info('agents.offline', { agentId: this.agent.agentId, opened: report.opened, noData: report.noData });
          // The judgement's database time (the started_at of its incidents); the time of this process only if a store ever gave none.
          this.deps.onStatus?.(this.agent, 'offline', report.judgedAt ?? this.deps.now());
          return;
        }
        if (report.lastSeenAt !== null && report.retryInMs !== null && this.stored !== null && report.lastSeenAt <= this.stored) {
          this.judgeLater(report.retryInMs + 1000);
        }
      } catch (error) {
        this.deps.logger.error('agents.offline_failed', error);
      }
    });
  }
}
