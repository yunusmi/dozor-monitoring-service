import { createHash } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { SecureContext } from 'node:tls';
import {
  approveTarget,
  bareHost,
  caSecretState,
  ByteQueue,
  CheckFailure,
  DeadlineError,
  elapsedMs,
  GuardedStream,
  isTlsMinVersion,
  isValidTimeout,
  leakForms,
  loginSecret,
  leaks,
  notAVerdict,
  openTcp,
  parseRabbitmq,
  secureContext,
  SHARED_CODE_SUBJECTS,
  SocketScope,
  startDeadline,
  startTls,
  type CheckResult,
  type CodeSubjects,
  type Deadline,
  type Params,
  type Parsed,
  type RunOptions,
  type SharedErrorCode,
  type TlsSettings,
} from '../data-shared/index.ts';
import { member, parseBoundedJson, textOf, type JsonBounds } from './bounded-json.ts';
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
  | 'queue_list_too_large'
  | 'too_many_queues'
  | 'stats_missing'
  | RabbitViolation;

export type RabbitViolation = 'node_unhealthy' | 'ready_exceeded' | 'no_consumers';

export const RABBIT_CODE_SUBJECTS: CodeSubjects<RabbitErrorCode> = {
  ...SHARED_CODE_SUBJECTS,
  limits_invalid: 'agent',
  clock_invalid: 'agent',
  auth_failed: 'target',
  forbidden: 'target',
  http_error: 'target',
  vhost_not_found: 'target',
  // an answer too large for what was asked for: a page of something else
  response_too_large: 'target',
  // a list of the broker (status 200) that is larger than the limits of the checker
  queue_list_too_large: 'own_limit',
  too_many_queues: 'own_limit',
  stats_missing: 'policy',
  node_unhealthy: 'target',
  ready_exceeded: 'target',
  no_consumers: 'target',
};
export const RABBIT_NOT_A_VERDICT: ReadonlySet<RabbitErrorCode> = notAVerdict(RABBIT_CODE_SUBJECTS);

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
  // https only: whether the certificate is verified, and whether a CA of the tenant replaces the roots of the process.
  readonly reject_unauthorized: boolean;
  readonly ca: boolean;
}

