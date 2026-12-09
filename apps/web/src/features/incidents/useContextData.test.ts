import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { POLL_MS } from './source';
import { DENIED, orDenied, RESULTS_SPAN_MS, resultsRefresh, resultsWindow } from './useContextData';

const NOW = Date.parse('2026-12-03T03:15:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const DAY = 86_400_000;

describe('resultsWindow', () => {
  it('open: from the start of the incident up to now (no `to`)', () => {
    expect(resultsWindow(iso(NOW - 14 * 60_000), null, NOW)).toEqual({ from: iso(NOW - 14 * 60_000), to: null });
  });
  it('resolved: from the start up to the resolution, whatever now is', () => {
    expect(resultsWindow(iso(NOW - 3 * DAY), iso(NOW - 2 * DAY), NOW)).toEqual({ from: iso(NOW - 3 * DAY), to: iso(NOW - 2 * DAY) });
    expect(resultsWindow(iso(NOW - 3 * DAY), iso(NOW - 2 * DAY), NOW + 90 * DAY)).toEqual({ from: iso(NOW - 3 * DAY), to: iso(NOW - 2 * DAY) });
  });
  it('a long incident: at most 30 days back from the end; exactly 30 days is kept', () => {
    expect(resultsWindow(iso(NOW - 40 * DAY), null, NOW)).toEqual({ from: iso(NOW - RESULTS_SPAN_MS), to: null });
    expect(resultsWindow(iso(NOW - 30 * DAY), null, NOW).from).toBe(iso(NOW - 30 * DAY));
    expect(resultsWindow(iso(NOW - 30 * DAY + 1), null, NOW).from).toBe(iso(NOW - 30 * DAY + 1));
    expect(resultsWindow(iso(NOW - 50 * DAY), iso(NOW - 5 * DAY), NOW)).toEqual({ from: iso(NOW - 35 * DAY), to: iso(NOW - 5 * DAY) });
  });
  it('a start that does not parse: 30 days back from the end', () => {
    expect(resultsWindow('soon', null, NOW)).toEqual({ from: iso(NOW - 30 * DAY), to: null });
  });
  it('a resolution that does not parse is not sent (the end is now)', () => {
    expect(resultsWindow(iso(NOW - DAY), 'yesterday', NOW)).toEqual({ from: iso(NOW - DAY), to: null });
  });
  it('a start at or after the end is not sent (the server refuses from >= to)', () => {
    expect(resultsWindow(iso(NOW), null, NOW)).toEqual({ from: null, to: null });
    expect(resultsWindow(iso(NOW + 5000), null, NOW)).toEqual({ from: null, to: null });
    expect(resultsWindow(iso(NOW - DAY), iso(NOW - DAY), NOW)).toEqual({ from: null, to: iso(NOW - DAY) });
  });
});

describe('resultsRefresh', () => {
  it('open: stale after the fallback period and polled; a 403 (DENIED) is not polled', () => {
    const open = resultsRefresh(true);
    expect(open.staleTime).toBe(POLL_MS);
    expect(open.poll([])).toBe(POLL_MS);
    expect(open.poll(undefined)).toBe(POLL_MS);
    expect(open.poll(DENIED)).toBe(false);
  });
  it('resolved: the window is fixed, never stale, never polled', () => {
    const resolved = resultsRefresh(false);
    expect(resolved.staleTime).toBe(Number.POSITIVE_INFINITY);
    expect(resolved.poll([])).toBe(false);
  });
});

describe('orDenied', () => {
  it('a 403 is DENIED, any other failure is thrown on, a value passes', async () => {
    await expect(orDenied(() => Promise.reject(new ApiError({ code: 'forbidden', status: 403, message: 'no' })))).resolves.toBe(DENIED);
    const other = new ApiError({ code: 'not_found', status: 404, message: 'gone' });
    await expect(orDenied(() => Promise.reject(other))).rejects.toBe(other);
    await expect(orDenied(() => Promise.reject(new Error('network')))).rejects.toThrow('network');
    await expect(orDenied(() => Promise.resolve(7))).resolves.toBe(7);
  });
});
