// The pieces of the sweep's pause (T-353) that are the worker's own: the coverage of a stored host and the decision of the limits.
import { describe, expect, it } from 'vitest';
import { allowedUnconfirmed, coveredBy } from './pause.ts';

describe('coveredBy', () => {
  const confirmed = [
    { domain: 'example.com', method: 'dns' as const },
    { domain: 'files.example.org', method: 'file' as const },
  ];
  it('DNS covers the name and the names below it; a file only its host; as the API reads a host (case, a trailing dot)', () => {
    expect(coveredBy(confirmed, 'example.com')).toBe(true);
    expect(coveredBy(confirmed, 'db.example.com')).toBe(true);
    expect(coveredBy(confirmed, 'DB.Example.com.')).toBe(true);
    expect(coveredBy(confirmed, 'badexample.com')).toBe(false);
    expect(coveredBy(confirmed, 'files.example.org')).toBe(true);
    expect(coveredBy(confirmed, 'a.files.example.org')).toBe(false);
    expect(coveredBy(confirmed, '')).toBe(false);
    expect(coveredBy([], 'example.com')).toBe(false);
  });
});

describe('allowedUnconfirmed (core, 300 s and 20 checks)', () => {
  it('exactly at the minimum interval and one below the most checks is allowed; one below the interval or at the most is not', () => {
    expect(allowedUnconfirmed(300, 19)).toBe(true);
    expect(allowedUnconfirmed(299, 0)).toBe(false);
    expect(allowedUnconfirmed(300, 20)).toBe(false);
  });
  it('malformed numbers are never allowed', () => {
    expect(allowedUnconfirmed(Number.NaN, 0)).toBe(false);
    expect(allowedUnconfirmed(Number.POSITIVE_INFINITY, 0)).toBe(false);
    expect(allowedUnconfirmed(600, -1)).toBe(false);
    expect(allowedUnconfirmed(600, 1.5)).toBe(false);
  });
});
