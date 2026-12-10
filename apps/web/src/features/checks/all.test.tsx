import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { CONCURRENCY, loadAllChecks, parseListedChecks, runsIn, type AllChecksSource, type ListedCheck, type ServiceRef } from './allSource';
import { backPath } from './CheckFormPage';
import { AllChecksView } from './ChecksPage';
import { createFakeAllChecksSource, sampleListedChecks, sampleSsl, SAMPLE_SERVICES, type FakeListOptions } from './fakeList';
import { countByFilter, everyOf, fromOf, shownFilters, sortRows, stateOf, targetOf, toRows } from './listModel';

const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };
const NOW = new Date(Date.UTC(2026, 11, 4, 12));
const PROD = '00000000-0000-4000-8000-0000000000b1';
const STAGING = '00000000-0000-4000-8000-0000000000b2';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

async function mount(options: FakeListOptions = {}, role: RoleOptions = OWNER) {
  const fake = createFakeAllChecksSource({ checks: sampleListedChecks(), ...sampleSsl(NOW), ...options });
  const app = await renderProbe(<AllChecksView source={fake} />, role);
  return { fake, app };
}

const table = () => screen.findByRole('table');
const rowOf = (text: string) => {
  const row = screen.getByText(text).closest('tr');
  if (row === null) throw new Error(`no row for ${text}`);
  return row;
};

