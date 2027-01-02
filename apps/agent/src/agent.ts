// The agent: one outgoing connection, the config of the server, the scheduler, the result buffer and, with consent, discovery.
import { networkInterfaces } from 'node:os';
import { parseIp } from '@dozor/checkers/cloud';
import type { AgentToServer } from '@dozor/contracts/agent-protocol';
import { AddressGate, agentPolicy, type Resolve } from './checks/network.ts';
import { runCheck, type RunContext, type RunOutput } from './checks/runners.ts';
import { Connection, type ConnectionTimings } from './connection/connection.ts';
import type { BackoffPolicy } from './connection/backoff.ts';
import { discover, type Probe, type Discovered } from './discovery.ts';
import type { Logger } from './log/log.ts';
import { encodeAgentMessage, type ServerMessage } from './protocol/messages.ts';
import { DEFAULT_BUFFER_LIMITS, ResultBuffer, type BufferLimits } from './results/buffer.ts';
import { toResultMessage, withoutDetails } from './results/map.ts';
import type { AgentCheck } from './runtime/kinds.ts';
import { MemoryLimiter, memoryBudget, MAX_PARALLEL_RUNS } from './runtime/limiter.ts';
import { Scheduler, type FinishedRun } from './runtime/scheduler.ts';
import { SecretStore, secretRefs, type SecretKey } from './runtime/secrets.ts';
import { DEFAULT_STATE_LIMITS, StateStore, type StateLimits } from './runtime/state.ts';
import { TestRunner } from './runtime/tests.ts';
import type { Settings } from './settings.ts';
import { AGENT_VERSION } from './version.ts';

/** Bounds of a clean stop: running checks are aborted and waited for this long, then results are flushed this long. */
export const STOP_ABORT_GRACE_MS = 5000;
export const STOP_FLUSH_MS = 3000;

export interface AgentDeps {
  readonly log: Logger;
  readonly run?: (context: RunContext) => Promise<RunOutput>;
  readonly resolve?: Resolve;
  readonly timings?: ConnectionTimings;
  readonly backoff?: BackoffPolicy;
  readonly random?: () => number;
  readonly bufferLimits?: BufferLimits;
  readonly stateLimits?: StateLimits;
  /** secrets.deliver is not decided in the contract (SECRET_DELIVERY_DECIDED false); only tests switch it on. */
  readonly acceptSecretDelivery?: boolean;
  readonly discoveryProbe?: Probe;
  readonly discoveryPorts?: readonly { readonly port: number; readonly kind: Discovered['kind'] }[];
  readonly networks?: () => readonly string[];
  readonly stopAbortGraceMs?: number;
  readonly stopFlushMs?: number;
}

export interface StopReport {
  readonly stillRunning: number;
  readonly unsent: number;
}

/** The networks of this machine as CIDRs of their network address (hello.networks), without loopback and link-local. */
export function localNetworks(): readonly string[] {
  const found = new Set<string>();
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.internal || info.cidr === null) continue;
      const [address, prefixText] = info.cidr.split('/');
      const ip = parseIp(address ?? '');
      const prefix = Number(prefixText);
      if (ip === null || !Number.isInteger(prefix)) continue;
      if ((ip.family === 4 && address?.startsWith('169.254.') === true) || (ip.family === 6 && /^fe[89ab]/i.test(address ?? ''))) continue;
      const bits = ip.family === 4 ? 32 : 128;
      const shift = BigInt(bits - prefix);
      const network = (ip.value >> shift) << shift;
      found.add(`${formatIp(network, ip.family)}/${prefix}`);
      if (found.size >= 100) return [...found];
    }
  }
  return [...found];
}

function formatIp(value: bigint, family: 4 | 6): string {
  if (family === 4) return [24n, 16n, 8n, 0n].map((s) => String((value >> s) & 255n)).join('.');
  const groups: string[] = [];
  for (let s = 112n; s >= 0n; s -= 16n) groups.push(((value >> s) & 0xffffn).toString(16));
  return groups.join(':');
}

