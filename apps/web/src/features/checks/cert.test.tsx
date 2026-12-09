// T-348: K4 certificate fields on SSL check rows (G1), on the page of a saved SSL check (K1) and in its test run.
// T-350: the certificate (issuer, expiry, days left, SAN, TLS) is served on the raw result points of an SSL check.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { CONCURRENCY, createHttpLatestResultSource, LATEST_WINDOW_MS, RECENT_POINTS, loadSslReadings, type LatestResultSource, type ListedCheck } from './allSource';
import { barPercent, CERT_PROBLEMS, certView, daysFromTest, decisiveResult, isProblem, latestOf, levelOfDays, newestCert, readResult, thresholdsOf, type LatestResult, type SeenCert } from './cert';
import { CertPanel, resultText, sanText, tlsText } from './CertInfo';
import { CheckFormView, sslTarget } from './CheckFormPage';
import { AllChecksView, SSL_READINGS_STALE_MS } from './ChecksPage';
import { parseRawResults, readServedCert, type ServedCert, type StoredCheck } from './contract';
import { createFakeCheckFormSource, FAKE_SERVICE, type FakeOptions } from './fake';
import { createFakeAllChecksSource, sampleListedChecks, sampleSsl, SAMPLE_SERVICES, type FakeListOptions } from './fakeList';

const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };
const NOW = new Date(Date.UTC(2026, 11, 4, 12));
const DAY = 86_400_000;
const T14_3 = { warnDays: 14, critDays: 3 } as const;
const at = (days: number): string => new Date(NOW.getTime() + days * DAY + 3_600_000).toISOString();
const result = (outcome: LatestResult['outcome'], error: string | null = null, location = 'fra', time = '2026-12-04T11:00:00.000Z', cert: ServedCert | null = null): LatestResult => ({ time, location, outcome, error, cert });
/** A certificate as the API serves it on a point (T-350): the days are the server's, never counted here. */
const served = (daysLeft: number, extra: Partial<ServedCert> = {}): ServedCert => ({ issuer: "Let's Encrypt R11", validTo: at(daysLeft), daysLeft, san: null, tls: 'TLSv1.3', ...extra });
const seen = (daysLeft: number, extra: Partial<SeenCert> = {}): SeenCert => ({ ...served(daysLeft), at: '2026-12-04T11:00:00.000Z', ...extra });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

