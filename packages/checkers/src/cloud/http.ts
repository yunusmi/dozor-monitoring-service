import {
  type CheckError,
  type HttpCondition,
  type HttpEvaluation,
  type HttpExpect,
  type HttpOutcome,
  type HttpRules,
  type Issue,
  type JsonBody,
  type ParamValue,
  describeValue,
  evaluateHttpResult,
  evaluateJsonPath,
  validateHttpExpect,
} from '@dozor/core/checks';
import type { Socket } from 'node:net';
import { Client, type Dispatcher } from 'undici';
import { type Body, type BodyLimits, readBody, validBodyLimits } from './body.ts';
import { Deadline, isTimeout, raceSignal } from './clock.ts';
import { type MutablePhases, assertEnv, connectGuarded, emptyPhases, handshake, roundPhases } from './connect.ts';
import { NetworkError, RefusedError, failure, problemOf, refusal } from './errors.ts';
import { type CheckHeader, secretValues, validUserAgent, validateHeaders } from './headers.ts';
import { Redactor } from './redact.ts';
import type { Cancelled, Failure, Phases, ProbeEnv, Refusal } from './types.ts';
import { type Target, checkTarget, redirectTarget } from './url.ts';

export const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

// checks.config of kind=http with base_url put in front and the secrets put into the headers by the caller.
export interface HttpCheckConfig {
  readonly baseUrl: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly headers: readonly CheckHeader[];
  readonly expect: HttpExpect;
}

// Not in the spec, so nothing here has a default: the caller states the rule.
export interface HttpCheckOptions {
  // covers everything: resolution, connection, TLS, all redirects, the whole body
  readonly timeoutMs: number;
  readonly rules: HttpRules;
  readonly redirects:
    | { readonly mode: 'none' }
    // allowDowngrade: https to http
    | { readonly mode: 'follow'; readonly max: number; readonly allowDowngrade: boolean };
  readonly body: BodyLimits;
  readonly previewMaxChars: number;
  // where the response time (max_ms, latency_ms) ends
  readonly latencyEnds: 'headers' | 'body';
  readonly userAgent: string;
  readonly signal?: AbortSignal | undefined;
}

export interface HttpHop {
  readonly status: number;
  readonly phases: Phases;
}

export interface HttpResponseResult {
  readonly kind: 'response';
  readonly ok: boolean;
  readonly error: CheckError | null;
  readonly conditions: readonly HttpCondition[];
  readonly status: number;
  readonly latencyMs: number;
  // sums over all hops
  readonly phases: Phases;
  // every answer on the way, the last one is the response itself; no URLs, they may carry secrets
  readonly hops: readonly HttpHop[];
  readonly tlsVersion: string | null;
  readonly body: {
    readonly state: Body['state'];
    readonly wireBytes: number;
    // customer data: redacted, bounded, plain text (never HTML)
    readonly preview: string;
  };
}

export interface HttpFailure extends Failure {
  readonly conditions: readonly HttpCondition[];
  readonly hops: readonly HttpHop[];
}

export interface HttpRefusal extends Refusal {
  readonly conditions: readonly HttpCondition[];
}

export type HttpCheckResult = HttpResponseResult | HttpFailure | HttpRefusal | Cancelled;

export const MAX_REDIRECTS = 10;
export const MAX_PREVIEW_CHARS = 16_384;
const MAX_RESPONSE_HEADERS = 16_384;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

const isIntBetween = (n: unknown, min: number, max: number): boolean => typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;

export function validateHttpCheck(config: HttpCheckConfig, options: HttpCheckOptions): readonly Issue[] {
  const issues: Issue[] = [];
  const invalid = (what: string): void => void issues.push({ key: `checks.config.${what}_invalid`, params: {} });
  if (!HTTP_METHODS.includes(config.method)) invalid('method');
  issues.push(...validateHeaders(config.headers));
  const { rules } = options;
  if (
    (rules.statusForms !== 'single' && rules.statusForms !== 'single_list_class') ||
    typeof rules.looseTextEquality !== 'boolean' ||
    (rules.jsonPathWithoutEquals !== 'exists' && rules.jsonPathWithoutEquals !== 'reject') ||
    (rules.maxMsBound !== 'inclusive' && rules.maxMsBound !== 'strict')
  ) {
    invalid('rules');
  }
  if (typeof config.expect !== 'object' || config.expect === null) invalid('expect');
  else {
    const expect = validateHttpExpect(config.expect, rules);
    if (!expect.ok) issues.push(...expect.issues);
  }
  if (!isTimeout(options.timeoutMs)) invalid('timeout');
  const { redirects } = options;
  if (
    redirects.mode !== 'none' &&
    (redirects.mode !== 'follow' || !isIntBetween(redirects.max, 1, MAX_REDIRECTS) || typeof redirects.allowDowngrade !== 'boolean')
  ) {
    invalid('redirects');
  }
  if (!validBodyLimits(options.body)) invalid('body_limits');
  if (!isIntBetween(options.previewMaxChars, 0, MAX_PREVIEW_CHARS)) invalid('preview');
  if (options.latencyEnds !== 'headers' && options.latencyEnds !== 'body') invalid('latency');
  if (!validUserAgent(options.userAgent)) invalid('user_agent');
  return issues;
}