export class Agent {
  readonly secrets = new SecretStore();
  readonly states: StateStore;
  readonly buffer: ResultBuffer;
  readonly scheduler: Scheduler;
  readonly connection: Connection;
  readonly tests: TestRunner;
  private readonly gate: AddressGate;
  private readonly discoveryAbort = new AbortController();
  private discoveryStarted = false;
  private checks: readonly AgentCheck[] = [];
  private stopping: Promise<StopReport> | null = null;

  constructor(
    private readonly settings: Settings,
    private readonly deps: AgentDeps,
  ) {
    this.states = new StateStore(deps.stateLimits ?? DEFAULT_STATE_LIMITS);
    this.buffer = new ResultBuffer(deps.bufferLimits ?? DEFAULT_BUFFER_LIMITS);
    this.gate = new AddressGate(agentPolicy(settings.allowCidrs, settings.denyCidrs), deps.resolve);
    // one limiter for scheduled runs and tests: a test never takes memory the scheduled checks do not have
    const limiter = new MemoryLimiter(memoryBudget(settings.memoryMb), MAX_PARALLEL_RUNS);
    this.scheduler = new Scheduler({
      limiter,
      run: deps.run ?? runCheck,
      gate: this.gate,
      secrets: this.secrets,
      states: this.states,
      onResult: (run) => this.result(run),
      log: deps.log,
    });
    this.connection = new Connection({
      url: settings.url,
      token: settings.token,
      ca: settings.serverCa,
      buffer: this.buffer,
      hello: () => this.hello(),
      onMessage: (message) => this.message(message),
      log: deps.log,
      ...(deps.backoff !== undefined ? { backoff: deps.backoff } : {}),
      ...(deps.timings !== undefined ? { timings: deps.timings } : {}),
      ...(deps.random !== undefined ? { random: deps.random } : {}),
      decode: { acceptSecretDelivery: deps.acceptSecretDelivery ?? false },
    });
    this.tests = new TestRunner({
      limiter,
      run: deps.run ?? runCheck,
      gate: this.gate,
      secrets: this.secrets,
      send: (message) => this.connection.send(message),
      log: deps.log,
    });
  }

  start(): void {
    this.deps.log.info('agent.start', {
      version: AGENT_VERSION,
      allow_networks: this.settings.allowCidrs.length,
      discovery: this.settings.discovery === null ? 'no_consent' : 'consent',
    });
    this.connection.start();
  }

  /** Stops new runs, aborts the running ones within a bound, flushes what can be sent, closes the connection. Idempotent. */
  stop(): Promise<StopReport> {
    this.stopping ??= this.stopOnce();
    return this.stopping;
  }

  private async stopOnce(): Promise<StopReport> {
    this.deps.log.info('agent.stopping', {});
    this.discoveryAbort.abort();
    this.tests.stop();
    const stillRunning = await this.scheduler.stop(this.deps.stopAbortGraceMs ?? STOP_ABORT_GRACE_MS);
    if (this.connection.state === 'open') {
      this.connection.flush();
      await this.connection.drained(this.deps.stopFlushMs ?? STOP_FLUSH_MS);
    }
    const unsent = this.buffer.size;
    this.connection.stop();
    this.secrets.clear();
    this.deps.log.info('agent.stopped', { still_running: stillRunning, unsent });
    return { stillRunning, unsent };
  }

  private hello(): AgentToServer {
    const networks = (this.deps.networks ?? localNetworks)();
    // discovery starts after the first connection (once per process)
    setImmediate(() => this.afterOpen());
    return { type: 'hello', json_bounds: true, version: AGENT_VERSION, hostname: this.settings.name, networks: [...networks].slice(0, 100) };
  }

  private message(message: ServerMessage): void {
    if (this.stopping !== null) return;
    switch (message.type) {
      case 'config.sync':
        this.configure(message.sync.checks, message.sync.skipped, message.sync.skippedSecrets);
        return;
      case 'check.run_now':
        if (!this.scheduler.runNow(message.checkId)) this.deps.log.info('check.run_now_refused', { check_id: message.checkId });
        return;
      case 'check.test':
        // answered on its own (TestRunner never rejects)
        void this.tests.handle(message.requestId, message.check);
        return;
      case 'update.available':
        // never installed by the agent itself: the customer updates the image or the binary
        this.deps.log.info('agent.update_available', { version: message.version });
        return;
      case 'secrets.deliver':
        for (const secret of message.secrets) this.secrets.set({ name: secret.name, envId: secret.envId }, secret.value);
        if (this.checks.length > 0) this.secrets.retain(this.neededSecrets(this.checks));
        this.deps.log.info('secrets.received', { count: message.secrets.length, kept: this.secrets.size });
        return;
      case 'refused':
        return;
    }
  }

