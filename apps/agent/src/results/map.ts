// THE mapping of checker results to the result message of the contract (T-072, T-073): error text, phases, assertions and
// whether the target was judged. No other module of the agent interprets a result of a checker.
//
// The contract has `ok` and a free `payload`. What the incident engine needs beyond that travels in the payload:
//   outcome        ok | fail | no_data (the words of @dozor/core/incidents); no_data never alerts
//   judges_target  false when the code is about the agent, its configuration, its limits or a policy: such a result is
//                  never a failure of the target (ok is false, outcome no_data)
//   subject        target | own_limit | agent | configuration | policy, for every code
//   at             when the run started (ISO), so a result sent late keeps its own time
// The contract has no field for the time of a result and none for the outcome: both are asked of T-070.
import type { z } from 'zod';
import type { CheckResult as CheckResultSchema } from '@dozor/contracts/agent-protocol';
import { MAX_CERT_SAN } from '@dozor/contracts/checks';
import type { Phases } from '@dozor/checkers/cloud';
import type { CodeSubject, Params } from '@dozor/checkers/data-shared';
import { NOT_ABOUT_TARGET, type FailureCode } from '@dozor/checkers/node';
import type { DialReason } from '../checks/network.ts';
import { AGENT_CODE_SUBJECTS, type RawRun } from '../checks/runners.ts';

export type ResultMessage = z.infer<typeof CheckResultSchema>;
export type Outcome = 'ok' | 'fail' | 'no_data';

export interface MapInput {
  readonly checkId: string;
  readonly envId: string;
  readonly raw: RawRun;
  readonly dial: DialReason | null;
  /** Epoch milliseconds of the start of the run. */
  readonly startedAtMs: number;
  /** Results the agent lost since its start because its buffer was full. */
  readonly droppedTotal: number;
}

export interface Mapped {
  readonly message: ResultMessage;
  readonly outcome: Outcome;
  readonly judgesTarget: boolean;
  readonly code: string | null;
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

interface Assertion {
  readonly name: string;
  readonly ok: boolean | null;
  readonly level?: string;
  readonly expected?: string | number | null;
  readonly actual?: string | number | null;
  readonly reason?: string | null;
  readonly params?: Params;
}

/** What one family of checkers says, before it becomes a message. */
interface Reading {
  readonly outcome: Outcome;
  readonly subject: CodeSubject | null;
  readonly code: string | null;
  readonly errorText: string | null;
  readonly params: Params;
  readonly latencyMs: number | null;
  readonly level?: string;
  readonly phases?: Phases;
  readonly assertions?: readonly Assertion[];
  readonly details?: unknown;
}

// ---- bounds of the payload (JsonPayload of the contract: depth 8, 5000 nodes, 200 keys, strings of 20,000) ----

const DETAIL_DEPTH = 5;
const MAX_ITEMS = 50;
const MAX_KEYS = 100;
const MAX_STRING = 2000;
/** Of one part (details, assertions): both together with the rest stay below the 5000 nodes of the contract. */
const MAX_NODES = 2000;
const MAX_ERROR = 1000;

/** Longest subject alternative name kept (the checker cuts names at 256 too; the API's `san` items are at most 256). */
const MAX_SAN_NAME = 256;
/** Items of a list of names looked at, at most: a malformed list never costs more than this. */
const MAX_SAN_SCAN = MAX_CERT_SAN * 4;
/**
 * Bytes the stored names take at most, as JSON text (quotes and escapes included). 50 names of 256 characters outside ASCII would be
 * ~38 KB: with a long chain that passes the 40 000 bytes of a stored payload (worker results/writer.ts), and the whole payload (expiry,
 * phases, assertions) would be dropped for the sake of the names. The budget keeps them a small part of it.
 */
export const MAX_SAN_BYTES = 4096;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A name a person can read as it is: 1-256 characters, not blank, no control character, no lone surrogate. */
function readableName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_SAN_NAME || value.trim() === '') return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return !LONE_SURROGATE.test(value);
}

/**
 * K4 (T-352): the subject alternative names of the server's certificate as stored (`details.chain[0].alt_names`, read by the API
 * as `san`), the same rule as the worker's result.ts: at most MAX_CERT_SAN names and MAX_SAN_BYTES bytes, each as the checker read it. A name that is not
 * readable as it is (too long, blank, control characters) is dropped, never cut or repaired; the API refuses the whole reading for
 * one such name. Not a list: null (the key is left out, the API says "not stored"); an empty list stays empty (no names).
 */