interface Exchange {
  readonly status: number;
  readonly headers: Dispatcher.ResponseData['headers'];
  readonly stream: Dispatcher.ResponseData['body'];
  readonly tlsVersion: string | null;
  readonly close: () => void;
}

// One request on one connection that is closed afterwards: nothing is shared between checks or customers.
async function exchange(
  env: ProbeEnv,
  target: Target,
  method: HttpMethod,
  headers: Record<string, string>,
  deadline: Deadline,
  phases: MutablePhases,
): Promise<Exchange> {
  let connection: Socket = await connectGuarded(env, target.host, target.port, deadline, phases);
  let tlsVersion: string | null = null;
  if (target.secure) {
    const tls = await handshake(env, connection, { host: target.host, minVersion: 'TLSv1.2', ciphers: null, mode: 'verify' }, deadline, phases);
    // read now: a closed connection does not know its version any more
    tlsVersion = tls.getProtocol();
    connection = tls;
  }
  let handedOver = false;
  const client = new Client(target.url.origin, {
    // undici gets the checked connection and cannot open another one
    connect: (_options, callback) => {
      const first = !handedOver;
      handedOver = true;
      // undici does not expect the answer inside the call
      process.nextTick(() => {
        if (first && !connection.destroyed) callback(null, connection);
        else callback(new NetworkError('ECONNRESET'), null);
      });
    },
    pipelining: 1,
    allowH2: false,
    maxHeaderSize: MAX_RESPONSE_HEADERS,
    // the deadline of the check covers all of them
    headersTimeout: 0,
    bodyTimeout: 0,
  });
  const close = (): void => {
    connection.destroy();
    // the requests of this client are over, there is nothing left to report
    client.destroy().catch(() => undefined);
  };
  try {
    deadline.assertRunning();
    const startedAt = env.clock.monotonicMs();
    const request = client.request({
      method,
      path: `${target.url.pathname}${target.url.search}`,
      headers,
      signal: deadline.signal,
      reset: true, // Connection: close
      ...(method === 'GET' || method === 'HEAD' ? {} : { body: '' }),
    });
    const response = await raceSignal(request, deadline.signal, (late) => late.body.on('error', () => undefined).destroy());
    phases.ttfb = env.clock.monotonicMs() - startedAt;
    // destroying an unread body emits an error nobody waits for
    response.body.on('error', () => undefined);
    return { status: response.statusCode, headers: response.headers, stream: response.body, tlsVersion, close };
  } catch (error) {
    close();
    throw error;
  }
}

const single = (header: string | string[] | undefined): string | null =>
  typeof header === 'string' ? header : Array.isArray(header) ? (header.length === 1 ? (header[0] ?? null) : null) : null;

function requestHeaders(headers: readonly CheckHeader[], userAgent: string): Record<string, string> {
  const result: Record<string, string> = { 'user-agent': userAgent, accept: '*/*', 'accept-encoding': 'gzip, br' };
  for (const { name, value } of headers) result[name.toLowerCase()] = value;
  return result;
}

const sum = (list: readonly (number | null)[]): number | null =>
  list.reduce<number | null>((acc, ms) => (ms === null ? acc : (acc ?? 0) + ms), null);

const totalPhases = (list: readonly Phases[]): Phases =>
  roundPhases({
    dns: sum(list.map((p) => p.dns)),
    tcp: sum(list.map((p) => p.tcp)),
    tls: sum(list.map((p) => p.tls)),
    ttfb: sum(list.map((p) => p.ttfb)),
  });

// "303: GET", and what every browser does with POST on 301 and 302.
function redirectMethod(method: HttpMethod, status: number): HttpMethod {
  if (method === 'HEAD') return 'HEAD';
  if (status === 303) return 'GET';
  return (status === 301 || status === 302) && method === 'POST' ? 'GET' : method;
}

function parseJson(body: Body): JsonBody {
  if (body.state !== 'complete') return { valid: false };
  const text = new TextDecoder('utf-8').decode(body.data); // drops a byte order mark
  try {
    const value: unknown = JSON.parse(text);
    return { valid: true, value };
  } catch (error) {
    // RangeError: nested too deeply for the parser
    if (error instanceof SyntaxError || error instanceof RangeError) return { valid: false };
    throw error;
  }
}

// The values a condition compares are customer data and may be the echoed secret. Secrets are replaced in the full
// value before core shortens it: a cut secret could not be recognized any more.
function withoutSecrets(evaluation: HttpEvaluation, expect: HttpExpect, body: JsonBody, redactor: Redactor): Pick<HttpEvaluation, 'error' | 'conditions'> {
  const found = expect.json_path !== undefined && body.valid ? evaluateJsonPath(body.value, expect.json_path) : null;
  const describe = (value: unknown): string =>
    typeof value === 'object' && value !== null
      ? describeValue(value)
      : typeof value === 'string'
        ? describeValue(redactor.secrets(value))
        : redactor.secrets(describeValue(value));
  const actual = found?.found === true ? describe(found.value) : null;
  const expected = expect.equals === undefined ? null : describe(expect.equals);
  const conditions = evaluation.conditions.map((c): HttpCondition => (c.kind === 'json_path' ? { ...c, expected, actual: c.actual === null ? null : actual } : c));
  const { error } = evaluation;
  if (error === null) return { error, conditions };
  const params: Record<string, ParamValue> = { ...error.params };
  if (error.key === 'checks.http.json_path_mismatch') {
    params.expected = expected;
    params.actual = actual;
  }
  if (typeof params.path === 'string') params.path = redactor.secrets(params.path);
  return { error: { ...error, params }, conditions };
}

