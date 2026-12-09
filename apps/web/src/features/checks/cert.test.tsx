// T-348: K4 certificate fields on SSL check rows (G1), on the page of a saved SSL check (K1) and in its test run.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { CONCURRENCY, createHttpLatestResultSource, LATEST_WINDOW_MS, RECENT_POINTS, loadSslReadings, type LatestResultSource, type ListedCheck } from './allSource';
import { barPercent, CERT_PROBLEMS, certView, daysFromTest, decisiveResult, isProblem, levelOfDays, readResult, thresholdsOf, type LatestResult } from './cert';
import { CertPanel, resultText } from './CertInfo';
import { CheckFormView, sslTarget } from './CheckFormPage';
import { AllChecksView, SSL_READINGS_STALE_MS } from './ChecksPage';
import { parseRawResults, type StoredCheck } from './contract';
import { createFakeCheckFormSource, FAKE_SERVICE, type FakeOptions } from './fake';
import { createFakeAllChecksSource, sampleListedChecks, SAMPLE_SERVICES, type FakeListOptions } from './fakeList';

const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };
const NOW = new Date(Date.UTC(2026, 11, 4, 12));
const DAY = 86_400_000;
const T14_3 = { warnDays: 14, critDays: 3 } as const;
const at = (days: number): string => new Date(NOW.getTime() + days * DAY + 3_600_000).toISOString();
const result = (outcome: LatestResult['outcome'], error: string | null = null, location = 'fra', time = '2026-12-04T11:00:00.000Z'): LatestResult => ({ time, location, outcome, error });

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

  it('a reading decides by core with strict "less than": at the warning boundary it is ok, below it a warning, below critical critical', () => {
    expect(certView({ issuer: 'R11', expiresAt: at(14) }, T14_3, null, NOW.getTime())).toMatchObject({ source: 'cert', daysLeft: 14, level: 'ok', issuer: 'R11' });
    expect(certView({ issuer: null, expiresAt: at(13) }, T14_3, null, NOW.getTime())).toMatchObject({ daysLeft: 13, level: 'warning' });
    expect(certView({ issuer: null, expiresAt: at(3) }, T14_3, null, NOW.getTime())).toMatchObject({ daysLeft: 3, level: 'warning' });
    expect(certView({ issuer: null, expiresAt: at(2) }, T14_3, null, NOW.getTime())).toMatchObject({ daysLeft: 2, level: 'critical' });
    expect(certView({ issuer: null, expiresAt: at(-2) }, T14_3, null, NOW.getTime())).toMatchObject({ daysLeft: -2, level: 'critical' });
  });

  it('an unreadable reading or thresholds fall back to the newest result; nothing known is "none", never valid', () => {
    expect(certView({ issuer: null, expiresAt: 'soon' }, T14_3, result('fail', 'checks.ssl.warning'), NOW.getTime())).toMatchObject({ source: 'result', level: 'warning', problem: null });
    expect(certView({ issuer: null, expiresAt: at(40) }, null, result('ok'), NOW.getTime())).toMatchObject({ source: 'result', level: 'ok' });
    expect(certView(null, T14_3, result('fail', 'self signed'), NOW.getTime())).toMatchObject({ source: 'result', level: 'failed', problem: null, detail: 'self signed' });
    expect(certView(null, T14_3, result('fail', 'checks.ssl.expired'), NOW.getTime())).toMatchObject({ source: 'result', level: 'critical', problem: 'expired' });
    expect(certView(null, T14_3, result('no_data'), NOW.getTime())).toEqual({ source: 'none' });
    expect(certView(null, null, null, NOW.getTime())).toEqual({ source: 'none' });
    expect(isProblem({ source: 'none' })).toBe(false);
    expect(isProblem({ source: 'result', level: 'ok', at: '', problem: null, detail: null })).toBe(false);
    expect(isProblem({ source: 'result', level: 'failed', at: '', problem: null, detail: null })).toBe(true);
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
    expect(parseRawResults({ step: null, next_cursor: null, points: [raw] })).toEqual([{ time: raw.time, location: 'fra', outcome: 'fail', error: 'checks.ssl.warning' }]);
    expect(parseRawResults({ step: null, next_cursor: null, points: [] })).toEqual([]);
  });

  it('an outcome of a newer server is no reading, never ok; aggregates, an unreadable time or a page off the contract are errors', () => {
    expect(parseRawResults({ step: null, next_cursor: null, points: [{ ...raw, outcome: 'paused' }] })[0]?.outcome).toBe('no_data');
    expect(() => parseRawResults({ step: '1h', next_cursor: null, points: [{ time: raw.time, total: 1, failed: 0, avg_latency_ms: null, p95_latency_ms: null }] })).toThrow(TypeError);
    expect(() => parseRawResults({ step: null, next_cursor: null, points: [{ ...raw, time: 'yesterday' }] })).toThrow(TypeError);
    expect(() => parseRawResults({ points: 'x' })).toThrow(TypeError);
  });

  it('asks GET /checks/{id}/results for the recent points of the environment in the last week and keeps the decisive one', async () => {
    const seen: unknown[] = [];
    const page = { step: null, next_cursor: null, points: [{ ...raw, outcome: 'no_data', error: 'agent offline', time: '2026-12-04T12:00:00.000Z' }, raw] };
    const api = { request: (o: { path: string; query?: unknown; parse: (raw: unknown) => unknown }) => { seen.push({ path: o.path, query: o.query }); return Promise.resolve(o.parse(page)); } };
    const source = createHttpLatestResultSource(api as never, () => NOW.getTime());
    await expect(source.latest('a/b', 'env-1', new AbortController().signal, ['fra'])).resolves.toEqual({ time: raw.time, location: 'fra', outcome: 'fail', error: 'checks.ssl.warning' });
    expect(seen).toEqual([{ path: '/checks/a%2Fb/results', query: { env: 'env-1', limit: RECENT_POINTS, from: new Date(NOW.getTime() - LATEST_WINDOW_MS).toISOString() } }]);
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
        return result('ok');
      },
    };
    const ids = Array.from({ length: CONCURRENCY * 2 + 1 }, (_, i) => `c${String(i)}`);
    const readings = await loadSslReadings(source, ids.map((id) => ({ id, runFrom: ['fra'] })), 'env', new AbortController().signal);
    expect(peak).toBe(CONCURRENCY);
    expect(readings.failed).toBe(1);
    expect(readings.byId.has('c3')).toBe(false);
    expect(readings.byId.get('c4')).toEqual(result('ok'));
    expect(readings.truncated).toBe(false);
  });

  it('reads at most the limit and says so; an abort of the caller is not swallowed', async () => {
    const asked: string[] = [];
    const source: LatestResultSource = { latest: (id) => { asked.push(id); return Promise.resolve(null); } };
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
  const sample = sampleListedChecks(NOW);
  const authSsl = sample[AUTH]![1]!;
  const sslWithoutCert: ListedCheck = { ...authSsl, cert: null };

  let shown: Awaited<ReturnType<typeof renderProbe>> | null = null;
  async function mount(options: FakeListOptions = {}, role: RoleOptions = OWNER) {
    const fake = createFakeAllChecksSource({ checks: { ...sample, [AUTH]: [sample[AUTH]![0]!, sslWithoutCert] }, ...options });
    shown = await renderProbe(<AllChecksView source={fake} now={NOW} />, role);
    await screen.findByRole('table');
    return fake;
  }
  const rowOf = (text: string | RegExp): HTMLElement => {
    const row = screen.getByText(text).closest('tr');
    if (row === null) throw new Error('no row');
    return row;
  };

  it('a reading shows issuer and expiry under the host; the days carry the warning colour of the row', async () => {
    await renderProbe(<AllChecksView source={createFakeAllChecksSource({ checks: sample })} now={NOW} />, OWNER);
    await screen.findByRole('table');
    const meta = await screen.findByText(/^Let's Encrypt R11 · до \d{1,2} дек\.? 2026/);
    expect(meta.className).toContain('chk-cert-warn');
    const row = rowOf('auth.padelapp.club:443 · истекает через 9 дней');
    expect(row.className).toBe('chk-row-warn');
    expect(within(row).getByRole('img', { name: 'Предупреждение' })).toBeTruthy();
  });

  it('without a reading the newest result speaks: critical is a failure with the accent; the request is per check and environment', async () => {
    const fake = await mount({ latest: () => result('fail', 'checks.ssl.critical') });
    const text = await screen.findByText('сертификат вот-вот истечёт');
    expect(text.className).toContain('chk-cert-bad');
    const row = rowOf('auth.padelapp.club:443');
    expect(row.className).toBe('chk-row-bad');
    expect(within(row).getByRole('img', { name: 'Сбой' })).toBeTruthy();
    // only the locations the check runs from now count (its run_from)
    expect(fake.calls.latest).toEqual([{ checkId: sslWithoutCert.id, envId: '00000000-0000-4000-8000-0000000000b1', locations: ['fra'] }]);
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
    // the issuer and the expiry are not served: none is shown or invented
    expect(screen.queryByText(/ до /)).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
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

describe('CertPanel with a certificate reading (when the API serves one)', () => {
  it('shows the days as a tag, the bar and the issuer with the expiry, per the mockup', async () => {
    const source: LatestResultSource = { latest: () => Promise.resolve(result('ok')) };
    await renderProbe(<CertPanel source={source} checkId="c1" target="auth.padelapp.club" runFrom={['fra']} envs={[{ id: 'e1', name: 'production' }]} thresholds={T14_3} nowMs={NOW.getTime()} cert={{ issuer: "Let's Encrypt R11", expiresAt: at(9) }} />, OWNER);
    expect(await screen.findByText('9 дней')).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: '9 дней' }).getAttribute('aria-valuenow')).toBe('10');
    expect(screen.getByText(/^Let's Encrypt R11 · до 13 дек\.? 2026/).className).toContain('chk-cert-warn');
    expect(screen.getByRole('listitem').querySelector('.dz-card-problem')).not.toBeNull();
  });

  it('an environment-less check says there is no data', async () => {
    const source: LatestResultSource = { latest: () => Promise.resolve(null) };
    await renderProbe(<CertPanel source={source} checkId="c1" target="a" runFrom={['fra']} envs={[]} thresholds={null} nowMs={NOW.getTime()} />, OWNER);
    expect(await screen.findByText('Проверка сейчас не работает ни в одном окружении: данных о сертификате нет.')).toBeTruthy();
  });
});