export function sanList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names: string[] = [];
  const items = value as readonly unknown[];
  // exactly the JSON text of the stored list: its brackets, each name with its quotes and escapes, a comma between two names
  let bytes = 2;
  for (let i = 0; i < items.length && i < MAX_SAN_SCAN && names.length < MAX_CERT_SAN; i++) {
    const item = items[i];
    if (!readableName(item)) continue;
    // the first names that fit: once the next one would pass the budget, the list ends (a later, shorter one is not picked instead)
    const cost = Buffer.byteLength(JSON.stringify(item), 'utf8') + (names.length === 0 ? 0 : 1);
    if (bytes + cost > MAX_SAN_BYTES) break;
    bytes += cost;
    names.push(item);
  }
  return names;
}

/** No NUL and no lone surrogate (isCleanText of the contract), at most `max` characters. */
export function cleanText(value: string, max: number): string {
  const cut = value.length > max ? value.slice(0, max) : value;
  return cut.replace(/\u0000/g, '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�');
}

/** A copy of `value` within the bounds of the payload: deeper parts, longer lists and texts are cut, the rest dropped. */
export function boundedJson(value: unknown): Json {
  let nodes = 0;
  const copy = (v: unknown, depth: number): Json => {
    nodes += 1;
    if (nodes > MAX_NODES) return null;
    if (v === null || v === undefined) return null;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'bigint') return v.toString();
    if (typeof v === 'string') return cleanText(v, MAX_STRING);
    if (depth >= DETAIL_DEPTH || typeof v !== 'object') return null;
    if (Array.isArray(v)) return (v as unknown[]).slice(0, MAX_ITEMS).map((item) => copy(item, depth + 1));
    const out: { [key: string]: Json } = {};
    let keys = 0;
    for (const key of Object.keys(v)) {
      if (keys >= MAX_KEYS) break;
      const clean = cleanText(key, 100);
      if (clean === '__proto__' || clean.length === 0 || key.length > 100) continue;
      const item = (v as Record<string, unknown>)[key];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
      out[clean] = copy(item, depth + 1);
      keys += 1;
    }
    return out;
  };
  return copy(value, 0);
}

function paramsOf(params: Params | undefined): Params {
  const out: Record<string, string | number | boolean | null> = {};
  let keys = 0;
  for (const [key, value] of Object.entries(params ?? {})) {
    if (keys >= 20 || key.length > 64 || key === '__proto__') continue;
    out[cleanText(key, 64)] = typeof value === 'string' ? cleanText(value, 200) : typeof value === 'number' && !Number.isFinite(value) ? null : value;
    keys += 1;
  }
  return out;
}

const latencyOf = (ms: number | null | undefined): number | null =>
  typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, Math.min(600_000, Math.round(ms))) : null;

/** `code (key=value, ...)`: what a person reads; the code and params are in the payload for machines. */
function renderError(code: string, params: Params): string {
  const parts = Object.entries(params)
    .filter(([, value]) => value !== null)
    .map(([key, value]) => `${key}=${String(value)}`);
  return cleanText(parts.length === 0 ? code : `${code} (${parts.join(', ')})`, MAX_ERROR);
}

const outcomeOfSubject = (subject: CodeSubject): Outcome => (subject === 'target' ? 'fail' : 'no_data');

// ---- cloud: http, ssl, dns, tcp ----

const REFUSAL_SUBJECT: Readonly<Record<string, CodeSubject>> = {
  config_invalid: 'configuration',
  url_invalid: 'configuration',
  scheme_forbidden: 'configuration',
  credentials_in_url: 'configuration',
  host_invalid: 'configuration',
  // the networks of the customer (DOZOR_ALLOW_CIDRS) do not include the address: a setting of the agent
  port_forbidden: 'agent',
  address_forbidden: 'agent',
  redirect_downgrade: 'policy',
};

