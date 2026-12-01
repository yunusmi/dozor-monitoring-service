import { createHash } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { SecureContext } from 'node:tls';
import {
  approveTarget,
  bareHost,
  ByteQueue,
  CheckFailure,
  DeadlineError,
  elapsedMs,
  GuardedStream,
  isTlsMinVersion,
  isValidTimeout,
  leakForms,
  leaks,
  openTcp,
  parseRabbitmq,
  secretState,
  secureContext,
  SocketScope,
  startDeadline,
  startTls,
  type CheckResult,
  type Deadline,
  type Params,
  type Parsed,
  type RunOptions,
  type SharedErrorCode,
  type TlsSettings,
} from '../data-shared/index.ts';
import { HttpGuard, MAX_HEAD_BYTES } from './http-guard.ts';

export type RabbitErrorCode =
  | SharedErrorCode
  | 'limits_invalid'
  | 'clock_invalid'
  | 'auth_failed'
  | 'forbidden'
  | 'http_error'
  | 'vhost_not_found'
  | 'response_too_large'
  | 'too_many_queues'
  | 'stats_missing'
  | RabbitViolation;

export type RabbitViolation = 'node_unhealthy' | 'ready_exceeded' | 'no_consumers';

export interface RabbitConfig {
  // Scheme, host and port of mgmt_url.
  readonly origin: string;
  // Value of the Host header.
  readonly authority: string;
  // Path prefix of mgmt_url without a slash at the end.
  readonly base_path: string;
  readonly https: boolean;
  readonly host: string;
  readonly port: number;
  readonly vhost: string;
  // Glob: "*" any run of characters, "?" one character.
  readonly queues: string;
  // The check fails when a queue holds this many ready messages or more (BUSINESS_LOGIC 3).
  readonly max_ready: number;
  // The check fails when a queue has had no consumers for this many seconds or longer.
  readonly no_consumers_s: number;
}

// The value of the `auth` secret, already split by the caller: the documents do not say how a login secret is stored.
export interface RabbitSecrets {
  readonly auth?: { readonly username: string; readonly password: string } | undefined;
}

// Product decisions that are open (Q-47). None of them has a default.
export interface RabbitPolicy {
  // A queue the broker has no statistics for yet (just declared, node down, statistics off): skip it or fail the check?
  readonly queuesWithoutStats: 'ignore' | 'fail';
  // Does a queue without messages count for no_consumers_s?
  readonly emptyQueuesWithoutConsumers: 'count' | 'ignore';
  // Any alarm in the cluster (memory, disk): a failure of the check, or only a flag in the payload?
  readonly brokerAlarm: 'fail' | 'ignore';
}

export interface RabbitLimits {
  // Upper bound of the matched queues; more is an error, never a silent truncation. 1..499.
  readonly maxQueues: number;
  // Upper bound of one response body in bytes.
  readonly maxResponseBytes: number;
  // Longest pause between two observations of a queue that still counts as "observed all the time".
  readonly maxStateGapMs: number;
}

// State between runs. The caller stores what the previous run returned and passes it back; nothing is kept in this module.
export interface RabbitState {
  // Digest of URL, vhost and mask: timers of another target mean nothing.
  readonly target: string;
  readonly queues: readonly RabbitQueueState[];
}

export interface RabbitQueueState {
  // Digest of the queue name: names are free text of the server.
  readonly queue: string;
  // Since when (epoch ms, from the injected clock) the queue has been observed without consumers.
  readonly since_ms: number;
  // When it was observed last. Time nobody observed does not count.
  readonly seen_ms: number;
}

export interface RabbitRunOptions extends RunOptions {
  readonly policy: RabbitPolicy;
  readonly limits: RabbitLimits;
  readonly state: RabbitState | null;
}

export interface QueueFinding {
  readonly queue: string;
  readonly messages_ready: number;
}

export interface NoConsumersFinding {
  readonly queue: string;
  readonly seconds: number;
}

