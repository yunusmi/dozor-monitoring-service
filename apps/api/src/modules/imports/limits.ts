// Bounds of an import (T-084). Every number here is a parameter of this module, listed in README.md; none is a product rule of the
// spec. The request body itself is already bounded by the foundation (1 MiB of JSON, app/json-body.ts), so a `file` is at most that.
import type { ProbeCaps } from '../../app/index.ts';

/** What the bounded JSON reader of an export (an uploaded file or a fetched answer) accepts. */
export interface ParseLimits {
  /** Characters of the text. */
  readonly maxChars: number;
  /** Nesting of objects and arrays. */
  readonly maxDepth: number;
  /** Values of all kinds together (objects, arrays, strings, numbers, literals, keys). */
  readonly maxValues: number;
  /** Characters of one string (key or value), as written (escapes count as written). */
  readonly maxStringChars: number;
  /** Strings that read as an integer, `"123"`: the input that makes JSON.parse quadratic (Q-38). */
  readonly maxNumericStrings: number;
}

/** An uploaded export: the body limit of the foundation already holds it below 1 MiB. */
export const FILE_LIMITS: ParseLimits = Object.freeze({
  maxChars: 1024 * 1024,
  maxDepth: 64,
  maxValues: 200_000,
  maxStringChars: 100_000,
  maxNumericStrings: 2_000,
});

/** An answer fetched from a running system (one page of it). */
export const FETCH_LIMITS: ParseLimits = Object.freeze({ ...FILE_LIMITS, maxChars: 4 * 1024 * 1024, maxValues: 400_000 });

/**
 * Objects of an export that are looked at (monitors, rules, panels, targets, services, schedules, policies together). More and the
 * import is refused as a whole: a partial preview would hide what was left out. Each one may create a service and a few checks in the
 * transaction of the request, so this bounds its length too.
 */
export const MAX_OBJECTS = 500;

/**
 * Objects one import may create at most (services, schedules, policies; a service brings its checks). Every one goes through the
 * create handlers in the ONE transaction of the request, which the database ends after 30 s (scopeTimeoutMs of app/config.ts), so
 * an export that would create more is refused as a whole and imported in parts. INTERIM value; a background job would lift it.
 */
export const MAX_PLANNED = 100;

/** A PromQL expression longer than this is not read (skipped with a reason): the patterns run on bounded text only. */
export const MAX_EXPRESSION_CHARS = 10_000;

/**
 * PromQL of one import together (the expressions that are read). The patterns are linear, so this only bounds the work of one request:
 * a fetched Prometheus answer may be 4 MiB per page. More and the import is refused as a whole (payload_too_large).
 */
export const MAX_PROMQL_CHARS = 1_000_000;

/**
 * Checks one import may create at most, counting the SSL check the checks module adds to an HTTP check of an https host. Every check
 * is created in the same transaction (see MAX_PLANNED). More and the import is refused as a whole. INTERIM value.
 */
export const MAX_PLANNED_CHECKS = 300;

/** Distinct e-mails of the people of a PagerDuty export that are looked up among the members of the company. More are refused. */
export const MAX_PEOPLE = 500;

/** Characters of a name shown in the preview (the contract allows 300; a service name allows 120). */
export const MAX_NAME_CHARS = 120;

/** A fetch: bytes of one answer, the time of one request, and of the whole probe (several requests for PagerDuty). */
export const FETCH_MAX_BYTES = FETCH_LIMITS.maxChars;
export const FETCH_REQUEST_TIMEOUT_MS = 10_000;
export const FETCH_TOTAL_TIMEOUT_MS = 25_000;
/** PagerDuty pages of one list (100 objects a page), so at most this many requests per list. */
export const PAGERDUTY_MAX_PAGES = 5;

/**
 * Slots of fetches outside the transaction of the request (app/probe-steps.ts). INTERIM values like those of checks.test (Q-87): one
 * fetch per caller and per company at once, four per process.
 */
export const FETCH_CAPS: ProbeCaps = Object.freeze({
  name: 'imports.fetch',
  perProcess: 4,
  perCompany: 1,
  perCaller: 1,
  timeoutMs: FETCH_TOTAL_TIMEOUT_MS + 2_000,
});

/**
 * Slots of the judging and creating part of an import (a dry run or an apply, from a file or in step 3 of a fetch): it holds a
 * transaction with many statements for up to 30 s, so one runs per company and per caller at once, four per process. Another one is
 * refused with 429 (no queue). INTERIM values. `timeoutMs` is only the Retry-After hint: the slot is held until the import ends.
 */
export const IMPORT_CAPS: ProbeCaps = Object.freeze({
  name: 'imports.run',
  perProcess: 4,
  perCompany: 1,
  perCaller: 1,
  timeoutMs: 30_000,
});
