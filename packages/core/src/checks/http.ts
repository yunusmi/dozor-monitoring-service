import type { Params } from './types.ts';
import { evaluateJsonPath } from './json-path.ts';

export type JsonScalar = string | number | boolean | null;

// checks.config for kind=http, field `expect` (DATA_MODEL).
export interface HttpExpect {
  readonly status: number | readonly number[] | string;
  readonly json_path?: string;
  readonly equals?: JsonScalar;
  readonly gte?: number;
  readonly lte?: number;
  readonly max_ms?: number;
}

// Open product question Q-36: none of these has a default, the caller states the rule.
export interface HttpRules {
  // single: `status` is one number; single_list_class: also a list `[200, 204]` and a class `'2xx'`
  readonly statusForms: 'single' | 'single_list_class';
  // true: the text "1" or "true" (as typed in a form) equals the number 1 or the boolean true
  readonly looseTextEquality: boolean;
  // exists: a json_path without `equals` only requires the value to exist; reject: such a config is invalid
  readonly jsonPathWithoutEquals: 'exists' | 'reject';
  // inclusive: elapsed <= max_ms is fine; strict: elapsed < max_ms
  readonly maxMsBound: 'inclusive' | 'strict';
}

export type JsonBody = { readonly valid: true; readonly value: unknown } | { readonly valid: false };

export type HttpOutcome =
  | { readonly kind: 'response'; readonly status: number; readonly elapsedMs: number; readonly body: JsonBody }
  | { readonly kind: 'timeout'; readonly timeoutMs: number }
  | { readonly kind: 'network_error'; readonly code: string | null };

// `text` is the literal error text of BUSINESS_LOGIC 3 when there is one; `key` + `params` are for i18n.
// `params.actual` and `params.path` come from the monitored service's response: customer data, not trusted text.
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
  // For json_path this is a short description of a value from the response (customer data, at most ~200 characters).
  readonly actual: string | number | null;
}

export interface HttpEvaluation {
  readonly ok: boolean;
  readonly error: CheckError | null;
  readonly conditions: readonly HttpCondition[];
}

export function statusMatches(expected: HttpExpect['status'], actual: number, forms: HttpRules['statusForms']): boolean {
  if (typeof expected === 'number') return expected === actual;
  if (forms === 'single') return false;
  if (typeof expected === 'string') {
    const m = /^([1-5])xx$/.exec(expected);
    return m !== null && Math.floor(actual / 100) === Number(m[1]);
  }
  return Array.isArray(expected) && expected.includes(actual);
}

export function describeStatus(expected: HttpExpect['status']): string {
  return Array.isArray(expected) ? expected.join(',') : String(expected);
}

function scalarEquals(expected: JsonScalar, actual: unknown, loose: boolean): boolean {
  if (expected === actual) return true;
  return (
    loose && typeof expected === 'string' && (typeof actual === 'number' || typeof actual === 'boolean') && String(actual) === expected
  );
}

const MAX_SHOWN = 200;

// A bounded description of any JSON value. Never serializes a container (a body nested thousands of levels deep or
// tens of megabytes must neither throw nor be walked), and cuts long strings before they are quoted.
export function describeValue(value: unknown): string {
  if (typeof value === 'string') {
    const cut = value.length > MAX_SHOWN;
    return `${JSON.stringify(cut ? value.slice(0, MAX_SHOWN) : value)}${cut ? '...' : ''}`;
  }
  if (Array.isArray(value)) return `[array of ${value.length}]`;
  if (typeof value === 'object' && value !== null) return '[object]';
  return String(value);
}

function decimal(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function evaluateHttpResult(expect: HttpExpect, outcome: HttpOutcome, rules: HttpRules): HttpEvaluation {
  const { gte, lte } = expect;
  const numeric = gte !== undefined || lte !== undefined;
  const expectedValue = numeric
    ? [gte === undefined ? '' : '>= ' + String(gte), lte === undefined ? '' : '<= ' + String(lte)].filter(Boolean).join(', ')
    : expect.json_path === undefined || expect.equals === undefined ? null : describeValue(expect.equals);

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

  const statusOk = statusMatches(expect.status, outcome.status, rules.statusForms);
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
    if (!numeric && expect.equals === undefined && rules.jsonPathWithoutEquals === 'reject') {
      failure = { key: 'checks.http.equals_missing', text: null, params: { path: expect.json_path } };
    } else if (!outcome.body.valid) {
      failure = { key: 'checks.http.body_not_json', text: null, params: { path: expect.json_path } };
    } else {
      const found = evaluateJsonPath(outcome.body.value, expect.json_path);
      if (found === null) {
        failure = { key: 'checks.http.json_path_invalid', text: null, params: { path: expect.json_path } };
      } else if (!found.found) {
        failure = { key: 'checks.http.json_path_missing', text: null, params: { path: expect.json_path } };
      } else if (numeric) {
        const value = decimal(found.value);
        actual = describeValue(found.value);
        ok = value !== null && (gte === undefined || value >= gte) && (lte === undefined || value <= lte);
        if (!ok) {
          failure = {
            key: value === null ? 'checks.http.json_path_not_number' : 'checks.http.json_path_out_of_range',
            text: null,
            params: { path: expect.json_path, actual, expected: expectedValue },
          };
        }
      } else {
        actual = describeValue(found.value);
        ok = expect.equals === undefined ? true : scalarEquals(expect.equals, found.value, rules.looseTextEquality);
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
    const ok = rules.maxMsBound === 'inclusive' ? outcome.elapsedMs <= expect.max_ms : outcome.elapsedMs < expect.max_ms;
    conditions.push({ kind: 'max_ms', ok, expected: expect.max_ms, actual: outcome.elapsedMs });
    if (!ok) {
      error ??= { key: 'checks.http.too_slow', text: null, params: { elapsedMs: outcome.elapsedMs, maxMs: expect.max_ms } };
    }
  }

  return { ok: conditions.every((c) => c.ok === true), error, conditions };
}