describe('G1 "All checks"', () => {
  it('lists every check of every service with the columns of the mockup', async () => {
    await mount();
    expect(await screen.findByRole('heading', { level: 1, name: 'Проверки' })).toBeTruthy();
    const list = await table();
    expect(within(list).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Проверка', 'Тип', 'Интервал', 'Откуда', 'Действия']);
    // the order of the chips: HTTP, SSL, databases, servers; inside by service
    const names = within(list).getAllByRole('link').filter((l) => l.className.includes('chk-all-service')).map((l) => l.textContent);
    expect(names).toEqual(['auth', 'gateway', 'auth', 'postgresql', 'main']);
    const auth = rowOf('https://auth.padelapp.club/api');
    expect(within(auth).getByText('HTTP')).toBeTruthy();
    expect(within(auth).getByText('30 с')).toBeTruthy();
    expect(within(auth).getByText('3 региона')).toBeTruthy();
    expect(within(auth).getByRole('img', { name: 'Работает' })).toBeTruthy();
    // the days the API served on the newest point of the SSL check (T-350), read after the list
    await screen.findByText('auth.padelapp.club:443 · истекает через 9 дней');
    const ssl = rowOf('auth.padelapp.club:443 · истекает через 9 дней');
    expect(within(ssl).getByText('6 ч')).toBeTruthy();
    expect(within(ssl).getByText('облако')).toBeTruthy();
    expect(within(ssl).getByRole('img', { name: 'Предупреждение' })).toBeTruthy();
    expect(within(rowOf('https://gateway.padelapp.club/push-api/health')).getByRole('img', { name: 'Сбой' })).toBeTruthy();
    const pg = rowOf('rc1a-pg.mdb.yandexcloud.net:6432/padel');
    expect(within(pg).getByText('Postgres')).toBeTruthy();
    expect(within(pg).getByText('агент')).toBeTruthy();
    const node = rowOf('http://10.0.0.5:9100');
    expect(within(node).getByText('Сервер')).toBeTruthy();
    expect(within(node).getByText('1 мин')).toBeTruthy();
    // no runs known: a dim ring, never healthy
    expect(within(node).getByRole('img', { name: 'Нет данных' })).toBeTruthy();
  });

  it('filters by kind with counted chips; a chip without checks is not shown', async () => {
    await mount();
    await table();
    const chips = screen.getByRole('group', { name: 'Тип проверки' });
    expect(within(chips).getAllByRole('button').map((b) => b.textContent)).toEqual(['Все · 5', 'HTTP · 2', 'SSL · 1', 'Базы и очереди · 1', 'Серверы · 1']);
    const sslChip = within(chips).getByRole('button', { name: 'SSL · 1' });
    fireEvent.click(sslChip);
    expect(sslChip.getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => { expect(screen.queryByText('https://auth.padelapp.club/api')).toBeNull(); });
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(2);
    fireEvent.click(within(chips).getByRole('button', { name: 'Все · 5' }));
    expect(await screen.findByText('https://auth.padelapp.club/api')).toBeTruthy();
  });

  it('an engineer gets an edit link per check into K1 (back to G1); a viewer gets none', async () => {
    await mount();
    await table();
    const link = screen.getByRole('link', { name: 'Изменить проверку: auth, https://auth.padelapp.club/api' });
    const href = link.getAttribute('href') ?? '';
    const first = sampleListedChecks()[SAMPLE_SERVICES[0]!.id]![0]!;
    expect(href).toBe(`/services/${SAMPLE_SERVICES[0]!.id}/checks/${first.id}/edit?from=all`);
    expect(backPath(SAMPLE_SERVICES[0]!.id, href.slice(href.indexOf('?')))).toBe('/settings/checks');
    cleanup();
    await mount({}, { role: 'viewer', unrestrictedScope: true });
    await table();
    expect(screen.queryByRole('link', { name: /Изменить проверку/ })).toBeNull();
    expect(screen.getByText('Изменять проверки могут инженеры и выше.')).toBeTruthy();
  });

  it('no checks at all: the empty state with the way to the services', async () => {
    await mount({ services: [], checks: {} });
    expect(await screen.findByRole('heading', { name: 'Проверок пока нет' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'К сервисам' }).getAttribute('href')).toBe('/services');
  });

  it('reads the environment chosen in the switch; a check of production only is gone in staging', async () => {
    const sample = sampleListedChecks();
    const auth = SAMPLE_SERVICES[0]!.id;
    const [authHttp, authSsl] = sample[auth]!;
    const { fake } = await mount({ checks: { ...sample, [auth]: [{ ...authHttp!, envIds: [PROD] }, authSsl!] } });
    await table();
    expect(screen.getByText('https://auth.padelapp.club/api')).toBeTruthy();
    expect(fake.calls.services).toEqual([PROD]);
    fireEvent.click(screen.getByRole('radio', { name: 'staging' }));
    await waitFor(() => { expect(fake.calls.services).toContain(STAGING); });
    await waitFor(() => { expect(screen.queryByText('https://auth.padelapp.club/api')).toBeNull(); });
    // the checks of every environment stay
    expect(await screen.findByText('https://gateway.padelapp.club/push-api/health')).toBeTruthy();
    expect(fake.calls.checks.filter((c) => c.envId === STAGING)).toHaveLength(SAMPLE_SERVICES.length);
    expect(fake.calls.checks.every((c) => c.envId === PROD || c.envId === STAGING)).toBe(true);
  });

  it.each(['forbidden', 'env_scope_denied', 'insufficient_scope'] as const)('a refusal of rights (%s) is the forbidden screen, not a retry', async (code) => {
    await mount({ fail: (c) => (c === 'checks' ? new ApiError({ code, status: 403, message: 'no' }) : null) });
    expect(await screen.findByRole('heading', { name: /доступ/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
  });

  it('a failure of one service fails the list with a retry; a service deleted meanwhile (404) is skipped', async () => {
    let fails = 2;
    await mount({ fail: (c, id) => (c === 'checks' && id === SAMPLE_SERVICES[0]!.id && fails-- > 0 ? new ApiError({ code: 'unknown_code', status: 500, message: 'x' }) : null) });
    fireEvent.click(await screen.findByRole('button', { name: 'Повторить' }, { timeout: 5000 }));
    expect(await table()).toBeTruthy();
    cleanup();
    await mount({ fail: (c, id) => (c === 'checks' && id === SAMPLE_SERVICES[0]!.id ? new ApiError({ code: 'not_found', status: 404, message: 'gone' }) : null) });
    await table();
    expect(screen.queryByText('https://auth.padelapp.club/api')).toBeNull();
    expect(screen.getByText('https://gateway.padelapp.club/push-api/health')).toBeTruthy();
  });

  it('English', async () => {
    await mount({}, { ...OWNER, locale: 'en' });
    expect(await screen.findByRole('heading', { level: 1, name: 'Checks' })).toBeTruthy();
    expect(await screen.findAllByText('3 regions')).toHaveLength(2);
  });
});

describe('G1 data', () => {
  const check = (extra: Partial<ListedCheck>): ListedCheck => ({ ...sampleListedChecks()[SAMPLE_SERVICES[0]!.id]![0]!, ...extra });

  it('reads at most the limit of services, says it is truncated, and drops checks of other environments', async () => {
    const fake = createFakeAllChecksSource({ checks: { ...sampleListedChecks(), [SAMPLE_SERVICES[0]!.id]: [check({ envIds: [STAGING] })] } });
    const all = await loadAllChecks(fake, PROD, new AbortController().signal, 2);
    expect(all.truncated).toBe(true);
    // by name: auth, gateway
    expect(fake.calls.checks.map((c) => c.serviceId)).toEqual([SAMPLE_SERVICES[0]!.id, SAMPLE_SERVICES[1]!.id]);
    expect(all.items.map((i) => i.service.name)).toEqual(['gateway']);
    expect(runsIn({ envIds: null }, PROD)).toBe(true);
  });

  /** A source whose checks answer only when the test says so; it counts the requests in flight. */
  function gatedSource(count: number) {
    const services: ServiceRef[] = Array.from({ length: count }, (_, i) => ({ id: `s${String(i).padStart(3, '0')}`, name: `svc-${String(i).padStart(3, '0')}`, baseUrl: null, envIds: [PROD] }));
    const pending: { id: string; signal: AbortSignal; resolve: (v: readonly ListedCheck[]) => void; reject: (e: Error) => void }[] = [];
    let inFlight = 0;
    let peak = 0;
    const source: AllChecksSource = {
      latest: () => Promise.resolve({ result: null, cert: null }),
      services: () => Promise.resolve(services),
      checks: (id, _env, signal) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        return new Promise<readonly ListedCheck[]>((resolve, reject) => {
          let open = true;
          const onAbort = (): void => { settle(); reject(new DOMException('aborted', 'AbortError')); };
          const settle = (): void => {
            if (!open) return;
            open = false;
            inFlight -= 1;
            signal.removeEventListener('abort', onAbort);
          };
          pending.push({ id, signal, resolve: (v) => { settle(); resolve(v); }, reject: (e) => { settle(); reject(e); } });
          signal.addEventListener('abort', onAbort, { once: true });
        });
      },
    };
    return { source, pending, peak: () => peak, inFlight: () => inFlight };
  }
  const tick = (): Promise<void> => new Promise((r) => { setTimeout(r, 0); });

  it('never has more than CONCURRENCY requests in flight, and reads every service', async () => {
    const gate = gatedSource(CONCURRENCY * 3 + 1);
    const done = loadAllChecks(gate.source, PROD, new AbortController().signal);
    for (let answered = 0; answered < CONCURRENCY * 3 + 1; answered += 1) {
      await tick();
      expect(gate.inFlight()).toBeLessThanOrEqual(CONCURRENCY);
      const next = gate.pending.shift();
      if (next === undefined) throw new Error('nothing in flight');
      next.resolve([]);
    }
    await expect(done).resolves.toMatchObject({ items: [], truncated: false });
    expect(gate.peak()).toBe(CONCURRENCY);
  });

  it('the first failure aborts the requests still in flight and starts no new one', async () => {
    const gate = gatedSource(CONCURRENCY * 2);
    const done = loadAllChecks(gate.source, PROD, new AbortController().signal);
    await tick();
    expect(gate.pending).toHaveLength(CONCURRENCY);
    const [first, ...others] = gate.pending;
    first!.reject(new ApiError({ code: 'unknown_code', status: 500, message: 'x' }));
    await expect(done).rejects.toMatchObject({ status: 500 });
    expect(others.every((p) => p.signal.aborted)).toBe(true);
    await tick();
    expect(gate.pending).toHaveLength(CONCURRENCY);
    expect(gate.inFlight()).toBe(0);
  });

  it('an abort of the caller aborts every request in flight', async () => {
    const gate = gatedSource(3);
    const outer = new AbortController();
    const done = loadAllChecks(gate.source, PROD, outer.signal);
    await tick();
    outer.abort();
    await expect(done).rejects.toThrow();
    expect(gate.pending.every((p) => p.signal.aborted)).toBe(true);
  });

  it('targets, intervals and locations in the words of the mockup', () => {
    expect(targetOf('http', { path: '/health' }, 'https://x.example/')).toBe('https://x.example/health');
    expect(targetOf('kafka', { brokers: ['a:1', 'b:2', 'c:3'] }, null)).toBe('a:1 +2');
    expect(targetOf('heartbeat', { cron: '0 3 * * *', tz: 'UTC' }, null)).toBe('0 3 * * * · UTC');
    expect(targetOf('smtp', {}, null)).toBe('');
    expect(everyOf('http', 45)).toEqual({ kind: 'seconds', count: 45 });
    expect(everyOf('heartbeat', null)).toEqual({ kind: 'cron' });
    expect(everyOf('http', null)).toEqual({ kind: 'none' });
    expect(fromOf('http', ['fra', 'agent:x'])).toEqual({ kind: 'mixed' });
    expect(fromOf('http', ['agent:x', 'agent:y'])).toEqual({ kind: 'agents', count: 2 });
    expect(fromOf('http', [])).toEqual({ kind: 'none' });
  });

  it('state: the last run decides, an SSL certificate too (the days the API served); nothing read is no data', () => {
    const service = SAMPLE_SERVICES[0]!;
    expect(stateOf({ service, check: check({ stats: { p95Ms: null, recent: ['down', 'up'] } }) }).state).toBe('up');
    expect(stateOf({ service, check: check({ stats: { p95Ms: null, recent: [] } }) }).state).toBe('none');
    const ssl = check({ kind: 'ssl', config: { host: 'h', port: 443, warn_days: 14, crit_days: 3 }, stats: null });
    const at = NOW.toISOString();
    const cert = { issuer: null, validTo: new Date(NOW.getTime() + 86_400_000).toISOString(), daysLeft: 1, san: null, tls: null, at };
    const ok = { time: at, location: 'fra', outcome: 'ok' as const, error: null, cert: null };
    expect(stateOf({ service, check: ssl }, { result: ok, cert })).toMatchObject({ state: 'down', sslDaysLeft: 1, cert: { source: 'cert', level: 'critical', daysLeft: 1 } });
    expect(stateOf({ service, check: ssl }, { result: ok, cert: { ...cert, daysLeft: 20 } })).toMatchObject({ state: 'up', sslDaysLeft: 20 });
    expect(stateOf({ service, check: ssl }, { result: null, cert: null }).state).toBe('none');
    expect(stateOf({ service, check: ssl }).state).toBe('none');
  });

  it('counts, chips and order; an unknown kind goes to "other" and last', () => {
    const items = [{ service: SAMPLE_SERVICES[0]!, check: check({ id: 'z', kind: 'smtp' }) }, { service: SAMPLE_SERVICES[0]!, check: check({ id: 'a' }) }];
    const rows = sortRows(toRows(items));
    expect(rows.map((r) => r.kind)).toEqual(['http', 'smtp']);
    const counts = countByFilter(rows);
    expect(counts).toMatchObject({ all: 2, http: 1, other: 1, ssl: 0 });
    expect(shownFilters(counts, 'ssl')).toEqual(['all', 'http', 'ssl', 'other']);
  });

  it('a list row off the contract fails the list; stats are read, a `cert` on the row is not (K4 reads the results, T-350)', () => {
    expect(() => parseListedChecks([{ id: 'x' }])).toThrow(TypeError);
    const raw = [{ id: '00000000-0000-4000-8000-000000000001', service_id: '00000000-0000-4000-8000-000000000002', kind: 'tcp', config: { host: 'h', port: 1 }, interval_s: 30, timeout_ms: 5000, severity: 'critical', run_from: ['fra'], env_ids: null, flap_n: 2, flap_m: 3, min_locations: 1, created_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-01T10:00:00Z', stats: { p95_ms: 5, recent: ['up'] } }];
    expect(parseListedChecks(raw)[0]).toMatchObject({ kind: 'tcp', stats: { recent: ['up'] } });
    expect(parseListedChecks([{ ...raw[0], cert: { issuer: 'R11', expires_at: '2027-01-01T00:00:00Z' } }])[0]).not.toHaveProperty('cert');
  });
});
