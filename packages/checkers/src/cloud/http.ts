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
  comparisonText,
  describeValue,
  evaluateHttpResult,
  evaluateJsonPath,
  validateHttpExpect,
} from '@dozor/core/checks';
import type { Socket } from 'node:net';
import type { SecureVersion } from 'node:tls';
import { type Body, type BodyLimits, decodeBody, validBodyLimits } from './body.ts';
import { Deadline, isTimeout, raceSignal } from './clock.ts';
import { type MutablePhases, assertEnv, connectGuarded, emptyPhases, handshake, roundPhases, trustIssues } from './connect.ts';
import { NetworkError, configRefusal, failure, problemOf, refusal } from './errors.ts';
import { type CheckHeader, MAX_HEADER_CHARS, secretValues, validUserAgent, validateHeaders } from './headers.ts';
import { bodyForPath, parseMarkedJson } from './json.ts';
import { Redactor } from './redact.ts';
import type { Cancelled, Failure, Phases, ProbeEnv, Refusal } from './types.ts';
import { type Target, type UrlRules, checkTarget, redirectTarget, urlIssue } from './url.ts';
import { type WireRequest, type WireResponse, exchange } from './wire.ts';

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
  // names and values of the custom headers together, at most MAX_HEADER_CHARS
  readonly maxHeaderChars: number;
  // the oldest accepted version for https
  readonly minTlsVersion: 'TLSv1.2' | 'TLSv1.3';
  // the form of base URLs (Q-39); which addresses may be reached is the policy's decision
  readonly url: UrlRules;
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

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

const isIntBetween = (n: unknown, min: number, max: number): boolean => typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;

// The path of an endpoint before it is saved, when the base URL is not known yet or belongs to several environments.
export function validateHttpUrl(baseUrl: string, path: string, rules: UrlRules): readonly Issue[] {
  const issue = urlIssue(baseUrl, path, rules);
  return issue === null ? [] : [{ key: issue, params: {} }];
}

export function validateHttpCheck(config: HttpCheckConfig, options: HttpCheckOptions): readonly Issue[] {
  const issues: Issue[] = [];
  const invalid = (what: string): void => void issues.push({ key: `checks.config.${what}_invalid`, params: {} });
  if (!HTTP_METHODS.includes(config.method)) invalid('method');
  issues.push(...validateHeaders(config.headers, options.maxHeaderChars));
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
  if (!isIntBetween(options.maxHeaderChars, 0, MAX_HEADER_CHARS)) invalid('header_limit');
  const versions: readonly SecureVersion[] = ['TLSv1.2', 'TLSv1.3'];
  if (!versions.includes(options.minTlsVersion)) invalid('tls_version');
  const { url } = options;
  if (url.via !== 'cloud' && url.via !== 'agent') invalid('url_rules');
  return issues;
}

interface Exchange {
  readonly response: WireResponse;
  readonly tlsVersion: string | null;
  readonly close: () => void;
}

// One request on one connection that is closed afterwards: nothing is shared between checks or customers.
async function send(
  env: ProbeEnv,
  target: Target,
  method: HttpMethod,
  headers: readonly CheckHeader[],
  options: HttpCheckOptions,
  deadline: Deadline,
  phases: MutablePhases,
): Promise<Exchange> {
  let connection: Socket = await connectGuarded(env, target.host, target.port, deadline, phases);
  let tlsVersion: string | null = null;
  if (target.secure) {
    const tls = await handshake(env, connection, { host: target.host, minVersion: options.minTlsVersion, ciphers: null, mode: 'verify' }, deadline, phases);
    // read now: a closed connection does not know its version any more
    tlsVersion = tls.getProtocol();
    connection = tls;
  }
  const socket = connection;
  const close = (): void => void socket.destroy();
  try {
    deadline.assertRunning();
    const startedAt = env.clock.monotonicMs();
    const request: WireRequest = {
      method,
      path: `${target.url.pathname}${target.url.search}`,
      headers: requestHeaders(target, method, headers, options.userAgent),
      maxBytes: options.body.maxBytes,
    };
    const answer = exchange(socket, request, () => {
      phases.ttfb = env.clock.monotonicMs() - startedAt;
    });
    return { response: await raceSignal(answer, deadline.signal), tlsVersion, close };
  } catch (error) {
    close();
    throw error;
  }
}

// Methods that promise a body: without a length some servers wait for one or answer 411.
const WITH_BODY: ReadonlySet<HttpMethod> = new Set<HttpMethod>(['POST', 'PUT', 'PATCH']);