describe('K4 as data', () => {
  it('a result: ok, the worker\'s warning and critical keys, and no_data that says nothing', () => {
    expect(readResult(result('ok'))).toEqual({ level: 'ok', problem: null, detail: null });
    expect(readResult(result('fail', 'checks.ssl.warning'))).toEqual({ level: 'warning', problem: null, detail: null });
    expect(readResult(result('fail', ' checks.ssl.critical '))).toEqual({ level: 'critical', problem: null, detail: null });
    expect(readResult(result('no_data', 'agent offline'))).toBeNull();
  });

  it('every bare key the SSL checker writes is a certificate problem; out of its dates is critical', () => {
    // packages/checkers/src/cloud/ssl.ts: `checks.ssl.${kind}` with text null is stored as the bare key (worker: text ?? key)
    expect(readResult(result('fail', 'checks.ssl.expired'))).toEqual({ level: 'critical', problem: 'expired', detail: null });
    expect(readResult(result('fail', 'checks.ssl.not_yet_valid'))).toEqual({ level: 'critical', problem: 'not_yet_valid', detail: null });
    expect(readResult(result('fail', 'checks.ssl.dates_unreadable'))).toEqual({ level: 'failed', problem: 'dates_unreadable', detail: null });
    expect(readResult(result('fail', 'checks.ssl.chain_too_long'))).toEqual({ level: 'failed', problem: 'chain_too_long', detail: null });
    expect(readResult(result('fail', 'checks.ssl.host_mismatch'))).toEqual({ level: 'failed', problem: 'host_mismatch', detail: null });
    expect(readResult(result('fail', 'checks.ssl.tls_version_old'))).toEqual({ level: 'failed', problem: 'tls_version_old', detail: null });
    expect(readResult(result('fail', 'checks.ssl.self_signed'))).toEqual({ level: 'failed', problem: 'self_signed', detail: null });
    expect(readResult(result('fail', 'checks.ssl.untrusted'))).toEqual({ level: 'failed', problem: 'untrusted', detail: null });
    expect(readResult(result('fail', 'checks.ssl.no_data'))).toEqual({ level: 'failed', problem: 'dates_unreadable', detail: null });
    // self_signed and untrusted carry the OpenSSL code as their text
    expect(readResult(result('fail', 'DEPTH_ZERO_SELF_SIGNED_CERT'))).toEqual({ level: 'failed', problem: 'self_signed', detail: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    expect(readResult(result('fail', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'))).toEqual({ level: 'failed', problem: 'untrusted', detail: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
    expect(readResult(result('fail', 'UNKNOWN'))).toEqual({ level: 'failed', problem: 'untrusted', detail: 'UNKNOWN' });
    // the rest of Node's X509 table: its catch-all and the memory code
    expect(readResult(result('fail', 'UNSPECIFIED'))).toEqual({ level: 'failed', problem: 'untrusted', detail: 'UNSPECIFIED' });
    expect(readResult(result('fail', 'OUT_OF_MEM'))).toEqual({ level: 'failed', problem: 'untrusted', detail: 'OUT_OF_MEM' });
  });

  it('a failure that is not about the certificate keeps its text as data and names no certificate problem', () => {
    expect(readResult(result('fail', 'ECONNREFUSED'))).toEqual({ level: 'failed', problem: null, detail: 'ECONNREFUSED' });
    expect(readResult(result('fail', 'timeout 5000 ms'))).toEqual({ level: 'failed', problem: null, detail: 'timeout 5000 ms' });
    expect(readResult(result('fail', 'ERR_NO_CERTIFICATE'))).toEqual({ level: 'failed', problem: null, detail: 'ERR_NO_CERTIFICATE' });
    expect(readResult(result('fail', null))).toEqual({ level: 'failed', problem: null, detail: null });
    // an unknown key of a newer checker and a key inside a longer text are texts, not verdicts
    expect(readResult(result('fail', 'checks.ssl.ocsp_revoked'))).toEqual({ level: 'failed', problem: null, detail: null });
    expect(readResult(result('fail', 'checks.net.config_invalid'))).toEqual({ level: 'failed', problem: null, detail: null });
    expect(readResult(result('fail', 'checks.ssl.warning (daysLeft=9)'))).toMatchObject({ level: 'failed', problem: null });
  });

  it('each certificate problem has its own words in ru and en; a failure beside the certificate never says "certificate"', () => {
    const ru = (key: string, params?: Record<string, unknown>): string => `${key}${params === undefined ? '' : JSON.stringify(params)}`;
    for (const problem of CERT_PROBLEMS) expect(resultText(ru as never, { level: 'failed', problem, detail: null })).toMatch(/^certProblem/);
    expect(resultText(ru as never, { level: 'failed', problem: 'untrusted', detail: 'CERT_REVOKED' })).toBe('certProblemWithCode{"problem":"certProblemUntrusted","code":"CERT_REVOKED"}');
    expect(resultText(ru as never, { level: 'failed', problem: null, detail: 'ECONNREFUSED' })).toBe('certFailed{"error":"ECONNREFUSED"}');
  });

  it('the decisive result: per location the newest that says something, then the worst; no_data never hides an older verdict', () => {
    const warnOld = result('fail', 'checks.ssl.warning', 'fra', '2026-12-04T05:00:00.000Z');
    const silent = result('no_data', 'agent offline', 'fra', '2026-12-04T11:00:00.000Z');
    const BOTH = ['fra', 'hel'];
    expect(decisiveResult([silent, warnOld], BOTH)).toBe(warnOld);
    // a newer ok of the same location replaces its older warning
    const okNew = result('ok', null, 'fra', '2026-12-04T11:00:00.000Z');
    expect(decisiveResult([okNew, warnOld], BOTH)).toBe(okNew);
    // another location still warns: the worst of the locations is shown
    const helWarn = result('fail', 'checks.ssl.warning', 'hel', '2026-12-04T10:00:00.000Z');
    expect(decisiveResult([okNew, helWarn, warnOld], BOTH)).toBe(helWarn);
    const helExpired = result('fail', 'checks.ssl.expired', 'hel', '2026-12-04T10:00:00.000Z');
    const fraRefused = result('fail', 'ECONNREFUSED', 'fra', '2026-12-04T11:00:00.000Z');
    expect(decisiveResult([fraRefused, helExpired], BOTH)).toBe(helExpired);
    // equals: the newer one
    const helOk = result('ok', null, 'hel', '2026-12-04T10:00:00.000Z');
    expect(decisiveResult([okNew, helOk], BOTH)).toBe(okNew);
    expect(decisiveResult([silent], BOTH)).toBeNull();
    expect(decisiveResult([], BOTH)).toBeNull();
    // a location the check no longer runs from (hel removed) cannot paint it: only fra counts
    expect(decisiveResult([okNew, helExpired], ['fra'])).toBe(okNew);
    expect(decisiveResult([helExpired], ['fra'])).toBeNull();
    expect(decisiveResult([okNew], [])).toBeNull();
  });

  it('a served certificate decides by core with strict "less than" on the days the API counted', () => {
    const ok = result('ok');
    expect(certView(seen(14, { issuer: 'R11' }), T14_3, ok)).toMatchObject({ source: 'cert', daysLeft: 14, level: 'ok', issuer: 'R11', problem: null });
    expect(certView(seen(13), T14_3, ok)).toMatchObject({ daysLeft: 13, level: 'warning' });
    expect(certView(seen(3), T14_3, ok)).toMatchObject({ daysLeft: 3, level: 'warning' });
    expect(certView(seen(2), T14_3, ok)).toMatchObject({ daysLeft: 2, level: 'critical' });
    expect(certView(seen(-2), T14_3, ok)).toMatchObject({ daysLeft: -2, level: 'critical' });
    // the days are the server's: the expiry date is shown, never used to count again
    expect(certView(seen(40, { validTo: at(2) }), T14_3, ok)).toMatchObject({ daysLeft: 40, level: 'ok', expiresAt: at(2) });
    expect(certView(seen(9, { san: ['a.example'], tls: 'TLSv1.2', at: '2026-12-04T10:00:00.000Z' }), T14_3, ok)).toMatchObject({ san: ['a.example'], tls: 'TLSv1.2', at: '2026-12-04T10:00:00.000Z' });
  });

  it('the worse of the days and the decisive result is shown, with the words of the result when it is the worse', () => {
    // a host mismatch beside 75 good days: a failure, and it says why
    expect(certView(seen(75), T14_3, result('fail', 'checks.ssl.host_mismatch'))).toMatchObject({ source: 'cert', level: 'failed', daysLeft: 75, problem: { problem: 'host_mismatch' } });
    // a refused connection after the last certificate: the certificate stays known, the failure is said
    expect(certView(seen(75), T14_3, result('fail', 'ECONNREFUSED'))).toMatchObject({ source: 'cert', level: 'failed', problem: { detail: 'ECONNREFUSED' } });
    // the worker warned (another certificate of the chain): the warning stands and is explained
    expect(certView(seen(75), T14_3, result('fail', 'checks.ssl.warning'))).toMatchObject({ level: 'warning', problem: { level: 'warning' } });
    // the days are worse than the result: no words of the result
    expect(certView(seen(2), T14_3, result('fail', 'checks.ssl.warning'))).toMatchObject({ level: 'critical', problem: null });
    expect(certView(seen(2), T14_3, result('fail', 'checks.ssl.critical'))).toMatchObject({ level: 'critical', problem: null });
    // no thresholds to read: the result decides, the certificate is still shown
    expect(certView(seen(2), null, result('ok'))).toMatchObject({ source: 'cert', level: 'ok', daysLeft: 2, problem: null });
  });

  it('without a served certificate the decisive result speaks; nothing known is "none", never valid', () => {
    expect(certView(null, T14_3, result('fail', 'self signed'))).toMatchObject({ source: 'result', level: 'failed', problem: null, detail: 'self signed' });
    expect(certView(null, T14_3, result('fail', 'checks.ssl.expired'))).toMatchObject({ source: 'result', level: 'critical', problem: 'expired' });
    expect(certView(null, T14_3, result('no_data'))).toEqual({ source: 'none' });
    expect(certView(null, null, null)).toEqual({ source: 'none' });
    // a certificate with neither thresholds nor a result that says anything: no level can be given, so nothing is claimed
    expect(certView(seen(40), null, null)).toEqual({ source: 'none' });
    expect(certView(seen(40), null, result('no_data'))).toEqual({ source: 'none' });
    expect(isProblem({ source: 'none' })).toBe(false);
    expect(isProblem({ source: 'result', level: 'ok', at: '', problem: null, detail: null })).toBe(false);
    expect(isProblem({ source: 'result', level: 'failed', at: '', problem: null, detail: null })).toBe(true);
  });

  it('the newest certificate: the newest point of a current location that carries one, by its time', () => {
    const BOTH = ['fra', 'hel'];
    const old = result('ok', null, 'fra', '2026-12-04T05:00:00.000Z', served(76));
    const refused = result('fail', 'ECONNREFUSED', 'fra', '2026-12-04T11:00:00.000Z');
    const hel = result('ok', null, 'hel', '2026-12-04T09:00:00.000Z', served(75, { issuer: 'GlobalSign' }));
    expect(newestCert([refused, old], BOTH)).toEqual({ ...served(76), at: '2026-12-04T05:00:00.000Z' });
    // order does not matter, the time does
    expect(newestCert([old, hel, refused], BOTH)?.issuer).toBe('GlobalSign');
    // a location the check no longer runs from never gives the certificate
    expect(newestCert([hel, old], ['fra'])?.issuer).toBe("Let's Encrypt R11");
    expect(newestCert([hel], ['fra'])).toBeNull();
    expect(newestCert([refused], BOTH)).toBeNull();
    expect(newestCert([], BOTH)).toBeNull();
    expect(newestCert([{ ...old, time: 'yesterday' }], BOTH)).toBeNull();
    expect(latestOf([refused, old], BOTH)).toEqual({ result: refused, cert: { ...served(76), at: old.time } });
  });

  it('the names and the protocol as the mockup writes them', () => {
    const t = (key: string, params?: Record<string, unknown>): string => `${key}${params === undefined ? '' : JSON.stringify(params)}`;
    expect(sanText(t as never, null)).toBeNull();
    expect(sanText(t as never, [])).toBeNull();
    expect(sanText(t as never, ['gateway', '*.gateway'])).toBe('certSan{"names":"gateway, *.gateway"}');
    expect(sanText(t as never, ['a', 'b', 'c', 'd', 'e'])).toBe('certSanMore{"names":"a, b, c","count":2}');
    expect(tlsText('TLSv1.3')).toBe('TLS 1.3');
    expect(tlsText('TLSv1')).toBe('TLS 1');
    expect(tlsText('SSLv3')).toBe('SSLv3');
    expect(tlsText(null)).toBeNull();
  });

  it('thresholds are read only when both are whole non-negative numbers', () => {
    expect(thresholdsOf({ warn_days: 14, crit_days: 3 })).toEqual(T14_3);
    expect(thresholdsOf({ warn_days: 0, crit_days: 0 })).toEqual({ warnDays: 0, critDays: 0 });
    expect(thresholdsOf({ warn_days: '14', crit_days: 3 })).toBeNull();
    expect(thresholdsOf({ warn_days: 14 })).toBeNull();
    expect(thresholdsOf({ warn_days: -1, crit_days: 3 })).toBeNull();
    expect(thresholdsOf({ warn_days: 1.5, crit_days: 1 })).toBeNull();
    expect(thresholdsOf({ warn_days: Number.NaN, crit_days: 1 })).toBeNull();
  });

  it('the bar of the mockup: a share of 90 days, full above them, empty when expired or unknown', () => {
    expect(barPercent(75)).toBe(83);
    expect(barPercent(9)).toBe(10);
    expect(barPercent(90)).toBe(100);
    expect(barPercent(210)).toBe(100);
    expect(barPercent(0)).toBe(0);
    expect(barPercent(-5)).toBe(0);
    expect(barPercent(Number.NaN)).toBe(0);
  });

  it('the days of a test run come only from the exact assertion of the API', () => {
    expect(daysFromTest([{ name: 'trusted' }, { name: 'host_matches' }, { name: 'days_left 75' }])).toBe(75);
    expect(daysFromTest([{ name: 'days_left -2' }])).toBe(-2);
    expect(daysFromTest([{ name: 'days_left unknown' }])).toBeNull();
    expect(daysFromTest([{ name: 'xdays_left 5' }, { name: 'days_left 5 ' }, { name: 'days_left 1234567' }])).toBeNull();
    expect(daysFromTest([])).toBeNull();
    expect(levelOfDays(20, T14_3)).toBe('ok');
    expect(levelOfDays(13, T14_3)).toBe('warning');
    expect(levelOfDays(2, T14_3)).toBe('critical');
    expect(levelOfDays(2, null)).toBeNull();
  });

  it('the host of a saved check: bare on 443, with the port otherwise', () => {
    expect(sslTarget({ host: 'a.example', port: 443 })).toBe('a.example');
    expect(sslTarget({ host: 'a.example', port: 8443 })).toBe('a.example:8443');
    expect(sslTarget({ host: 'a.example' })).toBe('a.example');
  });
});

describe('the recent results from the API', () => {
  const raw = { time: '2026-12-04T11:00:00.000Z', env_id: '00000000-0000-4000-8000-0000000000e1', location: 'fra', ok: false, outcome: 'fail', latency_ms: 40, status: null, error: 'checks.ssl.warning' };

  it('reads the raw points with their location; an empty window is none', () => {
    expect(parseRawResults({ step: null, next_cursor: null, points: [raw] })).toEqual([{ time: raw.time, location: 'fra', outcome: 'fail', error: 'checks.ssl.warning', cert: null }]);
    expect(parseRawResults({ step: null, next_cursor: null, points: [] })).toEqual([]);
  });

  const wire = { issuer: "CN=R11, O=Let's Encrypt, C=US", valid_to: '2027-02-14T10:00:00.000Z', days_left: 71, san: ['gateway.padelapp.club', '*.gateway.padelapp.club'], tls: 'TLSv1.3' };

  it('reads the certificate the API serves on a point (T-350): issuer, expiry, the server\'s days, names, protocol', () => {
    expect(parseRawResults({ step: null, next_cursor: null, points: [{ ...raw, cert: wire }] })[0]?.cert).toEqual({
      issuer: "CN=R11, O=Let's Encrypt, C=US", validTo: '2027-02-14T10:00:00.000Z', daysLeft: 71, san: ['gateway.padelapp.club', '*.gateway.padelapp.club'], tls: 'TLSv1.3',
    });
    expect(readServedCert({ ...wire, issuer: null, san: null, tls: null })).toEqual({ issuer: null, validTo: wire.valid_to, daysLeft: 71, san: null, tls: null });
    expect(readServedCert({ ...wire, issuer: '  ' })?.issuer).toBeNull();
    expect(readServedCert({ ...wire, days_left: -3 })?.daysLeft).toBe(-3);
    expect(readServedCert(null)).toBeNull();
    expect(readServedCert(undefined)).toBeNull();
  });

  it('a certificate the client cannot fully read is no certificate (never a partial one); the point still counts', () => {
    const bad: unknown[] = [
      'x', [], { ...wire, valid_to: 'soon' }, { ...wire, valid_to: undefined }, { ...wire, days_left: 1.5 }, { ...wire, days_left: '71' },
      { ...wire, days_left: Number.NaN }, { ...wire, days_left: undefined }, { ...wire, issuer: 7 }, { ...wire, issuer: undefined }, { ...wire, san: 'a' },
      { ...wire, san: ['a', 2] }, { ...wire, san: [''] }, { ...wire, san: Array.from({ length: 51 }, (_, i) => `n${String(i)}`) }, { ...wire, tls: 1.3 },
    ];
    for (const cert of bad) expect(readServedCert(cert), JSON.stringify(cert)).toBeNull();
    const [point] = parseRawResults({ step: null, next_cursor: null, points: [{ ...raw, cert: { ...wire, valid_to: 'soon' } }] });
    expect(point).toEqual({ time: raw.time, location: 'fra', outcome: 'fail', error: 'checks.ssl.warning', cert: null });
    // a certificate of the wrong shape fails only itself, never the page: the verdicts of every point stay
    const points = parseRawResults({ step: null, next_cursor: null, points: [{ ...raw, cert: { ...wire, valid_to: 5, days_left: 'x' } }, { ...raw, cert: 'x' }, { ...raw, cert: [] }, { ...raw, cert: wire }] });
    expect(points.map((p) => [p.outcome, p.error, p.cert?.daysLeft ?? null])).toEqual([['fail', 'checks.ssl.warning', null], ['fail', 'checks.ssl.warning', null], ['fail', 'checks.ssl.warning', null], ['fail', 'checks.ssl.warning', 71]]);
    // a point itself off the contract still fails the page
    expect(() => parseRawResults({ step: null, next_cursor: null, points: [{ ...raw, location: 7, cert: wire }] })).toThrow(TypeError);
  });

  it('an outcome of a newer server is no reading, never ok; aggregates, an unreadable time or a page off the contract are errors', () => {
    expect(parseRawResults({ step: null, next_cursor: null, points: [{ ...raw, outcome: 'paused' }] })[0]?.outcome).toBe('no_data');
    expect(() => parseRawResults({ step: '1h', next_cursor: null, points: [{ time: raw.time, total: 1, failed: 0, avg_latency_ms: null, p95_latency_ms: null }] })).toThrow(TypeError);
    expect(() => parseRawResults({ step: null, next_cursor: null, points: [{ ...raw, time: 'yesterday' }] })).toThrow(TypeError);
    expect(() => parseRawResults({ points: 'x' })).toThrow(TypeError);
  });

  it('asks GET /checks/{id}/results for the recent points of the environment in the last week and keeps the decisive one and the newest certificate', async () => {
    const asked: unknown[] = [];
    const page = {
      step: null,
      next_cursor: null,
      points: [
        { ...raw, outcome: 'no_data', error: 'agent offline', time: '2026-12-04T12:00:00.000Z', cert: null },
        raw,
        { ...raw, outcome: 'ok', error: null, time: '2026-12-04T10:00:00.000Z', cert: wire },
        { ...raw, location: 'hel', outcome: 'ok', error: null, time: '2026-12-04T11:30:00.000Z', cert: { ...wire, issuer: 'CN=removed location' } },
      ],
    };
    const api = { request: (o: { path: string; query?: unknown; parse: (raw: unknown) => unknown }) => { asked.push({ path: o.path, query: o.query }); return Promise.resolve(o.parse(page)); } };
    const source = createHttpLatestResultSource(api as never, () => NOW.getTime());
    const latest = await source.latest('a/b', 'env-1', new AbortController().signal, ['fra']);
    expect(latest.result).toEqual({ time: raw.time, location: 'fra', outcome: 'fail', error: 'checks.ssl.warning', cert: null });
    expect(latest.cert).toMatchObject({ issuer: wire.issuer, daysLeft: 71, at: '2026-12-04T10:00:00.000Z' });
    expect(asked).toEqual([{ path: '/checks/a%2Fb/results', query: { env: 'env-1', limit: RECENT_POINTS, from: new Date(NOW.getTime() - LATEST_WINDOW_MS).toISOString() } }]);
  });
});

describe('loadSslReadings', () => {
  const tick = (): Promise<void> => new Promise((r) => { setTimeout(r, 0); });

  it('reads CONCURRENCY at a time; one failed read is counted, not a failure of the rest', async () => {
    let inFlight = 0;
    let peak = 0;
    const source: LatestResultSource = {
      latest: async (id) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await tick();
        inFlight -= 1;
        if (id === 'c3') throw new ApiError({ code: 'internal', status: 500, message: 'x' });
        return { result: result('ok'), cert: seen(40) };
      },
    };
    const ids = Array.from({ length: CONCURRENCY * 2 + 1 }, (_, i) => `c${String(i)}`);
    const readings = await loadSslReadings(source, ids.map((id) => ({ id, runFrom: ['fra'] })), 'env', new AbortController().signal);
    expect(peak).toBe(CONCURRENCY);
    expect(readings.failed).toBe(1);
    expect(readings.byId.has('c3')).toBe(false);
    expect(readings.byId.get('c4')).toEqual({ result: result('ok'), cert: seen(40) });
    expect(readings.truncated).toBe(false);
  });

  it('reads at most the limit and says so; an abort of the caller is not swallowed', async () => {
    const asked: string[] = [];
    const source: LatestResultSource = { latest: (id) => { asked.push(id); return Promise.resolve({ result: null, cert: null }); } };
    const refs = (ids: readonly string[]) => ids.map((id) => ({ id, runFrom: ['fra'] }));
    const readings = await loadSslReadings(source, refs(['a', 'b', 'c']), 'env', new AbortController().signal, 2);
    expect(asked).toEqual(['a', 'b']);
    expect(readings).toMatchObject({ truncated: true, failed: 0 });
    const outer = new AbortController();
    const hanging: LatestResultSource = { latest: (_id, _env, signal) => new Promise((_r, reject) => { signal.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')); }); }) };
    const done = loadSslReadings(hanging, refs(['a']), 'env', outer.signal);
    outer.abort();
    await expect(done).rejects.toThrow();
  });
});

describe('K4 on the rows of G1', () => {
  const AUTH = SAMPLE_SERVICES[0]!.id;
  const sample = sampleListedChecks();
  const authSsl: ListedCheck = sample[AUTH]![1]!;

  let shown: Awaited<ReturnType<typeof renderProbe>> | null = null;
  async function mount(options: FakeListOptions = {}, role: RoleOptions = OWNER) {
    const fake = createFakeAllChecksSource({ checks: sample, ...options });
    shown = await renderProbe(<AllChecksView source={fake} />, role);
    await screen.findByRole('table');
    return fake;
  }
  const rowOf = (text: string | RegExp): HTMLElement => {
    const row = screen.getByText(text).closest('tr');
    if (row === null) throw new Error('no row');
    return row;
  };

  it('a served certificate shows issuer, expiry, names and protocol under the host; the server\'s days carry the warning colour of the row', async () => {
    const fake = await mount(sampleSsl(NOW));
    const meta = await screen.findByText(/^Let's Encrypt R11 · до \d{1,2} дек\.? 2026(?: г\.)? · SAN: auth\.padelapp\.club · TLS 1\.3$/);
    expect(meta.className).toContain('chk-cert-warn');
    const row = rowOf('auth.padelapp.club:443 · истекает через 9 дней');
    expect(row.className).toBe('chk-row-warn');
    expect(within(row).getByRole('img', { name: 'Предупреждение' })).toBeTruthy();
    // every SSL check of the list has its results read (the row itself carries no certificate)
    expect(fake.calls.latest.map((c) => c.checkId)).toEqual([authSsl.id]);
  });

  it('the days are the server\'s: a certificate 40 days off is quiet whatever its date says; a failure beside it is said', async () => {
    await mount({ latest: () => result('ok'), cert: () => seen(40, { validTo: at(2), issuer: 'GlobalSign', tls: null }) });
    const quiet = await screen.findByText(/^GlobalSign · до \d{1,2} дек\.? 2026(?: г\.)?$/);
    expect(quiet.className).toContain('chk-cert-quiet');
    expect(within(rowOf('auth.padelapp.club:443 · истекает через 40 дней')).getByRole('img', { name: 'Работает' })).toBeTruthy();
    cleanup();
    await mount({ latest: () => result('fail', 'checks.ssl.host_mismatch'), cert: () => seen(40, { issuer: 'GlobalSign', tls: null }) });
    const bad = await screen.findByText(/^GlobalSign · до .* · сертификат выписан на другое имя$/);
    expect(bad.className).toContain('chk-cert-bad');
    expect(within(rowOf('auth.padelapp.club:443 · истекает через 40 дней')).getByRole('img', { name: 'Сбой' })).toBeTruthy();
  });

  it('without a reading the newest result speaks: critical is a failure with the accent; the request is per check and environment', async () => {
    const fake = await mount({ latest: () => result('fail', 'checks.ssl.critical') });
    const text = await screen.findByText('сертификат вот-вот истечёт');
    expect(text.className).toContain('chk-cert-bad');
    const row = rowOf('auth.padelapp.club:443');
    expect(row.className).toBe('chk-row-bad');
    expect(within(row).getByRole('img', { name: 'Сбой' })).toBeTruthy();
    // only the locations the check runs from now count (its run_from)
    expect(fake.calls.latest).toEqual([{ checkId: authSsl.id, envId: '00000000-0000-4000-8000-0000000000b1', locations: ['fra'] }]);
    // the readings stay fresh for 5 minutes and a return to the tab asks nothing again (the API limits its callers): read as wired,
    // since the app default (30 s) would pass a plain focus test as well
    const readings = shown?.app.queryClient.getQueryCache().getAll().find((q) => q.queryKey.includes('ssl-latest') && q.observers.length > 0);
    const options = readings?.observers[0]?.options;
    const stale = options?.staleTime;
    expect(typeof stale === 'function' && readings !== undefined ? stale(readings) : stale).toBe(300_000);
    expect(options?.refetchOnWindowFocus).toBe(false);
    expect(SSL_READINGS_STALE_MS).toBe(300_000);
  });

  it('a healthy result is grey and quiet; a failure shows the text of the result as data', async () => {
    await mount({ latest: () => result('ok') });
    const ok = await screen.findByText('сертификат в порядке');
    expect(ok.className).toContain('chk-cert-quiet');
    expect(within(rowOf('auth.padelapp.club:443')).getByRole('img', { name: 'Работает' })).toBeTruthy();
    cleanup();
    await mount({ latest: () => result('fail', '<b>unable to verify</b>') });
    expect(await screen.findByText('проверка не прошла: <b>unable to verify</b>')).toBeTruthy();
    expect(screen.queryByText(/сертификат не/)).toBeNull();
    cleanup();
    // an expired certificate (the bare key of the checker) is said in words and is critical, never the raw key
    await mount({ latest: () => result('fail', 'checks.ssl.expired') });
    const expired = await screen.findByText('сертификат истёк');
    expect(expired.className).toContain('chk-cert-bad');
    expect(screen.queryByText(/checks\.ssl/)).toBeNull();
    expect(within(rowOf('auth.padelapp.club:443')).getByRole('img', { name: 'Сбой' })).toBeTruthy();
    cleanup();
    await mount({ latest: () => result('fail', 'DEPTH_ZERO_SELF_SIGNED_CERT') });
    expect(await screen.findByText('самоподписанный сертификат (DEPTH_ZERO_SELF_SIGNED_CERT)')).toBeTruthy();
  });

  it('nothing in the window is "no data", never valid; a failed read is said and the row stays without data', async () => {
    await mount();
    expect(await screen.findByText('нет данных о сертификате')).toBeTruthy();
    expect(within(rowOf('auth.padelapp.club:443')).getByRole('img', { name: 'Нет данных' })).toBeTruthy();
    cleanup();
    await mount({ fail: (c) => (c === 'latest' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    expect(await screen.findByText('Не удалось прочитать результат 1 SSL-проверки: она показана без данных о сертификате.')).toBeTruthy();
    expect(screen.getByText('нет данных о сертификате')).toBeTruthy();
    // the rest of the list is there
    expect(screen.getByText('https://auth.padelapp.club/api')).toBeTruthy();
  });

  it('English', async () => {
    await mount({ latest: () => result('fail', 'checks.ssl.warning') }, { ...OWNER, locale: 'en' });
    expect((await screen.findByText('certificate expires soon')).className).toContain('chk-cert-warn');
    cleanup();
    await mount({ latest: () => result('fail', 'checks.ssl.host_mismatch') }, { ...OWNER, locale: 'en' });
    expect(await screen.findByText('certificate is for another name')).toBeTruthy();
  });
});

describe('K4 on the page of a saved SSL check', () => {
  const ENV_PROD = FAKE_SERVICE.envs[0]!.envId;
  const ENV_STAGE = FAKE_SERVICE.envs[1]!.envId;
  const SSL: StoredCheck = {
    id: '00000000-0000-4000-8000-000000000c05',
    serviceId: FAKE_SERVICE.id,
    kind: 'ssl',
    config: { host: 'gateway.padelapp.club', port: 443, warn_days: 14, crit_days: 3 },
    severity: 'critical',
    intervalS: 21_600,
    timeoutMs: 5000,
    runFrom: ['fra'],
    envIds: null,
    minLocations: 1,
  };

  async function edit(options: FakeOptions = {}, check: StoredCheck = SSL) {
    const fake = createFakeCheckFormSource({ checks: [check], ...options });
    await renderProbe(<CheckFormView source={fake} serviceId={FAKE_SERVICE.id} mode={{ kind: 'edit', checkId: check.id }} now={() => NOW.getTime()} />, OWNER);
    await screen.findByRole('heading', { level: 1, name: 'Изменить проверку' });
    return fake;
  }

  it('one card per environment of the check with the newest result; a problem card carries the accent; the thresholds below', async () => {
    const fake = await edit({ latest: (_id, env) => (env === ENV_PROD ? result('fail', 'checks.ssl.warning') : result('ok')) });
    const list = await screen.findByRole('list', { name: 'Сертификат по окружениям' });
    const cards = within(list).getAllByRole('listitem');
    expect(cards).toHaveLength(2);
    expect(await within(cards[0]!).findByText('сертификат скоро истечёт')).toBeTruthy();
    expect(within(cards[0]!).getByText('production')).toBeTruthy();
    expect(within(cards[0]!).getByText('gateway.padelapp.club')).toBeTruthy();
    expect(cards[0]!.querySelector('.dz-card-problem')).not.toBeNull();
    expect(await within(cards[1]!).findByText('сертификат в порядке')).toBeTruthy();
    expect(cards[1]!.querySelector('.dz-card-problem')).toBeNull();
    expect(screen.getByText('Пороги: предупреждение за 14 дн., критично за 3 дн.')).toBeTruthy();
    expect(fake.calls.latest.map((c) => c.envId).sort()).toEqual([ENV_PROD, ENV_STAGE].sort());
    // no certificate served on the points: no issuer, expiry or days are shown or invented
    expect(screen.queryByText(/ до /)).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('a certificate served per environment: its own days, bar, issuer, expiry, names and protocol, and the time of its result', async () => {
    await edit({
      latest: () => result('ok'),
      cert: (_id, env) => (env === ENV_PROD ? seen(75, { san: ['gateway', '*.gateway'], tls: null }) : seen(9, { issuer: 'GlobalSign', tls: 'TLSv1.2' })),
    });
    const list = await screen.findByRole('list', { name: 'Сертификат по окружениям' });
    const [prod, stage] = within(list).getAllByRole('listitem');
    expect(await within(prod!).findByText('75 дней')).toBeTruthy();
    expect(within(prod!).getByRole('progressbar', { name: '75 дней' }).getAttribute('aria-valuenow')).toBe('83');
    expect(within(prod!).getByText(/^Let's Encrypt R11 · до \d{1,2} февр?\.? 2027(?: г\.)? · SAN: gateway, \*\.gateway/)).toBeTruthy();
    expect(prod!.querySelector('.dz-card-problem')).toBeNull();
    expect(await within(stage!).findByText('9 дней')).toBeTruthy();
    expect(within(stage!).getByText(/^GlobalSign · до \d{1,2} дек\.? 2026(?: г\.)? · TLS 1\.2/).className).toContain('chk-cert-warn');
    expect(stage!.querySelector('.dz-card-problem')).not.toBeNull();
    expect(within(stage!).getByText(/по последней проверке/)).toBeTruthy();
  });

  it('only the environments of the check; a failed read says so with a retry that works', async () => {
    let failing = true;
    await edit({ fail: (c) => (c === 'latest' && failing ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null), latest: () => result('ok') }, { ...SSL, envIds: [ENV_STAGE] });
    const list = await screen.findByRole('list', { name: 'Сертификат по окружениям' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByText('staging')).toBeTruthy();
    const alert = await within(list).findByRole('alert', {}, { timeout: 5000 });
    expect(alert.textContent).toContain('Не удалось прочитать последний результат.');
    failing = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Повторить' }));
    expect(await within(list).findByText('сертификат в порядке')).toBeTruthy();
  });

  it('an HTTP check has no certificate section', async () => {
    const http: StoredCheck = { ...SSL, id: '00000000-0000-4000-8000-000000000c06', kind: 'http', config: { method: 'GET', path: '/health', expect: { status: 200 } } };
    await edit({}, http);
    await screen.findByLabelText('Путь от базового URL');
    expect(screen.queryByRole('heading', { name: 'SSL-сертификат' })).toBeNull();
  });

  it('a test run shows the days it answered, coloured by the thresholds of the form', async () => {
    await edit({ outcome: () => ({ ok: false, status: null, latencyMs: 30, phases: { dns: 1, tcp: 2, tls: 3, ttfb: null }, bodyPreview: null, assertions: [{ name: 'trusted', ok: true }, { name: 'days_left 9', ok: false }], error: 'checks.ssl.warning' }) });
    fireEvent.click(screen.getByRole('button', { name: /^(Проверить|Повторить)$/ }));
    const tag = await screen.findByText('до конца сертификата 9 дней');
    expect(tag.className).toContain('dz-tag-accent-2');
    // a stricter warning threshold in the form makes no difference to "warning"; a critical one of 10 makes it critical
    fireEvent.change(screen.getByLabelText(/Критично/), { target: { value: '10' } });
    await waitFor(() => { expect(screen.getByText('до конца сертификата 9 дней').className).toContain('dz-tag-accent'); });
    expect(screen.getByText('до конца сертификата 9 дней').className).not.toContain('accent-2');
  });
});

describe('CertPanel with a served certificate', () => {
  it('shows the days as a tag, the bar and the issuer with the expiry, per the mockup', async () => {
    const source: LatestResultSource = { latest: () => Promise.resolve({ result: result('ok'), cert: seen(9) }) };
    await renderProbe(<CertPanel source={source} checkId="c1" target="auth.padelapp.club" runFrom={['fra']} envs={[{ id: 'e1', name: 'production' }]} thresholds={T14_3} />, OWNER);
    expect(await screen.findByText('9 дней')).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: '9 дней' }).getAttribute('aria-valuenow')).toBe('10');
    expect(screen.getByText(/^Let's Encrypt R11 · до 13 дек\.? 2026/).className).toContain('chk-cert-warn');
    expect(screen.getByRole('listitem').querySelector('.dz-card-problem')).not.toBeNull();
  });

  it('a newer, worse result is said on its own line with its own time, never under the time of the certificate', async () => {
    const newer = result('fail', 'checks.ssl.host_mismatch', 'fra', '2026-12-04T11:00:00.000Z');
    const source: LatestResultSource = { latest: () => Promise.resolve({ result: newer, cert: seen(40, { at: '2026-12-01T08:00:00.000Z' }) }) };
    await renderProbe(<CertPanel source={source} checkId="c1" target="auth.padelapp.club" runFrom={['fra']} envs={[{ id: 'e1', name: 'production' }]} thresholds={T14_3} />, OWNER);
    const problem = await screen.findByText('сертификат выписан на другое имя');
    const certLine = screen.getByText(/^Let's Encrypt R11 · до/);
    expect(certLine.textContent).not.toContain('другое имя');
    expect(certLine.textContent).toMatch(/1 дек/);
    expect(problem.closest('p')?.textContent).toMatch(/4 дек/);
    expect(problem.closest('p')?.textContent).not.toMatch(/1 дек/);
    expect(problem.closest('p')?.className).toContain('chk-cert-bad');
  });

  it('an environment-less check says there is no data', async () => {
    const source: LatestResultSource = { latest: () => Promise.resolve({ result: null, cert: null }) };
    await renderProbe(<CertPanel source={source} checkId="c1" target="a" runFrom={['fra']} envs={[]} thresholds={null} />, OWNER);
    expect(await screen.findByText('Проверка сейчас не работает ни в одном окружении: данных о сертификате нет.')).toBeTruthy();
  });
});