export interface RabbitPayload {
  readonly node_ok: boolean;
  readonly vhost: string;
  readonly queues_matched: number;
  readonly queues_without_stats: number;
  readonly messages_ready_total: number;
  // Largest number of ready messages in one queue, null when no queue has statistics.
  readonly messages_ready_max: number | null;
  // At most MAX_FINDINGS entries, worst first; the counts are in queues_over_ready / queues_without_consumers_too_long.
  readonly over_ready: readonly QueueFinding[];
  readonly queues_over_ready: number;
  readonly without_consumers: readonly NoConsumersFinding[];
  readonly queues_without_consumers_too_long: number;
  // Timers of the previous state that were not carried on: another target, a gap longer than maxStateGapMs, a clock that went
  // back, or broken entries. A value above zero in every run means that no_consumers can never fail.
  readonly timers_discarded: number;
  // Everything that is wrong; `error` carries the first one.
  readonly violations: readonly RabbitViolation[];
}

export interface RabbitResult extends CheckResult<RabbitErrorCode, RabbitPayload> {
  readonly state: RabbitState | null;
}

const MAX_FINDINGS = 20;
const MAX_NAME = 255;
const MAX_MAX_QUEUES = 499;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_GAP_MS = 24 * 60 * 60_000;
export const REDACTED_NAME = '[redacted]';

function refused(field: string, reason: string): { readonly ok: false; readonly field: string; readonly reason: string } {
  return { ok: false, field, reason };
}

// The contract decides what a config is; here it is only taken apart, and what cannot be turned into a request is refused.
export function parseRabbitConfig(raw: unknown): Parsed<RabbitConfig> {
  const parsed = parseRabbitmq(raw);
  if (!parsed.ok) return parsed;
  const { mgmt_url, vhost, queues, max_ready, no_consumers_s } = parsed.value;
  let url: URL;
  try {
    url = new URL(mgmt_url);
  } catch {
    return refused('mgmt_url', 'invalid_url');
  }
  const https = url.protocol === 'https:';
  if (!https && url.protocol !== 'http:') return refused('mgmt_url', 'invalid_scheme');
  // a query or a fragment cannot be a prefix of a path
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || url.hostname === '') return refused('mgmt_url', 'invalid_url');
  const port = url.port === '' ? (https ? 443 : 80) : Number(url.port);
  if (port === 0) return refused('mgmt_url', 'invalid_port');
  // An empty vhost would list every vhost the account can see; "." and ".." are removed from a path by every URL parser
  // (percent-encoded or not), with the same result.
  if (vhost === '' || vhost === '.' || vhost === '..') return refused('vhost', 'invalid_vhost');
  if (/[\u0000-\u001f\u007f]/.test(vhost)) return refused('vhost', 'invalid_vhost');
  if (/[\u0000-\u001f\u007f]/.test(queues)) return refused('queues', 'invalid_mask');
  const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  return {
    ok: true,
    value: {
      origin: url.origin,
      authority: url.host,
      base_path: url.pathname.replace(/\/+$/, ''),
      https,
      host: hostname,
      port,
      vhost,
      queues: queues.replace(/\*{2,}/g, '*'),
      max_ready,
      no_consumers_s,
    },
  };
}

// Glob match without backtracking blow-up (O(pattern * text)): "*" any run, "?" one character (code point).
export function globMatch(pattern: string, text: string): boolean {
  const ps = [...pattern];
  const ts = [...text];
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < ts.length) {
    const pc = ps[p];
    if (pc === '*') {
      star = p;
      mark = t;
      p += 1;
    } else if (pc !== undefined && (pc === '?' || pc === ts[t])) {
      p += 1;
      t += 1;
    } else if (star >= 0) {
      p = star + 1;
      mark += 1;
      t = mark;
    } else {
      return false;
    }
  }
  while (ps[p] === '*') p += 1;
  return p === ps.length;
}

