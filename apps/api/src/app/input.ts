// Input of a request against its descriptor: path parameters, query and body, each by its zod schema of @dozor/contracts (the single
// source of request validation). The pipe is a Nest PipeTransform; the pipeline runs it once, before the scope is opened.
import type { PipeTransform } from '@nestjs/common';
import type { Endpoint } from '@dozor/contracts/common';
import type { z } from 'zod';
import { ApiError } from './errors.ts';

export interface RawInput {
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string | string[]>>;
  readonly body: unknown;
}

export interface ValidInput {
  readonly params: unknown;
  readonly query: unknown;
  readonly body: unknown;
}

/** Query parameters a request may carry at most; every contract has fewer. */
export const MAX_QUERY_PARAMS = 64;

/** The query of a URL. A repeated name becomes a list, which no contract accepts (validation_failed on that field). */
export function parseQuery(url: string | undefined): Record<string, string | string[]> {
  const at = (url ?? '').indexOf('?');
  const out: Record<string, string | string[]> = {};
  if (at < 0) return out;
  const search = new URLSearchParams((url ?? '').slice(at + 1));
  let count = 0;
  for (const [name, value] of search) {
    count += 1;
    if (count > MAX_QUERY_PARAMS) throw new ApiError('validation_failed', 'too many query parameters', { field: 'query' });
    const previous = Object.hasOwn(out, name) ? out[name] : undefined;
    const next = previous === undefined ? value : [...(Array.isArray(previous) ? previous : [previous]), value];
    Object.defineProperty(out, name, { value: next, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

const ISSUE_MESSAGES: Readonly<Record<string, string>> = {
  invalid_type: 'wrong type or missing',
  too_big: 'too long or too large',
  too_small: 'too short or too small',
  invalid_format: 'wrong format',
  not_multiple_of: 'not an allowed step',
  unrecognized_keys: 'unknown field',
  invalid_union: 'does not match any allowed form',
  invalid_key: 'invalid key',
  invalid_element: 'invalid element',
  invalid_value: 'not an allowed value',
  custom: 'not accepted',
};

/** A field path for the client: printable ASCII only, bounded. */
function fieldOf(part: string, path: readonly PropertyKey[]): string {
  const text = [part, ...path.map((segment) => (typeof segment === 'symbol' ? '?' : String(segment)))].join('.');
  return text.replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
}

function firstIssue(part: string, error: z.ZodError): ApiError {
  const issue = error.issues[0];
  if (issue === undefined) return new ApiError('validation_failed', 'the request is not valid', { field: part });
  const path = issue.code === 'unrecognized_keys' && issue.keys[0] !== undefined ? [...issue.path, issue.keys[0]] : issue.path;
  return new ApiError('validation_failed', ISSUE_MESSAGES[issue.code] ?? 'not valid', { field: fieldOf(part, path) });
}

export class ContractPipe implements PipeTransform<RawInput, ValidInput> {
  constructor(private readonly endpoint: Endpoint) {}

  transform(raw: RawInput): ValidInput {
    const parse = (part: string, schema: z.ZodType, value: unknown): unknown => {
      const result = schema.safeParse(value);
      if (!result.success) throw firstIssue(part, result.error);
      return result.data;
    };
    return {
      params: parse('params', this.endpoint.params, raw.params),
      query: parse('query', this.endpoint.query, raw.query),
      body: parse('body', this.endpoint.body, raw.body),
    };
  }
}