export async function runHttpCheck(env: ProbeEnv, config: HttpCheckConfig, options: HttpCheckOptions): Promise<HttpCheckResult> {
  assertEnv(env);
  const issues = validateHttpCheck(config, options);
  if (issues.length > 0) return { ...refusal(new RefusedError('config_invalid', { issue: issues[0]?.key ?? null })), conditions: [] };

  const deadline = new Deadline(env.clock, options.timeoutMs, options.signal);
  const redactor = new Redactor(secretValues(config.headers));
  const { expect } = config;
  const { rules } = options;
  const hops: HttpHop[] = [];
  const allPhases: MutablePhases[] = [];
  let open: Exchange | null = null;

  const evaluate = (outcome: HttpOutcome): Pick<HttpEvaluation, 'ok' | 'error' | 'conditions'> => {
    const evaluation = evaluateHttpResult(expect, outcome, rules);
    return { ok: evaluation.ok, ...withoutSecrets(evaluation, expect, outcome.kind === 'response' ? outcome.body : { valid: false }, redactor) };
  };

  try {
    deadline.assertRunning();
    let target = checkTarget(config.baseUrl, config.path);
    let { method } = config;
    let headers = requestHeaders(config.headers, options.userAgent);

    for (;;) {
      const phases = emptyPhases();
      allPhases.push(phases);
      open = await exchange(env, target, method, headers, deadline, phases);
      hops.push({ status: open.status, phases: roundPhases(phases) });

      const location = open.headers.location;
      if (options.redirects.mode === 'follow' && REDIRECT_STATUSES.has(open.status) && location !== undefined) {
        open.close();
        if (hops.length > options.redirects.max) throw new NetworkError('ERR_TOO_MANY_REDIRECTS');
        const next = single(location);
        if (next === null) throw new NetworkError('ERR_BAD_REDIRECT');
        const following = redirectTarget(target, next, options.redirects.allowDowngrade);
        // the headers of the check belong to its origin; another origin gets none of them, also on the way back
        if (following.url.origin !== target.url.origin) headers = requestHeaders([], options.userAgent);
        method = redirectMethod(method, open.status);
        target = following;
        continue;
      }

      const headersAt = deadline.elapsedMs;
      const encoding = open.headers['content-encoding'];
      const body = await readBody(open.stream, Array.isArray(encoding) ? encoding.join(',') : (encoding ?? ''), options.body, deadline.signal);
      const elapsedMs = Math.round(options.latencyEnds === 'headers' ? headersAt : deadline.elapsedMs);
      // an answer that arrived after the deadline does not count, even if the timer has not fired yet
      deadline.assertRunning();

      const json: JsonBody = expect.json_path === undefined ? { valid: false } : parseJson(body);
      const evaluation = evaluate({ kind: 'response', status: open.status, elapsedMs, body: json });
      const tooLarge = body.state === 'truncated' && options.body.onExceeded === 'fail';
      const tooLargeError: CheckError = { key: 'checks.http.body_too_large', text: null, params: { maxBytes: options.body.maxBytes, maxDecodedBytes: options.body.maxDecodedBytes } };
      return {
        kind: 'response',
        ok: evaluation.ok && !tooLarge,
        error: evaluation.error ?? (tooLarge ? tooLargeError : null),
        conditions: evaluation.conditions,
        status: open.status,
        latencyMs: elapsedMs,
        phases: totalPhases(allPhases),
        hops,
        tlsVersion: open.tlsVersion,
        body: {
          state: body.state,
          wireBytes: body.wireBytes,
          preview: redactor.preview(new TextDecoder('utf-8').decode(body.data), body.state === 'complete', options.previewMaxChars),
        },
      };
    }
  } catch (error) {
    const latencyMs = Math.round(deadline.elapsedMs);
    const problem = problemOf(error, deadline);
    if (problem.kind === 'cancelled') return { kind: 'cancelled' };
    if (problem.kind === 'refused') {
      problem.error.hop = hops.length;
      return { ...refusal(problem.error), conditions: evaluate({ kind: 'network_error', code: null }).conditions };
    }
    const evaluation = evaluate(
      problem.kind === 'timeout' ? { kind: 'timeout', timeoutMs: options.timeoutMs } : { kind: 'network_error', code: problem.code },
    );
    const base = failure(problem, options.timeoutMs, latencyMs, totalPhases(allPhases));
    return { ...base, error: evaluation.error ?? base.error, conditions: evaluation.conditions, hops };
  } finally {
    open?.close();
    deadline.dispose();
  }
}