  private neededSecrets(checks: readonly AgentCheck[]): SecretKey[] {
    const keys: SecretKey[] = [];
    for (const check of checks) {
      for (const name of secretRefs(check.config)) {
        keys.push({ name, envId: null });
        for (const envId of check.env_ids) keys.push({ name, envId });
      }
    }
    return keys;
  }

  private configure(checks: readonly AgentCheck[], skipped: readonly { index: number; kind: string | null; reason: string }[], skippedSecrets: readonly number[]): void {
    this.checks = checks;
    // a secret no check refers to any longer is forgotten at once
    const droppedSecrets = this.secrets.retain(this.neededSecrets(checks));
    const applied = this.scheduler.apply(checks);
    this.deps.log.info('config.sync', {
      checks: checks.length,
      added: applied.added,
      changed: applied.changed,
      removed: applied.removed,
      skipped: skipped.length,
      skipped_secrets: skippedSecrets.length,
      secrets_dropped: droppedSecrets,
    });
    for (const item of skipped.slice(0, 50)) {
      this.deps.log.warn('config.check_skipped', { index: item.index, kind: item.kind === null ? null : item.kind.slice(0, 32), reason: item.reason });
    }
  }

  private result(run: FinishedRun): void {
    const mapped = toResultMessage({
      checkId: run.checkId,
      envId: run.envId,
      raw: run.output.raw,
      dial: run.output.dial,
      startedAtMs: run.startedAtMs,
      droppedTotal: this.buffer.droppedTotal,
    });
    if (mapped === null) return;
    // a payload the contract refuses is sent without its details; nothing invalid is ever sent
    const text = encodeAgentMessage(mapped.message) ?? encodeAgentMessage(withoutDetails(mapped.message));
    if (text === null) {
      this.deps.log.error('result.refused', { check_id: run.checkId, env_id: run.envId, kind: run.output.raw.kind });
      return;
    }
    const pushed = this.buffer.push(text);
    if (pushed.dropped > 0) this.deps.log.warn('results.dropped', { dropped: pushed.dropped, dropped_total: this.buffer.droppedTotal });
    this.deps.log.debug('check.result', {
      check_id: run.checkId,
      env_id: run.envId,
      kind: run.output.raw.kind,
      outcome: mapped.outcome,
      judges_target: mapped.judgesTarget,
      code: mapped.code,
    });
    this.connection.flush();
  }

  private afterOpen(): void {
    if (this.stopping !== null || this.connection.state !== 'open') return;
    const consent = this.settings.discovery;
    if (consent === null || this.discoveryStarted) return;
    this.discoveryStarted = true;
    this.deps.log.info('discovery.start', { networks: consent.cidrs.length });
    void discover({
      cidrs: consent.cidrs,
      policy: this.gate.policy,
      signal: this.discoveryAbort.signal,
      ...(this.deps.discoveryProbe !== undefined ? { probe: this.deps.discoveryProbe } : {}),
      ...(this.deps.discoveryPorts !== undefined ? { ports: this.deps.discoveryPorts } : {}),
    }).then(
      (items) => {
        if (this.discoveryAbort.signal.aborted) return;
        this.deps.log.info('discovery.done', { found: items.length });
        // through the buffer like a result: it stays until a pong acknowledges it and goes again after a reconnect
        const text = encodeAgentMessage({ type: 'discover.result', items: [...items] });
        if (text === null) {
          this.deps.log.error('protocol.message_refused', { type: 'discover.result' });
          return;
        }
        this.buffer.push(text);
        this.connection.flush();
      },
      () => this.deps.log.warn('discovery.failed', {}),
    );
  }
}