function cloudReading(raw: Extract<RawRun, { family: 'cloud' }>): Reading | null {
  const { result } = raw;
  if (result.kind === 'cancelled') return null;
  if (result.kind === 'refused') {
    const subject = REFUSAL_SUBJECT[result.reason] ?? 'configuration';
    const conditions = raw.kind === 'http' && 'conditions' in result ? result.conditions : [];
    return {
      outcome: 'no_data',
      subject,
      code: result.reason,
      errorText: cleanText(result.error.text ?? result.error.key, MAX_ERROR),
      params: paramsOf(result.error.params),
      latencyMs: null,
      assertions: conditions.map((c) => ({ name: c.kind, ok: c.ok, expected: c.expected, actual: c.actual })),
    };
  }
  if (result.kind === 'failed') {
    const subject: CodeSubject = result.judgesTarget ? 'target' : 'agent';
    const conditions = raw.kind === 'http' && 'conditions' in result ? result.conditions : [];
    const hops = raw.kind === 'http' && 'hops' in result ? result.hops : [];
    return {
      outcome: outcomeOfSubject(subject),
      subject,
      code: result.code ?? result.cause,
      errorText: cleanText(result.error.text ?? result.error.key, MAX_ERROR),
      params: paramsOf(result.error.params),
      latencyMs: result.latencyMs,
      phases: result.phases,
      assertions: conditions.map((c) => ({ name: c.kind, ok: c.ok, expected: c.expected, actual: c.actual })),
      details: hops.length > 0 ? { hops: hops.map((h) => ({ status: h.status, phases: h.phases })) } : undefined,
    };
  }
  const base = {
    outcome: (result.ok ? 'ok' : 'fail') as Outcome,
    subject: result.ok ? null : ('target' as const),
    code: result.error === null ? null : result.error.key,
    errorText: result.error === null ? null : cleanText(result.error.text ?? result.error.key, MAX_ERROR),
    params: paramsOf(result.error?.params),
    latencyMs: result.latencyMs,
    phases: result.phases,
  };
  switch (result.kind) {
    case 'response':
      return {
        ...base,
        assertions: result.conditions.map((c) => ({ name: c.kind, ok: c.ok, expected: c.expected, actual: c.actual })),
        details: {
          status: result.status,
          tls_version: result.tlsVersion,
          body: { state: result.body.state, wire_bytes: result.body.wireBytes },
          hops: result.hops.map((h) => ({ status: h.status, phases: h.phases })),
        },
      };
    case 'certificate':
      return {
        ...base,
        level: result.level,
        assertions: [
          { name: 'days_left', ok: result.level === 'ok', level: result.level, actual: result.daysLeft },
          ...result.issues.map((issue) => ({ name: issue.kind, ok: false, reason: issue.code, params: { certificate: issue.certificate } })),
        ],
        details: {
          days_left: result.daysLeft,
          host_matches: result.hostMatches,
          trusted: result.trusted,
          tls_version: result.tlsVersion,
          chain: result.chain.map((c, i) => {
            const san = i === 0 ? sanList(c.altNames) : null;
            return {
              subject: c.subject,
              issuer: c.issuer,
              valid_to: c.validToMs === null ? null : new Date(c.validToMs).toISOString(),
              days_left: c.daysLeft,
              self_signed: c.selfSigned,
              // the server's own certificate only: the names of the issuers say nothing about the host
              ...(san === null ? {} : { alt_names: san }),
            };
          }),
        },
      };
    case 'answer':
      return {
        ...base,
        assertions: result.conditions.map((c) => ({ name: c.kind, ok: c.ok })),
        details: { answers: result.answers, answers_total: result.answersTotal },
      };
    case 'connected':
      return {
        ...base,
        assertions: result.banner === null ? [] : [{ name: 'banner', ok: result.banner.ok }],
        details: result.banner === null ? undefined : { banner: cleanText(result.banner.received, 512) },
      };
  }
}

// ---- data: postgres, redis, rabbitmq ----

function dataReading(raw: Extract<RawRun, { family: 'data' }>, dial: DialReason | null): Reading | null {
  const { result, subjects } = raw;
  const payload = result.payload as { violations?: unknown } | null;
  const violations = Array.isArray(payload?.violations) ? (payload.violations as unknown[]).filter((v): v is string => typeof v === 'string') : [];
  const assertions = violations.map((name) => ({ name, ok: false }));
  if (result.error === null) {
    return { outcome: 'ok', subject: null, code: null, errorText: null, params: {}, latencyMs: result.latency_ms, assertions, details: result.payload };
  }
  const { code } = result.error;
  // the agent stopped the run (shutdown, the check was removed): nothing was measured, nothing is sent
  if (code === 'aborted') return null;
  // when in doubt it is the target: an unknown code never hides an outage
  const subject: CodeSubject = subjects[code] ?? 'target';
  const params = paramsOf({ ...result.error.params, ...(dial !== null && code === 'dial_failed' ? { dial_reason: dial } : {}) });
  return {
    outcome: outcomeOfSubject(subject),
    subject,
    code,
    errorText: renderError(code, params),
    params,
    latencyMs: result.latency_ms,
    assertions,
    details: result.payload ?? undefined,
  };
}

// ---- infra: kafka, k8s, node ----

const NOT_TARGET_SUBJECT: Readonly<Partial<Record<FailureCode, CodeSubject>>> = {
  aborted: 'agent',
  address_refused: 'agent',
  options_invalid: 'agent',
  plaintext_refused: 'configuration',
  config_invalid: 'configuration',
  secret_missing: 'configuration',
  too_large: 'own_limit',
  unsupported: 'own_limit',
  internal_error: 'agent',
};