// Resolved values of the secrets the config refers to. `auth` is a `login` secret: `username:password`.
export interface RabbitSecrets {
  readonly auth?: string | undefined;
  readonly ca?: string | undefined;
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
  // Upper bound of the body of the queue list in bytes (the answer to the health request has a smaller one of its own).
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
  // Whether the certificate of the broker was verified; false with reject_unauthorized: false, null for http.
  readonly tls_verified: boolean | null;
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
  const { mgmt_url, vhost, queues, max_ready, no_consumers_s, reject_unauthorized, ca } = parsed.value;
  let url: URL;
  try {
    url = new URL(mgmt_url);
  } catch {
    return refused('mgmt_url', 'invalid_url');
  }
  const https = url.protocol === 'https:';
  if (!https && url.protocol !== 'http:') return refused('mgmt_url', 'invalid_scheme');
  // the contract refuses these already (MgmtUrl, Vhost, the mask); what follows is the second line, should it ever change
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
      reject_unauthorized,
      ca: ca !== undefined,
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
async function get(target: Target, what: 'health' | 'queues', path: string, maxBytes: number, scope: SocketScope, deadline: Deadline): Promise<HttpAnswer> {
  const { cfg } = target;
  const tcp = await openTcp(scope, target.address, cfg.port, deadline);
  const socket: Socket = target.context === null ? tcp : await startTls(scope, tcp, target.context, target.tls, deadline);
  // a socket that is already closed gives no event: nobody would ever be told
  if (socket.destroyed) throw new RabbitFailure('connect_failed');
  const guard = new HttpGuard(maxBytes);
  const stream = scope.add(new GuardedStream(socket, guard));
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
    if (error instanceof DeadlineError) throw error;
    const bodyTooLarge = error instanceof RabbitFailure && error.code === 'response_too_large';
    if (bodyTooLarge || stream.violation === 'response_too_large') {
      // The status is judged before the size: what a proxy writes around its 502 does not matter, however long it is.
      if (guard.status !== null && guard.status !== 200) return { status: guard.status, body: Buffer.alloc(0) };
      const list = what === 'queues' && guard.status === 200 && (bodyTooLarge || guard.oversized === 'body');
      throw new RabbitFailure(list ? 'queue_list_too_large' : 'response_too_large', { limit_bytes: maxBytes });
    }
    // the guard knows why the stream ended, the failure only that it did
    if (error instanceof RabbitFailure && stream.violation === null) throw error;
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

// The answer to the health request is one short object, with the list of the alarms when there are some.
const MAX_HEALTH_BYTES = 16 * 1024;
const HEALTH_BOUNDS: JsonBounds = { strings: 2048, values: 2048, objects: 512, arrays: 8, depth: 8 };

// The columns asked for give four strings and three members per queue; twice that leaves room for a broker that adds some.
function queueBounds(maxQueues: number): JsonBounds {
  const items = maxQueues + 1;
  return { strings: 8 * items + 64, values: 8 * items + 64, objects: items + 8, arrays: 8, depth: 8 };
}

function parseJson(body: Buffer, bounds: JsonBounds, tooLarge: 'response_too_large' | 'queue_list_too_large'): unknown {
  const parsed = parseBoundedJson(body, bounds);
  if (parsed.ok) return parsed.value;
  throw new RabbitFailure(parsed.why === 'too_large' ? tooLarge : 'bad_response');
}

// GET /api/health/checks/alarms: 200 {"status":"ok"} without alarms, 503 {"status":"failed", ...} with alarms. Anything else is
// not an answer of the broker: a proxy that says 200 or 503 by itself knows nothing about the node.
function nodeHealthy(answer: HttpAnswer): boolean {
  if (answer.status === 503) {
    const parsed = parseBoundedJson(answer.body, HEALTH_BOUNDS);
    if (!parsed.ok || textOf(member(parsed.value, 'status').value) !== 'failed') throw new RabbitFailure('http_error', { status: 503 });
    return false;
  }
  checkStatus(answer.status, 'health');
  if (textOf(member(parseJson(answer.body, HEALTH_BOUNDS, 'response_too_large'), 'status').value) !== 'ok') throw new RabbitFailure('bad_response');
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

// Absent is undefined; present but not a counter is a broken answer.
function optionalCounter(json: unknown, key: 'messages_ready' | 'consumers' | 'filtered_count' | 'total_count' | 'item_count'): number | undefined {
  const found = member(json, key);
  if (!found.present) return undefined;
  const value = counter(found.value);
  if (value === null) throw new RabbitFailure('bad_response');
  return value;
}

// The page asked for is larger than maxQueues, so a complete answer holds exactly as many items as it says there are. A page that
// says something else (or nothing, as a bare list does) hides queues, and hidden queues would look like a healthy broker.
function parseQueues(body: Buffer, maxQueues: number, filterSent: boolean): QueueRow[] {
  // a page is an object; anything else (a page of HTML) is no list, whatever its size is
  if (!/^[ \t\r\n]*\{/.test(body.toString('latin1', 0, 64))) throw new RabbitFailure('bad_response');
  const json = parseJson(body, queueBounds(maxQueues), 'queue_list_too_large');
  const items = member(json, 'items').value;
  if (!Array.isArray(items)) throw new RabbitFailure('bad_response');
  const list: readonly unknown[] = items;
  const filtered = optionalCounter(json, 'filtered_count');
  const total = optionalCounter(json, 'total_count');
  // total_count is the number of all queues of the vhost: with a filter it says nothing about this page
  const count = filtered ?? (filterSent ? undefined : total);
  if (count === undefined) throw new RabbitFailure('bad_response');
  if (count > maxQueues || list.length > maxQueues) throw new RabbitFailure('too_many_queues', { limit: maxQueues });
  const shown = optionalCounter(json, 'item_count');
  if (shown !== undefined && shown !== list.length) throw new RabbitFailure('bad_response');
  if (!filterSent && total !== undefined && total !== count) throw new RabbitFailure('bad_response');
  if (count !== list.length) throw new RabbitFailure('bad_response');
  const names = new Set<string>();
  return list.map((item) => {
    const name = textOf(member(item, 'name').value);
    if (name === undefined || name.length === 0 || name.length > MAX_NAME) throw new RabbitFailure('bad_response');
    // a queue is listed once per vhost: a second row would be counted twice and share its timer
    if (names.has(name)) throw new RabbitFailure('bad_response');
    names.add(name);
    // an absent counter is "no statistics"
    return { name, messages_ready: optionalCounter(item, 'messages_ready') ?? null, consumers: optionalCounter(item, 'consumers') ?? null };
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
      tls_verified: cfg.https ? cfg.reject_unauthorized : null,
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
  const login = loginSecret(secrets.auth);
  if (login.state !== 'ok') throw new RabbitFailure(login.state, { field: 'auth' });
  return login;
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
    let ca: string | null = null;
    if (cfg.ca) {
      const state = caSecretState(secrets.ca);
      if (state !== 'ok' || secrets.ca === undefined) throw new RabbitFailure(state === 'ok' ? 'secret_missing' : state, { field: 'ca' });
      ca = secrets.ca;
    }
    const basic = Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64');
    const address = await approveTarget({ host: bareHost(cfg.host), port: cfg.port }, options.dial, deadline);
    // without a CA of the tenant, https is verified against the roots of the process
    const tls: TlsSettings = { host: cfg.host, verify: cfg.reject_unauthorized, minVersion: options.tlsMinVersion, ca, alpn: ['http/1.1'] };
    const target: Target = {
      cfg,
      address,
      authorization: `Basic ${basic}`,
      context: cfg.https ? secureContext(tls) : null,
      tls,
    };
    if (cfg.https && target.context === null) throw new RabbitFailure(ca === null ? 'tls_failed' : 'secret_invalid', ca === null ? {} : { field: 'ca' });

    // 1. node health
    const health = await get(target, 'health', '/api/health/checks/alarms', Math.min(MAX_HEALTH_BYTES, options.limits.maxResponseBytes), scope, deadline);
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
    const listed = await get(target, 'queues', `/api/queues/${encodeURIComponent(cfg.vhost)}?${query.toString()}`, options.limits.maxResponseBytes, scope, deadline);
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
