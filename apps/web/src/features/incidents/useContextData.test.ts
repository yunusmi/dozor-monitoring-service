import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { parseCheckKind, type ResultPoint } from './contract';
import { createHttpIncidentsSource, POLL_MS } from './source';
import { DENIED, lastErrorIsDenial, OPEN_WINDOW_MARGIN_MS, orDenied, RESULTS_SPAN_MS, resultsRefresh, resultsWindow, shownError, staleUnlessDenied } from './useContextData';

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
  it('open and long: 30 days less the margin back from the client now (the server ends the window at its own, later now)', () => {
    const openLimit = NOW - RESULTS_SPAN_MS + OPEN_WINDOW_MARGIN_MS;
    expect(OPEN_WINDOW_MARGIN_MS).toBe(60 * 60_000);
    expect(resultsWindow(iso(NOW - 40 * DAY), null, NOW)).toEqual({ from: iso(openLimit), to: null });
    expect(resultsWindow(iso(NOW - 30 * DAY), null, NOW).from).toBe(iso(openLimit));
    // exactly at the limit, and just inside it: the start is kept
    expect(resultsWindow(iso(openLimit), null, NOW).from).toBe(iso(openLimit));
    expect(resultsWindow(iso(openLimit + 1), null, NOW).from).toBe(iso(openLimit + 1));
    // the server's now up to the margin later still sees at most 30 days
    const from = Date.parse(resultsWindow(iso(NOW - 40 * DAY), null, NOW).from ?? '');
    expect(NOW + OPEN_WINDOW_MARGIN_MS - from).toBeLessThanOrEqual(RESULTS_SPAN_MS);
  });
  it('resolved and long: exactly 30 days back from the resolution (the end is sent, no margin needed)', () => {
    expect(resultsWindow(iso(NOW - 50 * DAY), iso(NOW - 5 * DAY), NOW)).toEqual({ from: iso(NOW - 35 * DAY), to: iso(NOW - 5 * DAY) });
    expect(resultsWindow(iso(NOW - 35 * DAY), iso(NOW - 5 * DAY), NOW).from).toBe(iso(NOW - 35 * DAY));
    expect(resultsWindow(iso(NOW - 35 * DAY + 1), iso(NOW - 5 * DAY), NOW).from).toBe(iso(NOW - 35 * DAY + 1));
  });
  it('a start that does not parse: as far back as allowed', () => {
    expect(resultsWindow('soon', null, NOW)).toEqual({ from: iso(NOW - RESULTS_SPAN_MS + OPEN_WINDOW_MARGIN_MS), to: null });
    expect(resultsWindow('soon', iso(NOW - DAY), NOW)).toEqual({ from: iso(NOW - DAY - RESULTS_SPAN_MS), to: iso(NOW - DAY) });
  });
  it('a resolution that does not parse is not sent (the end is now, the open margin applies)', () => {
    expect(resultsWindow(iso(NOW - DAY), 'yesterday', NOW)).toEqual({ from: iso(NOW - DAY), to: null });
    expect(resultsWindow(iso(NOW - 40 * DAY), 'yesterday', NOW).from).toBe(iso(NOW - RESULTS_SPAN_MS + OPEN_WINDOW_MARGIN_MS));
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

describe('staleUnlessDenied', () => {
  it('DENIED never goes stale (not re-read on the next mount); anything else after `ms`', () => {
    const stale = staleUnlessDenied(5000);
    expect(stale({ state: { data: DENIED } })).toBe(Number.POSITIVE_INFINITY);
    expect(stale({ state: { data: [] } })).toBe(5000);
    expect(stale({ state: { data: undefined } })).toBe(5000);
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

describe('T-432: the last error is a denial (only then the check is read for its kind)', () => {
  const at = (msAgo: number, outcome: ResultPoint['outcome'], error: string | null): ResultPoint =>
    ({ time: iso(NOW - msAgo), env_id: 'e', location: 'fra', ok: outcome === 'ok', outcome, status: null, latency_ms: null, error });

  it('the newest failure decides, with or without params', () => {
    expect(lastErrorIsDenial([at(1000, 'fail', 'auth_failed')])).toBe(true);
    expect(lastErrorIsDenial([at(1000, 'fail', 'forbidden (ns=prod)')])).toBe(true);
    expect(lastErrorIsDenial([at(1000, 'fail', '  forbidden  ')])).toBe(true);
    expect(lastErrorIsDenial([at(5000, 'fail', 'auth_failed'), at(1000, 'fail', 'timeout')])).toBe(false);
    expect(lastErrorIsDenial([at(5000, 'fail', 'timeout'), at(1000, 'fail', 'auth_failed')])).toBe(true);
  });
  it('no failure, another text, nothing loaded or a 403: not a denial', () => {
    expect(lastErrorIsDenial(undefined)).toBe(false);
    expect(lastErrorIsDenial(DENIED)).toBe(false);
    expect(lastErrorIsDenial([])).toBe(false);
    expect(lastErrorIsDenial([at(1000, 'ok', null), at(2000, 'no_data', 'forbidden')])).toBe(false);
    for (const error of [null, '', 'forbidden_by_proxy', 'HTTP 401: auth_failed', `auth_failed (${'x'.repeat(1000)})`]) {
      expect(lastErrorIsDenial([at(1000, 'fail', error)]), String(error)).toBe(false);
    }
  });
  it('shownError: control characters dropped, trimmed, at most 1000 characters', () => {
    expect(shownError({ error: null })).toBe('');
    expect(shownError({ error: '  bad\u202egateway ' })).toBe('badgateway');
    expect(shownError({ error: 'x'.repeat(1200) })).toHaveLength(1000);
  });
});

describe('T-432: the kind of the check', () => {
  it('parseCheckKind reads the kind only; an unknown kind is null, an answer that is not an object throws', () => {
    expect(parseCheckKind({ id: 'c', kind: 'postgres', config: {} })).toBe('postgres');
    expect(parseCheckKind({ kind: 'k8s' })).toBe('k8s');
    expect(parseCheckKind({ kind: 'quantum' })).toBeNull();
    expect(parseCheckKind({ kind: 7 })).toBeNull();
    expect(parseCheckKind({})).toBeNull();
    expect(() => parseCheckKind(null)).toThrow(TypeError);
    expect(() => parseCheckKind([{ kind: 'http' }])).toThrow(TypeError);
  });
  it('the HTTP source asks GET /checks/{id} (the id encoded) and reads it with parseCheckKind', async () => {
    const request = vi.fn((o: { path: string; parse: (raw: unknown) => unknown }) => Promise.resolve(o.parse({ kind: 'redis' })));
    const source = createHttpIncidentsSource({ request } as unknown as Parameters<typeof createHttpIncidentsSource>[0]);
    await expect(source.checkKind?.('a/b', new AbortController().signal)).resolves.toBe('redis');
    expect(request.mock.calls[0]?.[0].path).toBe('/checks/a%2Fb');
  });
});