// A coarse filter for the broker: the literal beginning and end of the mask with at most one wildcard between them, so the
// customer's broker never runs a pattern with nested wildcards. Only ASCII literals take part, because the broker may match
// bytes and not characters. It never excludes a queue the mask includes; the mask itself is applied here. Null: no filter.
export function brokerFilter(mask: string): string | null {
  const ascii = (text: string): boolean => /^[\x20-\x7e]*$/.test(text);
  const escape = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/#-]/g, '\\$&');
  if (!/[*?]/.test(mask)) return ascii(mask) ? `^${escape(mask)}$` : null;
  const prefix = /^[\x20-\x7e]*?(?=[*?]|[^\x20-\x7e])/.exec(mask)?.[0] ?? '';
  const suffix = mask.slice(Math.max(mask.lastIndexOf('*'), mask.lastIndexOf('?')) + 1);
  const tail = ascii(suffix) ? suffix : '';
  if (prefix === '' && tail === '') return null;
  if (tail === '') return `^${escape(prefix)}`;
  return prefix === '' ? `${escape(tail)}$` : `^${escape(prefix)}[\\s\\S]*${escape(tail)}$`;
}

function digest(...parts: readonly (string | number)[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function targetDigest(cfg: RabbitConfig): string {
  return digest(cfg.origin, cfg.base_path, cfg.vhost, cfg.queues);
}

export function queueDigest(name: string): string {
  return digest(name).slice(0, 32);
}

function isEpochMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Timers of the previous run that still mean something: same target, sane numbers, seen not too long ago and not in the future.
export interface UsableTimers {
  readonly timers: ReadonlyMap<string, RabbitQueueState>;
  // How many entries of the state were not taken.
  readonly discarded: number;
}

export function usableState(state: unknown, target: string, now: number, limits: RabbitLimits): UsableTimers {
  const timers = new Map<string, RabbitQueueState>();
  const none: UsableTimers = { timers, discarded: 0 };
  if (typeof state !== 'object' || state === null || !('queues' in state) || !Array.isArray(state.queues)) return none;
  const entries: readonly unknown[] = state.queues;
  if (!('target' in state) || state.target !== target) return { timers, discarded: entries.length };
  for (const entry of entries.slice(0, MAX_MAX_QUEUES)) {
    if (typeof entry !== 'object' || entry === null || !('queue' in entry) || !('since_ms' in entry) || !('seen_ms' in entry)) continue;
    const { queue, since_ms, seen_ms } = entry;
    if (typeof queue !== 'string' || !/^[0-9a-f]{32}$/.test(queue) || !isEpochMs(since_ms) || !isEpochMs(seen_ms)) continue;
    // the clock went back, or nobody looked for too long: the time in between was not observed
    if (since_ms > seen_ms || seen_ms > now || now - seen_ms > limits.maxStateGapMs) continue;
    timers.set(queue, { queue, since_ms, seen_ms });
  }
  return { timers, discarded: entries.length - timers.size };
}

class RabbitFailure extends Error {
  readonly code: RabbitErrorCode;
  readonly params: Params;
  constructor(code: RabbitErrorCode, params: Params = {}) {
    super(code);
    this.name = 'RabbitFailure';
    this.code = code;
    this.params = params;
  }
}

interface HttpAnswer {
  readonly status: number;
  readonly body: Buffer;
}

interface Target {
  readonly cfg: RabbitConfig;
  readonly address: string;
  readonly authorization: string;
  readonly context: SecureContext | null;
  readonly tls: TlsSettings;
  readonly maxBytes: number;
}

// Reads the answer completely or not at all: a body that ended early is never taken for a short one. Nothing of the head but the
// status is used: names of headers are keys a server chooses. The body goes into one growing buffer, because a body of tiny
// chunks kept as separate buffers costs a hundred times its size.
function readAnswer(response: IncomingMessage, maxBytes: number, settle: Settle): void {
  const body = new ByteQueue();
  const safely = (work: () => void): void => {
    try {
      work();
    } catch {
      settle.fail(new RabbitFailure('bad_response'));
    }
  };
  const take = (chunk: Buffer): void => {
    if (body.length + chunk.length > maxBytes) {
      response.off('data', onData);
      settle.fail(new RabbitFailure('response_too_large', { limit_bytes: maxBytes }));
      return;
    }
    body.append(chunk);
  };
  response.on('error', (error) => settle.fail(error));
  response.on('aborted', () => settle.fail(new RabbitFailure('connect_failed')));
  const onData = (chunk: Buffer): void => safely(() => take(chunk));
  response.on('end', () =>
    safely(() => {
      if (response.complete && response.statusCode !== undefined) settle.done({ status: response.statusCode, body: body.take(body.length) });
      else settle.fail(new RabbitFailure('connect_failed'));
    }),
  );
  response.on('close', () => settle.fail(new RabbitFailure('connect_failed')));
  response.on('data', onData);
}

interface Settle {
  done(answer: HttpAnswer): void;
  fail(error: Error): void;
}

// One request on one connection of its own: node:http over a socket this checker opened, without an agent. Redirects are never
// followed (node:http does not know how): a 3xx is a failure, not a hop to an unchecked host.
async function get(target: Target, path: string, scope: SocketScope, deadline: Deadline): Promise<HttpAnswer> {
  const { cfg, maxBytes } = target;
  const tcp = await openTcp(scope, target.address, cfg.port, deadline);
  const socket: Socket = target.context === null ? tcp : await startTls(scope, tcp, target.context, target.tls, deadline);
  // a socket that is already closed gives no event: nobody would ever be told
  if (socket.destroyed) throw new RabbitFailure('connect_failed');
  const stream = scope.add(new GuardedStream(socket, new HttpGuard(maxBytes)));
  const exchange = new Promise<HttpAnswer>((resolve, reject) => {
    // the first outcome ends the conversation: whatever still arrives is not looked at
    const settle: Settle = {
      done: resolve,
      fail: (error) => {
        reject(error);
        stream.destroy();
      },
    };
    const request = httpRequest({
      createConnection: () => stream,
      method: 'GET',
      path: `${cfg.base_path}${path}`,
      setHost: false,
      headers: { host: cfg.authority, authorization: target.authorization, accept: 'application/json', 'accept-encoding': 'identity', connection: 'close' },
      maxHeaderSize: MAX_HEAD_BYTES,
      insecureHTTPParser: false,
    });
    request.on('error', (error) => settle.fail(error));
    request.on('upgrade', (_response, upgraded) => upgraded.destroy());
    request.on('close', () => settle.fail(new RabbitFailure('connect_failed')));
    request.on('response', (response) => {
      try {
        readAnswer(response, maxBytes, settle);
      } catch {
        settle.fail(new RabbitFailure('bad_response'));
      }
    });
    request.end();
  });
  try {
    return await deadline.race(exchange);
  } catch (error) {
    if (error instanceof DeadlineError || error instanceof RabbitFailure) {
      // the guard knows why the stream ended, the failure only that it did
      if (error instanceof DeadlineError || stream.violation === null) throw error;
    }
    if (stream.violation === 'response_too_large') throw new RabbitFailure('response_too_large', { limit_bytes: maxBytes });
    if (stream.violation !== null) throw new RabbitFailure('bad_response');
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : null;
    // the HTTP parser refused what the guard let through (chunk sizes, trailers)
    if (typeof code === 'string' && code.startsWith('HPE_')) throw new RabbitFailure('bad_response');
    throw new RabbitFailure('connect_failed');
  } finally {
    stream.destroy();
    socket.destroy();
  }
}

function checkStatus(status: number, what: 'health' | 'queues'): void {
  if (status === 401) throw new RabbitFailure('auth_failed');
  if (status === 403) throw new RabbitFailure('forbidden');
  if (what === 'queues' && status === 404) throw new RabbitFailure('vhost_not_found');
  if (status < 200 || status >= 300) throw new RabbitFailure('http_error', { status });
  // the management API answers these requests with 200 and a body, never with another success
  if (status !== 200) throw new RabbitFailure('bad_response');
}

function parseJson(body: Buffer): unknown {
  try {
    const value: unknown = JSON.parse(body.toString('utf8'));
    return value;
  } catch {
    throw new RabbitFailure('bad_response');
  }
}

function jsonStatus(body: Buffer): unknown {
  const json = parseJson(body);
  return typeof json === 'object' && json !== null && Object.hasOwn(json, 'status') ? Reflect.get(json, 'status') : undefined;
}

// GET /api/health/checks/alarms: 200 {"status":"ok"} without alarms, 503 {"status":"failed", ...} with alarms. Anything else is
// not an answer of the broker: a proxy that says 200 or 503 by itself knows nothing about the node.
function nodeHealthy(answer: HttpAnswer): boolean {
  if (answer.status === 503) {
    let status: unknown;
    try {
      status = jsonStatus(answer.body);
    } catch {
      status = undefined;
    }
    if (status !== 'failed') throw new RabbitFailure('http_error', { status: 503 });
    return false;
  }
  checkStatus(answer.status, 'health');
  if (jsonStatus(answer.body) !== 'ok') throw new RabbitFailure('bad_response');
  return true;
}

interface QueueRow {
  readonly name: string;
  // null: the broker has no statistics for the queue.
  readonly messages_ready: number | null;
  readonly consumers: number | null;
}

function counter(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Absent is "no statistics"; present but not a counter is a broken answer.
function statistic(row: object, key: 'messages_ready' | 'consumers'): number | null {
  if (!Object.hasOwn(row, key)) return null;
  const value: unknown = Reflect.get(row, key);
  const parsed = counter(value);
  if (parsed === null) throw new RabbitFailure('bad_response');
  return parsed;
}

// An own counter of a page: undefined when absent, refused when it is not a counter.
function pageCount(json: object, key: 'filtered_count' | 'total_count' | 'item_count'): number | undefined {
  if (!Object.hasOwn(json, key)) return undefined;
  const value = counter(Reflect.get(json, key));
  if (value === null) throw new RabbitFailure('bad_response');
  return value;
}

// The page asked for is larger than maxQueues, so a complete answer holds exactly as many items as it says there are. A page that
// says something else (or nothing) hides queues, and hidden queues would look like a healthy broker.
function parseQueues(body: Buffer, maxQueues: number, filterSent: boolean): QueueRow[] {
  const json = parseJson(body);
  let items: unknown = json;
  let count: number | undefined;
  if (typeof json === 'object' && json !== null && !Array.isArray(json)) {
    items = 'items' in json ? json.items : undefined;
    if (!Array.isArray(items)) throw new RabbitFailure('bad_response');
    const filtered = pageCount(json, 'filtered_count');
    const total = pageCount(json, 'total_count');
    // total_count is the number of all queues of the vhost: with a filter it says nothing about this page
    count = filtered ?? (filterSent ? undefined : total);
    if (count === undefined) throw new RabbitFailure('bad_response');
    if (count > maxQueues) throw new RabbitFailure('too_many_queues', { limit: maxQueues });
    const shown = pageCount(json, 'item_count');
    if (shown !== undefined && shown !== items.length) throw new RabbitFailure('bad_response');
    if (!filterSent && total !== undefined && total !== count) throw new RabbitFailure('bad_response');
  }
  if (!Array.isArray(items)) throw new RabbitFailure('bad_response');
  const list: readonly unknown[] = items;
  if (list.length > maxQueues) throw new RabbitFailure('too_many_queues', { limit: maxQueues });
  if (count !== undefined && count !== list.length) throw new RabbitFailure('bad_response');
  const names = new Set<string>();
  return list.map((item) => {
    if (typeof item !== 'object' || item === null || !('name' in item)) throw new RabbitFailure('bad_response');
    const { name } = item;
    if (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME) throw new RabbitFailure('bad_response');
    // a queue is listed once per vhost: a second row would be counted twice and share its timer
    if (names.has(name)) throw new RabbitFailure('bad_response');
    names.add(name);
    return { name, messages_ready: statistic(item, 'messages_ready'), consumers: statistic(item, 'consumers') };
  });
}

function validLimits(limits: RabbitLimits): boolean {
  return (
    typeof limits === 'object' &&
    limits !== null &&
    Number.isInteger(limits.maxQueues) &&
    limits.maxQueues >= 1 &&
    limits.maxQueues <= MAX_MAX_QUEUES &&
    Number.isInteger(limits.maxResponseBytes) &&
    limits.maxResponseBytes >= 1024 &&
    limits.maxResponseBytes <= MAX_RESPONSE_BYTES &&
    Number.isInteger(limits.maxStateGapMs) &&
    limits.maxStateGapMs >= 1 &&
    limits.maxStateGapMs <= MAX_GAP_MS
  );
}

function validPolicy(policy: RabbitPolicy): boolean {
  return (
    typeof policy === 'object' &&
    policy !== null &&
    (policy.queuesWithoutStats === 'ignore' || policy.queuesWithoutStats === 'fail') &&
    (policy.emptyQueuesWithoutConsumers === 'count' || policy.emptyQueuesWithoutConsumers === 'ignore') &&
    (policy.brokerAlarm === 'fail' || policy.brokerAlarm === 'ignore')
  );
}

// A name is shown as the server sent it, without control characters, unless it carries a secret.
function shownName(name: string, forms: readonly string[]): string {
  return leaks(name, forms) ? REDACTED_NAME : name.replace(/[\u0000-\u001f\u007f-\u009f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '?');
}

export interface Assessment {
  readonly payload: RabbitPayload;
  readonly state: RabbitState;
}

export function assessQueues(
  rows: readonly QueueRow[],
  nodeOk: boolean,
  cfg: RabbitConfig,
  options: Pick<RabbitRunOptions, 'limits' | 'policy' | 'state'>,
  now: number,
  forms: readonly string[],
): Assessment {
  const target = targetDigest(cfg);
  const { timers: before, discarded } = usableState(options.state, target, now, options.limits);
  const queues: RabbitQueueState[] = [];
  const overReady: QueueFinding[] = [];
  const tooLong: NoConsumersFinding[] = [];
  let withoutStats = 0;
  let total = 0;
  let max: number | null = null;
  for (const row of rows) {
    if (row.messages_ready === null || row.consumers === null) withoutStats += 1;
    if (row.messages_ready !== null) {
      total = Math.min(total + row.messages_ready, Number.MAX_SAFE_INTEGER);
      max = Math.max(max ?? 0, row.messages_ready);
      if (row.messages_ready >= cfg.max_ready) overReady.push({ queue: shownName(row.name, forms), messages_ready: row.messages_ready });
    }
    const key = queueDigest(row.name);
    const known = before.get(key);
    if (row.consumers === null) {
      // not observed now: the timer neither runs nor ends, the gap limit decides whether it survives
      if (known !== undefined) queues.push(known);
      continue;
    }
    if (row.consumers > 0) continue;
    // with "ignore", a queue whose number of messages is unknown is still counted: it is not known to be empty
    if (options.policy.emptyQueuesWithoutConsumers === 'ignore' && row.messages_ready === 0) continue;
    const since = known?.since_ms ?? now;
    queues.push({ queue: key, since_ms: since, seen_ms: now });
    if (now - since >= cfg.no_consumers_s * 1000) tooLong.push({ queue: shownName(row.name, forms), seconds: Math.floor((now - since) / 1000) });
  }
  overReady.sort((a, b) => b.messages_ready - a.messages_ready);
  tooLong.sort((a, b) => b.seconds - a.seconds);
  const violations: RabbitViolation[] = [];
  if (!nodeOk && options.policy.brokerAlarm === 'fail') violations.push('node_unhealthy');
  if (overReady.length > 0) violations.push('ready_exceeded');
  if (tooLong.length > 0) violations.push('no_consumers');
  return {
    payload: {
      node_ok: nodeOk,
      vhost: cfg.vhost,
      queues_matched: rows.length,
      queues_without_stats: withoutStats,
      messages_ready_total: total,
      messages_ready_max: max,
      over_ready: overReady.slice(0, MAX_FINDINGS),
      queues_over_ready: overReady.length,
      without_consumers: tooLong.slice(0, MAX_FINDINGS),
      queues_without_consumers_too_long: tooLong.length,
      timers_discarded: discarded,
      violations,
    },
    state: { target, queues },
  };
}

function credentials(secrets: RabbitSecrets): { readonly username: string; readonly password: string } {
  const auth = secrets.auth;
  if (auth === undefined || auth === null || typeof auth !== 'object') throw new RabbitFailure('secret_missing', { field: 'auth' });
  for (const value of [auth.username, auth.password]) {
    const state = secretState(value);
    if (state !== 'ok') throw new RabbitFailure(state, { field: 'auth' });
  }
  // Basic authentication ends the user name at the first colon
  if (auth.username.includes(':')) throw new RabbitFailure('secret_invalid', { field: 'auth' });
  return auth;
}

export async function runRabbit(config: unknown, secrets: RabbitSecrets, options: RabbitRunOptions): Promise<RabbitResult> {
  const started = options.clock.now();
  // Whatever goes wrong, the timers of the previous run come back unchanged: a failed run observed nothing.
  const done = (code: RabbitErrorCode | null, params: Params, payload: RabbitPayload | null = null, state: RabbitState | null = options.state): RabbitResult => ({
    ok: code === null,
    latency_ms: elapsedMs(options.clock, started),
    error: code === null ? null : { code, params },
    payload,
    state,
  });

  if (!isValidTimeout(options.timeoutMs)) return done('timeout_invalid', {});
  if (!isTlsMinVersion(options.tlsMinVersion)) return done('options_invalid', { field: 'tlsMinVersion' });
  if (!validLimits(options.limits)) return done('limits_invalid', {});
  if (!validPolicy(options.policy)) return done('options_invalid', { field: 'policy' });
  const parsed = parseRabbitConfig(config);
  if (!parsed.ok) return done('config_invalid', { field: parsed.field, reason: parsed.reason });
  const cfg = parsed.value;

  const deadline = startDeadline(options.timeoutMs, options.signal);
  const scope = new SocketScope();
  try {
    const auth = credentials(secrets);
    const basic = Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64');
    const address = await approveTarget({ host: bareHost(cfg.host), port: cfg.port }, options.dial, deadline);
    // The contract has neither a CA nor a switch for the verification: https is verified against the roots of the process.
    const tls: TlsSettings = { host: cfg.host, verify: true, minVersion: options.tlsMinVersion, ca: null, alpn: ['http/1.1'] };
    const target: Target = {
      cfg,
      address,
      authorization: `Basic ${basic}`,
      context: cfg.https ? secureContext(tls) : null,
      tls,
      maxBytes: options.limits.maxResponseBytes,
    };
    if (cfg.https && target.context === null) throw new RabbitFailure('tls_failed');

    // 1. node health
    const health = await get(target, '/api/health/checks/alarms', scope, deadline);
    const nodeOk = nodeHealthy(health);

    // 2. queues of the vhost (the vhost is percent-encoded: "/" becomes "%2F")
    const query = new URLSearchParams({
      page: '1',
      page_size: String(options.limits.maxQueues + 1),
      columns: 'name,messages_ready,consumers',
    });
    const filter = brokerFilter(cfg.queues);
    if (filter !== null) {
      query.set('use_regex', 'true');
      query.set('name', filter);
    }
    const listed = await get(target, `/api/queues/${encodeURIComponent(cfg.vhost)}?${query.toString()}`, scope, deadline);
    checkStatus(listed.status, 'queues');
    // the filter of the broker is a hint; the mask is applied here
    const rows = parseQueues(listed.body, options.limits.maxQueues, filter !== null).filter((row) => globMatch(cfg.queues, row.name));

    const now = options.clock.now();
    // without a usable clock nothing can be said about durations: the timers stay as they were
    if (!isEpochMs(now)) return done('clock_invalid', {});
    const { payload, state } = assessQueues(rows, nodeOk, cfg, options, now, leakForms([auth.password, basic]));
    if (payload.queues_without_stats > 0 && options.policy.queuesWithoutStats === 'fail') {
      return done('stats_missing', { queues: payload.queues_without_stats }, payload, state);
    }
    switch (payload.violations[0]) {
      case 'node_unhealthy':
        return done('node_unhealthy', {}, payload, state);
      case 'ready_exceeded':
        return done('ready_exceeded', { queues: payload.queues_over_ready, max_ready: cfg.max_ready }, payload, state);
      case 'no_consumers':
        return done('no_consumers', { queues: payload.queues_without_consumers_too_long, no_consumers_s: cfg.no_consumers_s }, payload, state);
      default:
        return done(null, {}, payload, state);
    }
  } catch (error) {
    if (error instanceof DeadlineError) return done(error.why, {});
    if (error instanceof CheckFailure || error instanceof RabbitFailure) return done(error.code, error.params);
    return done('connect_failed', {});
  } finally {
    deadline.dispose();
    scope.destroyAll();
  }
}
