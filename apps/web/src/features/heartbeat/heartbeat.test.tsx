import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { mount, type Who } from '../agents/harness.test-utils';
import { createFakeHeartbeatSource, SERVICE_ID } from './fake';
import { HeartbeatView, REVEAL_MS } from './HeartbeatPage';
import { canEditHeartbeat, scheduleProblems } from './rules';
import { maskedPingUrl, parseChecks, parseRuns, pingUrl, tokenOf } from './source';

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const ENG: Who = { role: 'engineer' };
const click = (el: HTMLElement) => { fireEvent.click(el); };
const SECRET = 'k3f9a2c1SECRETtoken';
async function page(source = createFakeHeartbeatSource(), who: Who = ENG) {
  await mount(<HeartbeatView source={source} serviceId={SERVICE_ID} />, who);
  await screen.findByRole('heading', { level: 1, name: 'Heartbeat · billing-nightly' });
  return source;
}

const UUID = '5b1f6f3a-8d3e-4c63-9a52-0d3b6f1c2a11';
const row = (extra: object = {}) => ({ id: UUID, service_id: UUID, kind: 'heartbeat', severity: 'critical', env_ids: null, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', config: { cron: '0 2 * * *', tz: 'Europe/Moscow', grace_min: 15, token: SECRET }, ...extra });

describe('source', () => {
  it('cuts the token off the checks that are cached, and finds it on demand', () => {
    const [check] = parseChecks([row()]);
    expect(check).toMatchObject({ cron: '0 2 * * *', hasToken: true });
    expect(JSON.stringify(check)).not.toContain('SECRET');
    expect(tokenOf([row()], UUID)).toBe(SECRET);
    expect(tokenOf([row({ config: { cron: '0 2 * * *', tz: 'UTC', grace_min: 1 } })], UUID)).toBeNull();
  });
  it('skips other kinds and aggregated points', () => {
    expect(parseChecks([{ ...row(), kind: 'http' }, { kind: 'novel', id: 'x' }])).toEqual([]);
    const point = { time: '2026-01-01T00:00:00Z', env_id: UUID, location: 'x', ok: false, outcome: 'fail', latency_ms: null, status: null, error: 'boom' };
    expect(parseRuns({ step: null, next_cursor: null, points: [point, { time: point.time, total: 1, failed: 0, avg_latency_ms: null, p95_latency_ms: null }] })).toEqual([{ time: point.time, ok: false, durationMs: null, error: 'boom' }]);
  });
  it('the masked URL has no part of the token', () => {
    expect(maskedPingUrl('https://x.test')).not.toContain(SECRET.slice(0, 2));
    expect(pingUrl('https://x.test', 'a b')).toBe('https://x.test/api/v1/heartbeat/a%20b');
  });
});

describe('rules', () => {
  const check = { id: 'c', serviceId: 's', cron: '', tz: '', graceMin: 1, envIds: null, hasToken: true };
  it('env_ids null means the environments of the service, not all: a limited member must cover them', () => {
    const limited = { role: 'engineer', unrestrictedScope: false, environmentIds: ['e1'], companyEnvironmentIds: ['e1', 'e2'] };
    expect(canEditHeartbeat({ role: 'engineer', unrestrictedScope: true, environmentIds: [], companyEnvironmentIds: ['e1', 'e2'] }, check, ['e1', 'e2'])).toBe(true);
    expect(canEditHeartbeat(limited, check, ['e1'])).toBe(true);
    expect(canEditHeartbeat(limited, check, ['e1', 'e2'])).toBe(false);
    expect(canEditHeartbeat(limited, { ...check, envIds: ['e1'] }, ['e1', 'e2'])).toBe(true);
    expect(canEditHeartbeat(limited, { ...check, envIds: ['e2'] }, ['e1', 'e2'])).toBe(false);
    expect(canEditHeartbeat({ role: 'viewer', unrestrictedScope: true, environmentIds: [], companyEnvironmentIds: [] }, check, ['e1'])).toBe(false);
  });
  it('validates the schedule with the core cron parser', () => {
    expect(scheduleProblems({ cron: '0 2 * * *', tz: 'Europe/Moscow', grace: '15' })).toEqual({ cron: null, tz: false, grace: false });
    expect(scheduleProblems({ cron: 'x', tz: 'Mars/Base', grace: '-1' })).toEqual({ cron: 'invalid', tz: true, grace: true });
    expect(scheduleProblems({ cron: '0 0 31 2 *', tz: 'UTC', grace: '1' }).cron).toBe('never');
    expect(scheduleProblems({ cron: '', tz: 'UTC', grace: '1.5' })).toMatchObject({ cron: 'empty', grace: true });
  });
});

describe('X5 heartbeat', () => {
  it('the ping URL is masked until asked for, shown on request, and masked again after a time', async () => {
    const source = await page();
    expect(document.body.textContent).not.toContain(SECRET);
    // the masked URL holds characters a shell would treat as syntax, so it is quoted
    expect(screen.getByLabelText('Адрес скрыт').textContent).toMatch(/curl -fsS -m 10 'http/);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    click(screen.getByRole('button', { name: 'Показать адрес' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(source.calls).toContain('revealToken');
    expect(document.body.textContent).toContain(SECRET);
    act(() => { vi.advanceTimersByTime(REVEAL_MS + 1); });
    expect(document.body.textContent).not.toContain(SECRET);
    expect(screen.getByRole('button', { name: 'Показать адрес' })).toBeTruthy();
  });

  it('the secret is nowhere but the screen while shown, and nowhere at all after it hides', async () => {
    const app = await mount(<HeartbeatView source={createFakeHeartbeatSource()} serviceId={SERVICE_ID} />, ENG);
    await screen.findByRole('heading', { level: 1, name: 'Heartbeat · billing-nightly' });
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'debug')];
    const everything = (): string =>
      JSON.stringify({
        queries: app.app.queryClient.getQueryCache().getAll().map((q) => ({ key: q.queryKey, data: q.state.data, error: q.state.error })),
        mutations: app.app.queryClient.getMutationCache().getAll().map((m) => ({ vars: m.state.variables, data: m.state.data })),
        local: { ...localStorage },
        session: { ...sessionStorage },
        url: window.location.href,
        route: app.app.router.state.location.href,
      });
    expect(everything()).not.toContain(SECRET);
    click(screen.getByRole('button', { name: 'Показать адрес' }));
    await screen.findByRole('button', { name: 'Скрыть адрес' });
    // the shown URL is a safe shell word (no quotes needed), and it is in no cache, storage or URL
    expect(document.body.textContent).toContain(`curl -fsS -m 10 http`);
    expect(document.body.textContent).not.toContain(`curl -fsS -m 10 'http`);
    expect(everything()).not.toContain(SECRET);
    click(screen.getByRole('button', { name: 'Скрыть адрес' }));
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(everything()).not.toContain(SECRET);
    for (const spy of logs) expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET);
  });

  it('a role that may not see the URL gets no button, and the secret is never fetched', async () => {
    const source = await page(createFakeHeartbeatSource({ token: null }));
    expect(screen.getByText('Адрес скрыт для вашей роли.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Показать адрес' })).toBeNull();
    expect(source.calls).not.toContain('revealToken');
  });

  it('a failed reveal says so and keeps the URL masked', async () => {
    await page(createFakeHeartbeatSource({ fail: (c) => (c === 'revealToken' ? new Error('x') : null) }));
    click(screen.getByRole('button', { name: 'Показать адрес' }));
    expect(await screen.findByText('Не удалось получить адрес. Попробуйте ещё раз.')).toBeTruthy();
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('lists the last runs; only a failure is marked', async () => {
    await page();
    const table = await screen.findByRole('table', { name: 'Последние запуски' });
    expect(within(table).getAllByText('Отработала')).toHaveLength(2);
    expect(within(table).getByText('Сбой')).toBeTruthy();
    expect(within(table).getByText('exit code 1')).toBeTruthy();
  });

  it('an engineer saves a new schedule; an invalid one is refused before any call', async () => {
    const source = await page();
    const cron = screen.getByLabelText(/Расписание \(cron\)/);
    fireEvent.change(cron, { target: { value: 'nope' } });
    click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Не получается разобрать расписание')).toBeTruthy();
    expect(source.calls).not.toContain('updateSchedule');
    fireEvent.change(cron, { target: { value: '30 3 * * *' } });
    click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(source.check.cron).toBe('30 3 * * *'); });
    expect(await screen.findByText('Сохранено')).toBeTruthy();
  });

  it('a viewer sees the schedule as text and cannot change it', async () => {
    await page(createFakeHeartbeatSource(), { role: 'viewer' });
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    expect(screen.getByText(/Ждём сигнал по расписанию 0 2 \* \* \*/)).toBeTruthy();
  });

  it('empty, error and English states', async () => {
    await mount(<HeartbeatView source={createFakeHeartbeatSource({ checks: 'none' })} serviceId={SERVICE_ID} />, ENG);
    expect(await screen.findByText('У сервиса нет heartbeat-проверки')).toBeTruthy();
    cleanup();
    await mount(<HeartbeatView source={createFakeHeartbeatSource({ fail: (c) => (c === 'load' ? new Error('x') : null) })} serviceId={SERVICE_ID} />, ENG);
    expect(await screen.findByText('Не удалось загрузить heartbeat')).toBeTruthy();
    cleanup();
    await mount(<HeartbeatView source={createFakeHeartbeatSource()} serviceId={SERVICE_ID} />, { role: 'engineer', locale: 'en' });
    expect(await screen.findByRole('button', { name: 'Show address' })).toBeTruthy();
  });
});
