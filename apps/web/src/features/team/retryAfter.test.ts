import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { retryAfterOf } from './retryAfter';

const limited = (retryAfter?: string, code: 'rate_limited' | 'forbidden' = 'rate_limited'): ApiError =>
  new ApiError({ code, status: 429, message: 'x', headers: new Headers(retryAfter === undefined ? {} : { 'Retry-After': retryAfter }) });

describe('retryAfterOf', () => {
  it.each([
    ['1', { unit: 'seconds', count: 1 }],
    ['59', { unit: 'seconds', count: 59 }],
    ['60', { unit: 'minutes', count: 1 }],
    ['61', { unit: 'minutes', count: 2 }],
    ['3599', { unit: 'minutes', count: 60 }],
    ['3600', { unit: 'hours', count: 1 }],
    ['7200', { unit: 'hours', count: 2 }],
    ['7201', { unit: 'hours', count: 3 }],
    [' 90 ', { unit: 'minutes', count: 2 }],
    [String(48 * 3600), { unit: 'hours', count: 48 }],
  ])('reads %s', (raw, wait) => {
    expect(retryAfterOf(limited(raw))).toEqual(wait);
  });

  it.each(['NaN', '-5', '0', '1.5', '1e3', '', 'abc', 'Wed, 21 Oct 2026 07:28:00 GMT', String(48 * 3600 + 1), '99999999999'])('gives null for %j', (raw) => {
    expect(retryAfterOf(limited(raw))).toBeNull();
  });

  it('gives null without the header, for another code and for a foreign value', () => {
    expect(retryAfterOf(limited())).toBeNull();
    expect(retryAfterOf(limited('60', 'forbidden'))).toBeNull();
    expect(retryAfterOf(new Error('x'))).toBeNull();
    expect(retryAfterOf(null)).toBeNull();
  });
});