function requestHeaders(target: Target, method: HttpMethod, headers: readonly CheckHeader[], userAgent: string): readonly (readonly [string, string])[] {
  const own = new Set(headers.map(({ name }) => name.toLowerCase()));
  const standard: readonly (readonly [string, string])[] = [
    ['User-Agent', userAgent],
    ['Accept', '*/*'],
    ['Accept-Encoding', 'gzip, br'],
  ];
  return [
    ['Host', target.url.host],
    ...standard.filter(([name]) => !own.has(name.toLowerCase())),
    ...headers.map(({ name, value }) => [name, value] as const),
    ...(WITH_BODY.has(method) ? [['Content-Length', '0'] as const] : []),
    ['Connection', 'close'],
  ];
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

// Only a complete body is read as JSON, through the bounded pass of json.ts, never straight into JSON.parse.
function parseJson(body: Body, path: string): JsonBody {
  return body.state === 'complete' ? bodyForPath(parseMarkedJson(body.data), path) : { valid: false };
}

// The values a condition compares are customer data and may be the echoed secret. Secrets are replaced in the full
// value before core shortens it: a cut secret could not be recognized any more.
export function withoutSecrets(evaluation: HttpEvaluation, expect: HttpExpect, body: JsonBody, redactor: Redactor): Pick<HttpEvaluation, 'error' | 'conditions'> {
  const found = expect.json_path !== undefined && body.valid ? evaluateJsonPath(body.value, expect.json_path) : null;
  const describe = (value: unknown): string =>
    typeof value === 'object' && value !== null
      ? describeValue(value)
      : typeof value === 'string'
        ? describeValue(redactor.value(value))
        : redactor.value(describeValue(value));
  const actual = found?.found === true ? describe(found.value) : null;
  const expected = expect.equals === undefined ? evaluation.conditions.find((c) => c.kind === 'json_path')?.expected ?? null : describe(expect.equals);
  const conditions = evaluation.conditions.map((c): HttpCondition => (c.kind === 'json_path' ? { ...c, expected, actual: c.actual === null ? null : actual } : c));
  const { error } = evaluation;
  if (error === null) return { error, conditions };
  const params: Record<string, ParamValue> = { ...error.params };
  if (error.key === 'checks.http.json_path_mismatch' || error.key === 'checks.http.json_path_not_number' || error.key === 'checks.http.json_path_out_of_range') {
    params.expected = expected;
    params.actual = actual;
  }
  if (typeof params.path === 'string') params.path = redactor.value(params.path);
  const text = expect.gte === undefined && expect.lte === undefined ? error.text : comparisonText(error.key, actual, expect) ?? error.text;
  return { error: { ...error, text, params }, conditions };
}

export async function runHttpCheck(env: ProbeEnv, config: HttpCheckConfig, options: HttpCheckOptions): Promise<HttpCheckResult> {
  assertEnv(env);
  const issues = [...validateHttpCheck(config, options), ...trustIssues(env.trust)];
  if (issues.length > 0) return { ...refusal(configRefusal(issues)), conditions: [] };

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
    let target = checkTarget(config.baseUrl, config.path, options.url);
    let { method } = config;
    let { headers } = config;

    for (;;) {
      const phases = emptyPhases();
      allPhases.push(phases);
      open = await send(env, target, method, headers, options, deadline, phases);
      const { status, location, contentEncoding } = open.response;
      hops.push({ status, phases: roundPhases(phases) });

      if (options.redirects.mode === 'follow' && REDIRECT_STATUSES.has(status) && location.length > 0) {
        open.close();
        if (hops.length > options.redirects.max) throw new NetworkError('ERR_TOO_MANY_REDIRECTS');
        const [next] = location;
        if (next === undefined || location.length > 1) throw new NetworkError('ERR_BAD_REDIRECT');
        const following = redirectTarget(target, next, options.redirects.allowDowngrade);
        // the headers of the check belong to its origin; another origin gets none of them, also on the way back
        if (following.url.origin !== target.url.origin) headers = [];
        method = redirectMethod(method, status);
        target = following;
        continue;
      }

      const headersAt = deadline.elapsedMs;
      const wire = await raceSignal(open.response.body, deadline.signal);
      const bodyAt = deadline.elapsedMs;
      const body = await decodeBody(wire, contentEncoding, options.body, deadline.signal);
      const elapsedMs = Math.round(options.latencyEnds === 'headers' ? headersAt : bodyAt);
      // an answer that arrived after the deadline does not count, even if the timer has not fired yet
      deadline.assertRunning();

      const json: JsonBody = expect.json_path === undefined ? { valid: false } : parseJson(body, expect.json_path);
      const evaluation = evaluate({ kind: 'response', status, elapsedMs, body: json });
      const tooLarge = body.state === 'truncated' && options.body.onExceeded === 'fail';
      const tooLargeError: CheckError = { key: 'checks.http.body_too_large', text: null, params: { maxBytes: options.body.maxBytes, maxDecodedBytes: options.body.maxDecodedBytes } };
      return {
        kind: 'response',
        ok: evaluation.ok && !tooLarge,
        error: evaluation.error ?? (tooLarge ? tooLargeError : null),
        conditions: evaluation.conditions,
        status,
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
