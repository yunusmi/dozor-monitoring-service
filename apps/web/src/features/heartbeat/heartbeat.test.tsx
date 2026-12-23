import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { mount, type Who } from '../agents/harness.test-utils';
import { ApiError } from '../../app/public';
import { createFakeHeartbeatSource, notFound, SERVICE_ID } from './fake';
import { HeartbeatView, REVEAL_MS } from './HeartbeatPage';
import { canEditHeartbeat, canRevealPingUrl, scheduleProblems } from './rules';
import { maskedPingUrl, parseChecks, parseRevealPath, parseRuns, pingCommand, pingUrl } from './source';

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
const row = (extra: object = {}) => ({ id: UUID, service_id: UUID, kind: 'heartbeat', severity: 'critical', env_ids: null, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', config: { cron: '0 2 * * *', tz: 'Europe/Moscow', grace_min: 15 }, ...extra });
const PATH = `/api/v1/heartbeat/${SECRET}`;

describe('source', () => {
  it('reads a heartbeat without a token; a stray token of an older server is dropped before anything is cached', () => {
    const [check] = parseChecks([row()]);
    expect(check).toEqual({ id: UUID, serviceId: UUID, cron: '0 2 * * *', tz: 'Europe/Moscow', graceMin: 15, envIds: null });
    const [stray] = parseChecks([row({ config: { cron: '0 2 * * *', tz: 'Europe/Moscow', grace_min: 15, token: SECRET } })]);
    expect(JSON.stringify(stray)).not.toContain('SECRET');
  });
  it('the reveal answer gives the ping path only when it is the ping prefix and exactly its token', () => {
    expect(parseRevealPath({ token: SECRET, path: PATH })).toBe(PATH);
    for (const bad of [
      { token: SECRET, path: `/api/v1/heartbeat/other` },
      { token: SECRET, path: `https://evil.test/api/v1/heartbeat/${SECRET}` },
      { token: "a';rm -rf ~;'", path: "/api/v1/heartbeat/a';rm -rf ~;'" },
      { token: '', path: '/api/v1/heartbeat/' },
      { token: SECRET },
      null,
    ]) {
      expect(() => parseRevealPath(bad), JSON.stringify(bad)).toThrow();
      // the error names no value of the answer
      try { parseRevealPath(bad); } catch (error) { expect(String(error)).not.toContain('SECRET'); }
    }
  });
  it('the command is a POST without a body, the URL always single-quoted', () => {
    expect(pingCommand(`https://x.test${PATH}`)).toBe(`curl -fsS -m 10 -X POST 'https://x.test${PATH}'`);
    expect(pingCommand(`https://x.test${PATH}`)).not.toContain(' -d');
    expect(pingCommand("https://x.test/a'b")).toBe(`curl -fsS -m 10 -X POST 'https://x.test/a'\\''b'`);
    expect(pingUrl('https://x.test', PATH)).toBe(`https://x.test${PATH}`);
  });
  it('skips other kinds and aggregated points', () => {
    expect(parseChecks([{ ...row(), kind: 'http' }, { kind: 'novel', id: 'x' }])).toEqual([]);
    const point = { time: '2026-01-01T00:00:00Z', env_id: UUID, location: 'x', ok: false, outcome: 'fail', latency_ms: null, status: null, error: 'boom' };
    expect(parseRuns({ step: null, next_cursor: null, points: [point, { time: point.time, total: 1, failed: 0, avg_latency_ms: null, p95_latency_ms: null }] })).toEqual([{ time: point.time, ok: false, durationMs: null, error: 'boom' }]);
  });
  it('the masked URL has no part of the token', () => {
    expect(maskedPingUrl('https://x.test')).not.toContain(SECRET.slice(0, 2));
    expect(maskedPingUrl('https://x.test')).toMatch(/^https:\/\/x\.test\/api\/v1\/heartbeat\/•+$/);
  });
});

describe('rules', () => {
  const check = { id: 'c', serviceId: 's', cron: '', tz: '', graceMin: 1, envIds: null };
  it('the ping URL follows the rule of the server: whoever may change the check (T-209)', () => {
    const limited = { role: 'engineer', unrestrictedScope: false, environmentIds: ['e1'], companyEnvironmentIds: ['e1', 'e2'] };
    expect(canRevealPingUrl(limited, check, ['e1'])).toBe(true);
    expect(canRevealPingUrl(limited, check, ['e1', 'e2'])).toBe(false);
    expect(canRevealPingUrl({ role: 'viewer', unrestrictedScope: true, environmentIds: [], companyEnvironmentIds: ['e1'] }, check, ['e1'])).toBe(false);
    expect(canRevealPingUrl({ role: 'admin', unrestrictedScope: true, environmentIds: [], companyEnvironmentIds: ['e1'] }, check, ['e1'])).toBe(true);
  });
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
    expect(screen.getByLabelText('Адрес скрыт').textContent).toMatch(/curl -fsS -m 10 -X POST 'http/);
    // nothing is asked of the audited reveal until the button is pressed
    expect(source.calls).not.toContain('revealPath');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    click(screen.getByRole('button', { name: 'Показать адрес' }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(source.calls.filter((c) => c === 'revealPath')).toHaveLength(1);
    expect(document.body.textContent).toContain(`curl -fsS -m 10 -X POST '${window.location.origin}${PATH}'`);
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
    // the shown command is a POST without a body, and the secret is in no cache, storage or URL
    expect(document.body.textContent).toContain(`curl -fsS -m 10 -X POST '${window.location.origin}${PATH}'`);
    expect(document.body.textContent).not.toMatch(/curl[^\n]* -d /);
    expect(everything()).not.toContain(SECRET);
    click(screen.getByRole('button', { name: 'Скрыть адрес' }));
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(everything()).not.toContain(SECRET);
    for (const spy of logs) expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET);
  });

  it('a viewer gets no button, and the reveal is never asked', async () => {
    const source = await page(createFakeHeartbeatSource(), { role: 'viewer' });
    expect(screen.getByText(/Адрес видят те, кто может менять эту проверку/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Показать адрес' })).toBeNull();
    expect(source.calls).not.toContain('revealPath');
  });

  it('an engineer limited to one of the environments of the check gets no button (the run-now rule); one covering them all does', async () => {
    const env = { id: 'e1', key: 'prod', name: 'Prod' };
    const limited: Who = { role: 'engineer', unrestrictedScope: false, environments: [env] };
    const wide = await page(createFakeHeartbeatSource({ serviceEnvIds: ['e1', 'e2'] }), limited);
    expect(screen.queryByRole('button', { name: 'Показать адрес' })).toBeNull();
    expect(wide.calls).not.toContain('revealPath');
    cleanup();
    await page(createFakeHeartbeatSource({ serviceEnvIds: ['e1'] }), limited);
    expect(screen.getByRole('button', { name: 'Показать адрес' })).toBeTruthy();
  });

  it('every click asks the audited reveal again: the path is not kept between showings', async () => {
    const source = await page();
    click(screen.getByRole('button', { name: 'Показать адрес' }));
    click(await screen.findByRole('button', { name: 'Скрыть адрес' }));
    click(screen.getByRole('button', { name: 'Показать адрес' }));
    await screen.findByRole('button', { name: 'Скрыть адрес' });
    expect(source.calls.filter((c) => c === 'revealPath')).toHaveLength(2);
  });

  it('a failed reveal says so and keeps the URL masked; 404 and 403 have their own words', async () => {
    await page(createFakeHeartbeatSource({ fail: (c) => (c === 'revealPath' ? new Error('x') : null) }));
    click(screen.getByRole('button', { name: 'Показать адрес' }));
    expect(await screen.findByText('Не удалось получить адрес. Попробуйте ещё раз.')).toBeTruthy();
    expect(document.body.textContent).not.toContain(SECRET);
    cleanup();
    await page(createFakeHeartbeatSource({ fail: (c) => (c === 'revealPath' ? notFound() : null) }));
    click(screen.getByRole('button', { name: 'Показать адрес' }));
    expect(await screen.findByText('Адрес недоступен для этой проверки.')).toBeTruthy();
    cleanup();
    const denied = new ApiError({ code: 'env_scope_denied', status: 403, message: 'no' });
    await page(createFakeHeartbeatSource({ fail: (c) => (c === 'revealPath' ? denied : null) }));
    click(screen.getByRole('button', { name: 'Показать адрес' }));
    expect(await screen.findByText(/Нет прав смотреть адрес этой проверки/)).toBeTruthy();
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('a reveal that arrives after the screen is gone is dropped without an error', async () => {
    const source = createFakeHeartbeatSource({ delayMs: 50 });
    await page(source);
    click(screen.getByRole('button', { name: 'Показать адрес' }));
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(source.calls).toContain('revealPath');
    expect(document.body.innerHTML).not.toContain(SECRET);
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

  describe('a check of a Terraform service (Q-124, T-418)', () => {
    const NOTE = 'Сервис управляется Terraform: изменения этой проверки могут перезаписаться при следующем применении конфигурации.';
    const terraform = () => createFakeHeartbeatSource({ managedBy: 'terraform' });
    const saveButton = () => screen.getByRole('button', { name: 'Сохранить' });

    it('shows the note and asks before the save; cancel saves nothing', async () => {
      const source = await page(terraform());
      expect(screen.getByRole('note').textContent).toBe(NOTE);
      fireEvent.change(screen.getByLabelText(/Расписание \(cron\)/), { target: { value: '30 3 * * *' } });
      click(saveButton());
      const dialog = await screen.findByRole('alertdialog', { name: 'Сервис управляется Terraform' });
      expect(within(dialog).getByText(/Следующее применение конфигурации Terraform может перезаписать/)).toBeTruthy();
      // the safe choice has the focus
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Отмена' }));
      click(within(dialog).getByRole('button', { name: 'Отмена' }));
      await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
      expect(source.calls).not.toContain('updateSchedule');
      expect(source.check.cron).toBe('0 2 * * *');
      expect(screen.queryByText('Сохранено')).toBeNull();
    });

    it('"Save anyway" saves; a repeat in the same form is not asked again (no hard refusal)', async () => {
      const source = await page(terraform());
      const cron = screen.getByLabelText(/Расписание \(cron\)/);
      fireEvent.change(cron, { target: { value: '30 3 * * *' } });
      click(saveButton());
      click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Всё равно сохранить' }));
      await waitFor(() => { expect(source.check.cron).toBe('30 3 * * *'); });
      expect(await screen.findByText('Сохранено')).toBeTruthy();
      fireEvent.change(cron, { target: { value: '45 4 * * *' } });
      click(saveButton());
      await waitFor(() => { expect(source.check.cron).toBe('45 4 * * *'); });
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(source.calls.filter((c) => c === 'updateSchedule')).toHaveLength(2);
    });

    it('an invalid schedule is refused before any question', async () => {
      const source = await page(terraform());
      fireEvent.change(screen.getByLabelText(/Расписание \(cron\)/), { target: { value: 'nope' } });
      click(saveButton());
      expect(await screen.findByText('Не получается разобрать расписание')).toBeTruthy();
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(source.calls).not.toContain('updateSchedule');
    });

    it('a service managed by hand, or by a value that is not exactly "terraform", has no note and no question', async () => {
      for (const managedBy of [null, 'Terraform', 'pulumi']) {
        const source = await page(createFakeHeartbeatSource({ managedBy }));
        expect(screen.queryByRole('note')).toBeNull();
        fireEvent.change(screen.getByLabelText(/Расписание \(cron\)/), { target: { value: '30 3 * * *' } });
        click(saveButton());
        await waitFor(() => { expect(source.check.cron).toBe('30 3 * * *'); });
        expect(screen.queryByRole('alertdialog')).toBeNull();
        cleanup();
      }
    });

    it('a viewer sees the note, but has nothing to save', async () => {
      await page(terraform(), { role: 'viewer' });
      expect(screen.getByRole('note').textContent).toBe(NOTE);
      expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    });

    it('in English', async () => {
      await mount(<HeartbeatView source={terraform()} serviceId={SERVICE_ID} />, { role: 'engineer', locale: 'en' });
      expect((await screen.findByRole('note')).textContent).toBe('The service is managed by Terraform: the next apply of the configuration may overwrite changes to this check.');
      click(screen.getByRole('button', { name: 'Save' }));
      const dialog = await screen.findByRole('alertdialog', { name: 'The service is managed by Terraform' });
      expect(within(dialog).getByRole('button', { name: 'Save anyway' })).toBeTruthy();
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeTruthy();
    });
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
