import type { Params } from './types.ts';
import { evaluateJsonPath } from './json-path.ts';

export type JsonScalar = string | number | boolean | null;

// checks.config for kind=http, field `expect` (DATA_MODEL). status: 200, [200, 204] or '2xx'.
export interface HttpExpect {
  readonly status: number | readonly number[] | string;
  readonly json_path?: string;
  readonly equals?: JsonScalar;
  readonly max_ms?: number;
}

export type JsonBody = { readonly valid: true; readonly value: unknown } | { readonly valid: false };

export type HttpOutcome =
  | { readonly kind: 'response'; readonly status: number; readonly elapsedMs: number; readonly body: JsonBody }
  | { readonly kind: 'timeout'; readonly timeoutMs: number }
  | { readonly kind: 'network_error'; readonly code: string | null };

// `text` is the literal error text of BUSINESS_LOGIC 3 when there is one; `key` + `params` are for i18n.
export interface CheckError {
  readonly key: string;
  readonly text: string | null;
  readonly params: Params;
}

export type HttpConditionKind = 'status' | 'json_path' | 'max_ms';

export interface HttpCondition {
  readonly kind: HttpConditionKind;
  // null: not evaluated (no response was received)
  readonly ok: boolean | null;
  // null for json_path: the value only has to exist
  readonly expected: string | number | null;
  readonly actual: string | number | null;
}

export interface HttpEvaluation {
  readonly ok: boolean;
  readonly error: CheckError | null;
  readonly conditions: readonly HttpCondition[];
}

export function statusMatches(expected: HttpExpect['status'], actual: number): boolean {
  if (typeof expected === 'number') return expected === actual;
  if (typeof expected === 'string') {
    const m = /^([1-5])xx$/.exec(expected);
    return m !== null && Math.floor(actual / 100) === Number(m[1]);
  }
  return expected.includes(actual);
}

export function describeStatus(expected: HttpExpect['status']): string {
  return typeof expected === 'object' ? expected.join(',') : String(expected);
}

function scalarEquals(expected: JsonScalar, actual: unknown): boolean {
  if (expected === actual) return true;
  // forms send text: "200" equals 200, "true" equals true
  return (
    typeof expected === 'string' && (typeof actual === 'number' || typeof actual === 'boolean') && String(actual) === expected
  );
}

function show(value: unknown): string {
  const s = JSON.stringify(value);
  if (s === undefined) return String(value);
  return s.length > 200 ? `${s.slice(0, 200)}...` : s;
}

export function evaluateHttpResult(expect: HttpExpect, outcome: HttpOutcome): HttpEvaluation {
  const expectedValue = expect.json_path === undefined || expect.equals === undefined ? null : show(expect.equals);

  if (outcome.kind !== 'response') {
    const conditions: HttpCondition[] = [
      { kind: 'status', ok: null, expected: describeStatus(expect.status), actual: null },
    ];
    if (expect.json_path !== undefined) conditions.push({ kind: 'json_path', ok: null, expected: expectedValue, actual: null });
    if (expect.max_ms !== undefined) conditions.push({ kind: 'max_ms', ok: null, expected: expect.max_ms, actual: null });
    const error: CheckError =
      outcome.kind === 'timeout'
        ? { key: 'checks.http.timeout', text: `timeout ${outcome.timeoutMs} ms`, params: { timeoutMs: outcome.timeoutMs } }
        : { key: 'checks.http.network_error', text: outcome.code, params: { code: outcome.code } };
    return { ok: false, error, conditions };
  }

  const conditions: HttpCondition[] = [];
  let error: CheckError | null = null;

  const statusOk = statusMatches(expect.status, outcome.status);
  conditions.push({ kind: 'status', ok: statusOk, expected: describeStatus(expect.status), actual: outcome.status });
  if (!statusOk) {
    error = {
      key: 'checks.http.status',
      text: `HTTP ${outcome.status}`,
      params: { status: outcome.status, expected: describeStatus(expect.status) },
    };
  }

  if (expect.json_path !== undefined) {
    let ok = false;
    let actual: string | null = null;
    let failure: CheckError | null = null;
    if (!outcome.body.valid) {
      failure = { key: 'checks.http.body_not_json', text: null, params: { path: expect.json_path } };
    } else {
      const found = evaluateJsonPath(outcome.body.value, expect.json_path);
      if (found === null) {
        failure = { key: 'checks.http.json_path_invalid', text: null, params: { path: expect.json_path } };
      } else if (!found.found) {
        failure = { key: 'checks.http.json_path_missing', text: null, params: { path: expect.json_path } };
      } else {
        actual = show(found.value);
        ok = expect.equals === undefined ? true : scalarEquals(expect.equals, found.value);
        if (!ok) {
          failure = {
            key: 'checks.http.json_path_mismatch',
            text: null,
            params: { path: expect.json_path, expected: expectedValue, actual },
          };
        }
      }
    }
    conditions.push({ kind: 'json_path', ok, expected: expectedValue, actual });
    error ??= failure;
  }

  if (expect.max_ms !== undefined) {
    const ok = outcome.elapsedMs <= expect.max_ms;
    conditions.push({ kind: 'max_ms', ok, expected: expect.max_ms, actual: outcome.elapsedMs });
    if (!ok) {
      error ??= { key: 'checks.http.too_slow', text: null, params: { elapsedMs: outcome.elapsedMs, maxMs: expect.max_ms } };
    }
  }

  return { ok: conditions.every((c) => c.ok === true), error, conditions };
}