function infraReading(raw: Extract<RawRun, { family: 'infra' }>, dial: DialReason | null): Reading | null {
  const { result } = raw;
  const assertions = result.conditions.map((c) => ({ name: c.name, ok: c.level === 'ok', level: c.level, reason: c.reason, params: paramsOf(c.params) }));
  if (result.error === null) {
    return {
      outcome: result.outcome,
      // conditions that could not be judged are no data, never a failure of the target
      subject: result.outcome === 'ok' ? null : result.outcome === 'fail' ? 'target' : 'policy',
      code: result.outcome === 'ok' ? null : (result.conditions.find((c) => c.level !== 'ok')?.reason ?? result.level),
      errorText:
        result.outcome === 'ok'
          ? null
          : cleanText(
              result.conditions
                .filter((c) => c.level !== 'ok')
                .map((c) => `${c.name}: ${c.level}${c.reason === null ? '' : ` (${c.reason})`}`)
                .join('; '),
              MAX_ERROR,
            ),
      params: {},
      latencyMs: result.latencyMs,
      level: result.level,
      assertions,
      details: result.payload ?? undefined,
    };
  }
  const { code } = result.error;
  if (code === 'aborted') return null;
  const subject: CodeSubject = NOT_ABOUT_TARGET.has(code) || code === 'unsupported' || code === 'internal_error' ? (NOT_TARGET_SUBJECT[code] ?? 'agent') : 'target';
  const params = paramsOf({ ...result.error.params, ...(dial !== null && code === 'address_unavailable' ? { dial_reason: dial } : {}) });
  return {
    // the checker applied the rules of Q-59 already; a code that does not judge the target is never a failure of it
    outcome: subject === 'target' ? result.outcome : 'no_data',
    subject,
    code,
    errorText: renderError(code, params),
    params,
    latencyMs: result.latencyMs,
    level: result.level,
    assertions,
  };
}

function agentReading(raw: Extract<RawRun, { family: 'agent' }>): Reading {
  const subject = AGENT_CODE_SUBJECTS[raw.code];
  const params = paramsOf(raw.params);
  return { outcome: 'no_data', subject, code: raw.code, errorText: renderError(raw.code, params), params, latencyMs: null };
}

function readingOf(raw: RawRun, dial: DialReason | null): Reading | null {
  switch (raw.family) {
    case 'cloud':
      return cloudReading(raw);
    case 'data':
      return dataReading(raw, dial);
    case 'infra':
      return infraReading(raw, dial);
    case 'agent':
      return agentReading(raw);
  }
}

/** The result message of a run, or null when there is nothing to send (the agent itself stopped the run). */
export function toResultMessage(input: MapInput): Mapped | null {
  const reading = readingOf(input.raw, input.dial);
  if (reading === null) return null;
  const judgesTarget = reading.outcome !== 'no_data';
  const payload: { [key: string]: Json } = {
    v: 1,
    at: new Date(input.startedAtMs).toISOString(),
    kind: input.raw.kind,
    outcome: reading.outcome,
    judges_target: judgesTarget,
    subject: reading.subject,
    code: reading.code === null ? null : cleanText(reading.code, 100),
    params: boundedJson(reading.params),
  };
  if (reading.level !== undefined) payload.level = reading.level;
  if (reading.phases !== undefined) payload.phases = boundedJson(reading.phases);
  if (reading.assertions !== undefined && reading.assertions.length > 0) payload.assertions = boundedJson(reading.assertions.slice(0, MAX_ITEMS));
  if (reading.details !== undefined && reading.details !== null) payload.details = boundedJson(reading.details);
  if (input.dial !== null) payload.dial_reason = input.dial;
  if (input.droppedTotal > 0) payload.agent = { dropped_results: input.droppedTotal };
  const message: ResultMessage = {
    type: 'result',
    check_id: input.checkId,
    env_id: input.envId,
    ok: reading.outcome === 'ok',
    latency_ms: latencyOf(reading.latencyMs),
    error: reading.outcome === 'ok' ? null : (reading.errorText ?? reading.code ?? 'failed'),
    payload,
  };
  return { message, outcome: reading.outcome, judgesTarget, code: reading.code };
}

/** The same message without the parts that may be large, for a payload the contract refused (details_dropped). */
export function withoutDetails(message: ResultMessage): ResultMessage {
  const payload = { ...(message.payload ?? {}) };
  delete payload.details;
  delete payload.assertions;
  payload.details_dropped = true;
  return { ...message, payload };
}
