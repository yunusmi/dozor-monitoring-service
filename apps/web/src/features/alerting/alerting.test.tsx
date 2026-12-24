import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeAlertingSource } from './fake';
import { renderScreen, type Member, type Screen } from './harness.test-utils';
import type { AlertingSource } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const ADMIN: Member = { role: 'admin' };

async function open(screen_: Screen, member: Member = ADMIN, wrap: (s: AlertingSource) => AlertingSource = (s) => s) {
  const source = wrap(createFakeAlertingSource());
  const app = await renderScreen(screen_, source, member);
  return { source, app };
}

const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };

/**
 * A gate for reads (T-462): a read passed through it answers only when let go, so the re-read after an unknown outcome hangs. `asked`
 * counts the reads started since, `answered` those that came back.
 */
function held() {
  let open: () => void = () => undefined;
  const shut = new Promise<void>((resolve) => { open = resolve; });
  let asked = 0;
  let answered = 0;
  return {
    pass: async <A,>(read: Promise<A>): Promise<A> => {
      asked += 1;
      const answer = await read;
      await shut;
      answered += 1;
      return answer;
    },
    asked: () => asked,
    answered: () => answered,
    release: () => act(async () => { open(); await Promise.resolve(); }),
  };
}

describe('G2 alert rules', () => {
  it('loading, then the saved values; the metrics of the mockup', async () => {
    await open('rules', ADMIN, (s) => ({ ...s, getRules: (sig) => new Promise((r) => setTimeout(r, 50)).then(() => s.getRules(sig)) }));
    expect(await screen.findByText('Загружаем…')).toBeTruthy();
    const disk = await screen.findByRole('textbox', { name: 'Диск: Warning' });
    expect((disk as HTMLInputElement).value).toBe('80');
    expect((screen.getByRole<HTMLInputElement>('textbox', { name: 'SSL истекает: Critical' })).value).toBe('3');
    expect((screen.getByRole<HTMLInputElement>('textbox', { name: 'CPU: Critical' })).value).toBe('');
    expect(screen.getAllByRole('textbox').length).toBeGreaterThanOrEqual(16);
    // clean: nothing to save or discard
    expect(screen.getByRole('button', { name: 'Сохранить' }).hasAttribute('disabled')).toBe(true);
  });

  it('invalid thresholds block saving, with the reason as text and tied to the button', async () => {
    const { source } = await open('rules');
    const put = vi.spyOn(source, 'putRules');
    const disk = await screen.findByRole('textbox', { name: 'Диск: Warning' });
    type(disk, '150');
    expect(screen.getByText('От 0 до 100')).toBeTruthy();
    expect(disk.getAttribute('aria-invalid')).toBe('true');
    const save = screen.getByRole('button', { name: 'Сохранить' });
    expect(save.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/Исправьте 1 значение/)).toBeTruthy();
    expect(save.getAttribute('aria-describedby')).toBeTruthy();
    fireEvent.click(save);
    expect(put).not.toHaveBeenCalled();

    type(screen.getByRole('textbox', { name: 'Память: Critical' }), '70'); // not stricter than 85
    expect(screen.getByText('Critical должен быть строже Warning')).toBeTruthy();
    expect(screen.getByText(/Исправьте 2 значения/)).toBeTruthy();

    type(disk, '70');
    type(screen.getByRole('textbox', { name: 'Память: Critical' }), '95');
    expect(screen.getByRole('button', { name: 'Сохранить' }).hasAttribute('disabled')).toBe(false);
  });

  it('saves the whole document once and shows it saved', async () => {
    const { source } = await open('rules');
    const put = vi.spyOn(source, 'putRules');
    type(await screen.findByRole('textbox', { name: 'Диск: Warning' }), '75');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.getByText('Сохранено.')).toBeTruthy(); });
    expect(put).toHaveBeenCalledTimes(1);
    const body = put.mock.calls[0]?.[0];
    expect(body?.defaults.thresholds.node?.['disk']).toEqual({ warning: 75, critical: 95 });
    expect(body?.overrides).toEqual([]);
    expect((screen.getByRole<HTMLInputElement>('textbox', { name: 'Диск: Warning' })).value).toBe('75');
    expect(screen.getByRole('button', { name: 'Сохранить' }).hasAttribute('disabled')).toBe(true);
  });

  it('dirty state: leaving asks first; staying keeps the edit; leaving goes', async () => {
    const { app } = await open('rules');
    type(await screen.findByRole('textbox', { name: 'Диск: Warning' }), '75');
    expect(screen.getByText('Есть несохранённые изменения')).toBeTruthy();
    void app.app.router.navigate({ to: '/elsewhere' });
    const dialog = await screen.findByRole('alertdialog', { name: 'Уйти без сохранения?' });
    // the safe choice has the focus
    // the dialog library moves the focus after it mounts, so the focus is awaited, not read at once
    await waitFor(() => { expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Остаться' })); });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Остаться' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(app.app.router.state.location.pathname).toBe('/probe');
    expect((screen.getByRole<HTMLInputElement>('textbox', { name: 'Диск: Warning' })).value).toBe('75');
    void app.app.router.navigate({ to: '/elsewhere' });
    fireEvent.click(await screen.findByRole('button', { name: 'Уйти без сохранения' }));
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/elsewhere'); });
  });

  it('a clean form (or one saved or discarded) leaves without a question', async () => {
    const { app } = await open('rules');
    type(await screen.findByRole('textbox', { name: 'Диск: Warning' }), '75');
    fireEvent.click(screen.getByRole('button', { name: 'Отменить изменения' }));
    expect((screen.getByRole<HTMLInputElement>('textbox', { name: 'Диск: Warning' })).value).toBe('80');
    await app.app.router.navigate({ to: '/elsewhere' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(app.app.router.state.location.pathname).toBe('/elsewhere');
  });

  it('an unknown outcome says it may be saved, keeps the edit and reads the data again', async () => {
    const { source } = await open('rules');
    const get = vi.spyOn(source, 'getRules');
    vi.spyOn(source, 'putRules').mockRejectedValue(new Error('network'));
    type(await screen.findByRole('textbox', { name: 'Диск: Warning' }), '75');
    const before = get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Возможно, уже сохранено');
    await waitFor(() => { expect(get.mock.calls.length).toBeGreaterThan(before); });
    expect((screen.getByRole<HTMLInputElement>('textbox', { name: 'Диск: Warning' })).value).toBe('75');
  });

  it('T-462: the re-read after an unknown outcome does not lock the form; an edit made during it survives the late read and saves', async () => {
    const { source } = await open('rules');
    const realPut = source.putRules.bind(source);
    // the PUT is applied and its answer is lost: the re-read brings 75 as the saved value
    const put = vi.spyOn(source, 'putRules').mockImplementationOnce(async (body) => { await realPut(body); throw new Error('network'); });
    const disk = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Диск: Warning' });
    type(disk, '75');
    const gate = held();
    const get = source.getRules.bind(source);
    vi.spyOn(source, 'getRules').mockImplementation((signal) => gate.pass(get(signal)));
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
      await screen.findByText('Возможно, уже сохранено');
      await waitFor(() => { expect(gate.asked()).toBeGreaterThan(0); });
      // the read is still under way: nothing is busy or disabled
      expect(screen.queryByRole('button', { name: 'Сохраняем…' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Сохранить' }).getAttribute('aria-busy')).toBeNull();
      expect(disk.disabled).toBe(false);
      type(disk, '76');
    } finally {
      await gate.release();
    }
    await waitFor(() => { expect(gate.answered()).toBeGreaterThan(0); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    // the late read moved only the saved values under the draft: the edit stays, and against the saved 75 it is still unsaved
    expect(disk.value).toBe('76');
    expect(screen.getByText('Есть несохранённые изменения')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Сохранено.');
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[1]?.[0].defaults.thresholds.node?.['disk']).toEqual({ warning: 76, critical: 95 });
  });

  it('T-462 review: a retry that succeeds while the re-read is still under way is not overwritten by that older read', async () => {
    const { source } = await open('rules');
    // the first PUT never reaches the server; the retry does
    const put = vi.spyOn(source, 'putRules').mockRejectedValueOnce(new Error('network'));
    const disk = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Диск: Warning' });
    type(disk, '75');
    const gate = held();
    const get = source.getRules.bind(source);
    // the re-read answers with what the server held when it started (80), but only when let go
    vi.spyOn(source, 'getRules').mockImplementation((signal) => gate.pass(get(signal)));
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
      await screen.findByText('Возможно, уже сохранено');
      await waitFor(() => { expect(gate.asked()).toBeGreaterThan(0); });
      fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
      await screen.findByText('Сохранено.');
    } finally {
      await gate.release();
    }
    await waitFor(() => { expect(gate.answered()).toBeGreaterThan(0); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(put).toHaveBeenCalledTimes(2);
    // the saved 75 stays saved: the form is clean on it, not back on the 80 of the older read
    expect(disk.value).toBe('75');
    expect(screen.queryByText('Есть несохранённые изменения')).toBeNull();
    expect(screen.getByRole('button', { name: 'Сохранить' }).hasAttribute('disabled')).toBe(true);
  });

  it('a refusal (403) says it is not allowed', async () => {
    const { source } = await open('rules');
    vi.spyOn(source, 'putRules').mockRejectedValue(new ApiError({ code: 'forbidden', status: 403, message: 'no' }));
    type(await screen.findByRole('textbox', { name: 'Диск: Warning' }), '75');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('У вас нет права менять эти настройки.');
  });

  it('error with a retry that recovers', async () => {
    let failing = true;
    await open('rules', ADMIN, (s) => ({ ...s, getRules: (sig) => (failing ? Promise.reject(new Error('boom')) : s.getRules(sig)) }));
    const alert = await screen.findByRole('alert', {}, { timeout: 4000 });
    expect(alert.textContent).toContain('Не удалось загрузить данные');
    failing = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Повторить' }));
    await screen.findByRole('textbox', { name: 'Диск: Warning' });
  });

  it('an engineer may edit rules; a viewer sees them without a way to change; a limited scope is read-only', async () => {
    await open('rules', { role: 'engineer' });
    expect((await screen.findByRole('textbox', { name: 'Диск: Warning' })).hasAttribute('disabled')).toBe(false);
    cleanup();
    await open('rules', { role: 'viewer' });
    const disk = await screen.findByRole('textbox', { name: 'Диск: Warning' });
    expect(disk.hasAttribute('disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    cleanup();
    await open('rules', { role: 'admin', unrestrictedScope: false });
    const limited = await screen.findByRole('textbox', { name: 'Диск: Warning' });
    expect(limited.hasAttribute('disabled')).toBe(true);
  });

  it('English', async () => {
    await open('rules', { role: 'admin', locale: 'en' });
    await screen.findByRole('heading', { name: 'Alert rules', level: 1 });
    type(await screen.findByRole('textbox', { name: 'Disk: Warning' }), '150');
    expect(screen.getByText('From 0 to 100')).toBeTruthy();
  });

  it('a limited viewer sees effective values for the selected environment without opening company settings', async () => {
    const id = '0190a5b0-0000-7000-8000-000000000011';
    const { app } = await open('rules', { role: 'viewer', unrestrictedScope: false, environments: [{ id, name: 'Staging', key: 'staging' }] }, (s) => ({
      ...s,
      getRules: async (signal) => ({
        ...await s.getRules(signal),
        overrides: [{ env_id: id, rules: { thresholds: { node: { disk: { warning: 42, critical: 66 } } } } }],
      }),
    }));
    expect((await screen.findByRole<HTMLInputElement>('textbox', { name: 'Диск: Warning' })).value).toBe('42');
    expect(screen.getByText(/Действующие правила для окружения «Staging»/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    const routes = app.app.registry.routes.filter((route) => route.id.startsWith('alerting.'));
    expect(routes.find((r) => r.id === 'alerting.rules')?.access).toEqual({ kind: 'role', minRole: 'viewer' });
    for (const route of routes.filter((r) => r.id !== 'alerting.rules')) expect(route.access).toMatchObject({ unrestrictedScope: true });
  });

  it('the feature adds its routes and navigation', async () => {
    const { app } = await open('rules');
    for (const path of ['/settings/alert-rules', '/settings/notifications', '/settings/templates', '/settings/integrations']) {
      expect(app.app.registry.routes.some((r) => r.path === path)).toBe(true);
    }
  });
});

describe('G3 notifications', () => {
  it('channels, the routing matrix and the digest', async () => {
    await open('notifications');
    await screen.findByRole('list', { name: 'Каналы' });
    expect(screen.getAllByRole('listitem').length).toBeGreaterThanOrEqual(5);
    const matrix = await screen.findByRole('table', { name: 'Какое событие в какой канал отправляется' });
    expect(within(matrix).getAllByRole('row')).toHaveLength(6);
    expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Critical в канал Push' })).checked).toBe(true);
    expect((screen.getByRole<HTMLInputElement>('checkbox', { name: 'Warning в канал Push' })).checked).toBe(false);
    expect((await screen.findByRole<HTMLInputElement>('textbox', { name: 'Время (ЧЧ:ММ)' })).value).toBe('09:00');
  });

  it('routes: change, leave guard, save keeps the rows of channels it does not list', async () => {
    const { source, app } = await open('notifications');
    const put = vi.spyOn(source, 'putRoutes');
    const cell = await screen.findByRole('checkbox', { name: 'Warning в канал Push' });
    fireEvent.click(cell);
    expect((cell as HTMLInputElement).checked).toBe(true);
    void app.app.router.navigate({ to: '/elsewhere' });
    await screen.findByRole('alertdialog', { name: 'Уйти без сохранения?' });
    fireEvent.click(screen.getByRole('button', { name: 'Остаться' }));
    const bars = screen.getAllByRole('button', { name: 'Сохранить' });
    const enabled = bars.filter((b) => !b.hasAttribute('disabled'));
    expect(enabled).toHaveLength(1);
    fireEvent.click(enabled[0] as HTMLElement);
    await waitFor(() => { expect(put).toHaveBeenCalledTimes(1); });
    const sent = put.mock.calls[0]?.[0] ?? [];
    expect(sent.some((r) => r.event === 'warning' && r.channelId.endsWith('3'))).toBe(true);
    expect(sent).toHaveLength(9);
  });

  it('critical routed nowhere is a problem banner', async () => {
    await open('notifications');
    for (const name of ['Critical в канал Telegram alerts', 'Critical в канал Telegram critical', 'Critical в канал Push']) {
      fireEvent.click(await screen.findByRole('checkbox', { name }));
    }
    expect(screen.getByText('Critical сейчас никуда не отправляется')).toBeTruthy();
  });

  it('digest: a bad time or zone blocks saving; a good one saves', async () => {
    const { source } = await open('notifications');
    const put = vi.spyOn(source, 'putDigest');
    const time = await screen.findByRole('textbox', { name: 'Время (ЧЧ:ММ)' });
    type(time, '25:99');
    expect(screen.getByText(/Время в формате ЧЧ:ММ/)).toBeTruthy();
    type(screen.getByRole('textbox', { name: 'Часовой пояс' }), 'Mars/Olympus');
    expect(screen.getByText(/Неизвестный часовой пояс/)).toBeTruthy();
    const save = screen.getAllByRole('button', { name: 'Сохранить' }).find((b) => b.getAttribute('aria-describedby') !== null) as HTMLElement;
    expect(save.hasAttribute('disabled')).toBe(true);
    type(time, '08:30');
    type(screen.getByRole('textbox', { name: 'Часовой пояс' }), 'Europe/Moscow');
    const ok = screen.getAllByRole('button', { name: 'Сохранить' }).filter((b) => !b.hasAttribute('disabled'));
    fireEvent.click(ok[0] as HTMLElement);
    await waitFor(() => { expect(put).toHaveBeenCalledWith({ enabled: true, time: '08:30', timezone: 'Europe/Moscow', sections: ['services', 'infrastructure', 'ssl', 'alerts'] }); });
  });

  it('test alert: the result is said in words; a viewer has no test button', async () => {
    const { source } = await open('notifications');
    vi.spyOn(source, 'testChannel').mockResolvedValue({ ok: false, error: null });
    fireEvent.click(await screen.findByRole('button', { name: 'Отправить тестовый алерт в канал Email' }));
    await screen.findByText('Тестовый алерт не доставлен: Email.');
    cleanup();
    await open('notifications', { role: 'viewer' });
    await screen.findByRole('list', { name: 'Каналы' });
    expect(screen.queryByRole('button', { name: /тестовый алерт/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
  });

  it('delivery numbers come from core and are read-only', async () => {
    await open('notifications');
    await screen.findByText('Макс. попыток');
    expect(screen.getByText('30 с')).toBeTruthy();
    expect(screen.getByText('240 с')).toBeTruthy();
    expect(screen.getByText('60 мин')).toBeTruthy();
  });
});

describe('N5 templates', () => {
  it('shows the template, the variables and a text preview', async () => {
    await open('templates');
    const body = await screen.findByRole('textbox', { name: 'Текст шаблона' });
    expect((body as HTMLTextAreaElement).value).toContain('{{service.name}}');
    const preview = await screen.findByRole('group', { name: 'Результат шаблона на примере данных' });
    // the message as the recipient sees it: the characters, not the escaped source; the Telegram bubble has its buttons
    expect(preview.querySelector('.al-msg')?.textContent).toContain('gateway: /push-api/health - HTTP 503 <upstream timeout>');
    expect(preview.textContent).not.toContain('&lt;');
    expect(within(preview).getByText('Беру')).toBeTruthy();
  });

  it('the preview is text: injected markup never becomes an element', async () => {
    const { container } = (await open('templates')).app;
    const body = await screen.findByRole('textbox', { name: 'Текст шаблона' });
    type(body, '<b>{{check.error}}</b> {{service.name}}');
    const preview = await screen.findByRole('group', { name: 'Результат шаблона на примере данных' });
    await waitFor(() => { expect(preview.querySelector('.al-msg strong')?.textContent).toBe('HTTP 503 <upstream timeout>'); });
    expect(preview.querySelector('.al-msg')?.textContent).toBe('HTTP 503 <upstream timeout> gateway');
    // the value is text inside the bold element, never an element of its own
    expect(preview.querySelector('.al-msg strong')?.children).toHaveLength(0);
    expect(container.querySelector('script, img, iframe, .al-msg a')).toBeNull();
  });

  it('an injection-looking template is refused: no preview, errors in words, saving blocked', async () => {
    const { source } = await open('templates');
    const put = vi.spyOn(source, 'putTemplate');
    const body = await screen.findByRole('textbox', { name: 'Текст шаблона' });
    type(body, '<script>alert(1)</script>{{check.title}}');
    await screen.findByText('Шаблон нельзя показать');
    expect(screen.queryByRole('group', { name: 'Результат шаблона на примере данных' })).toBeNull();
    expect(body.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText(/Исправьте \d+ ошиб/)).toBeTruthy();
    expect(screen.getAllByText(/строка 1, столбец 1/).length).toBeGreaterThan(0);
    const save = screen.getByRole('button', { name: 'Сохранить' });
    expect(save.hasAttribute('disabled')).toBe(true);
    fireEvent.click(save);
    expect(put).not.toHaveBeenCalled();
    expect(document.querySelector('script:not([type]):not([src])')).toBeNull();
  });

  it('`{{` tricks and an unknown variable are errors, an over-long body is refused', async () => {
    await open('templates');
    const body = await screen.findByRole('textbox', { name: 'Текст шаблона' });
    type(body, '{{constructor}} {{__proto__}} {{{{x');
    await screen.findByText('Шаблон нельзя показать');
    type(body, 'a'.repeat(4001));
    expect(screen.getByText(/Шаблон слишком длинный/)).toBeTruthy();
    expect(screen.getByText('Длиннее допустимого на 1 зн.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Сохранить' }).hasAttribute('disabled')).toBe(true);
    type(body, '');
    expect(screen.getByText('Шаблон не может быть пустым')).toBeTruthy();
  });

  it('a variable chip inserts at the caret; saving sends the body; the guard asks before leaving a draft', async () => {
    const { source, app } = await open('templates');
    const put = vi.spyOn(source, 'putTemplate');
    const body = (await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Текст шаблона' }));
    type(body, 'Hi ');
    body.setSelectionRange(3, 3);
    fireEvent.click(screen.getByRole('button', { name: 'Вставить переменную cause' }));
    expect(body.value).toBe('Hi {{cause}}');
    void app.app.router.navigate({ to: '/elsewhere' });
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: 'Остаться' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Сохранено.');
    expect(put).toHaveBeenCalledWith('warning', 'telegram', 'Hi {{cause}}');
  });

  it('channels keep separate drafts; a viewer reads only', async () => {
    await open('templates');
    const body = await screen.findByRole('textbox', { name: 'Текст шаблона' });
    type(body, 'draft {{cause}}');
    fireEvent.click(screen.getByRole('radio', { name: 'Email' }));
    await waitFor(() => { expect((screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Текст шаблона' })).value).toContain('{{service.name}}'); });
    expect(screen.getByText(/изменён/)).toBeTruthy();
    cleanup();
    await open('templates', { role: 'viewer' });
    const ro = await screen.findByRole('textbox', { name: 'Текст шаблона' });
    expect(ro.hasAttribute('readonly')).toBe(true);
    expect(screen.queryByRole('button', { name: /Вставить переменную/ })).toBeNull();
  });

  it('English', async () => {
    await open('templates', { role: 'admin', locale: 'en' });
    await screen.findByRole('heading', { name: 'Message templates', level: 1 });
    type(await screen.findByRole('textbox', { name: 'Template text' }), '{{nope}}');
    await screen.findByText('The template cannot be shown');
  });
});

describe('G4 environments and integrations', () => {
  it('links to environments instead of repeating them', async () => {
    const { app } = await open('integrations');
    await screen.findByRole('list', { name: 'Интеграции' });
    fireEvent.click(screen.getByRole('button', { name: 'Окружения' }));
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/settings/environments'); });
  });

  it('integrations not served yet (404, Q-122): a quiet note, no retry, no error, no save bar (T-167)', async () => {
    const get = vi.fn<AlertingSource['getIntegrations']>().mockRejectedValue(new ApiError({ code: 'not_found', status: 404, message: 'no' }));
    await open('integrations', ADMIN, (s) => ({ ...s, getIntegrations: get }));
    await screen.findByText('Интеграции и срок хранения истории пока не настраиваются.');
    expect(get).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('list', { name: 'Интеграции' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    expect(screen.getByLabelText('Пример команды для CI').textContent).toContain('$DOZOR_CI_TOKEN');
  });

  it('shows the deploy example without a token, toggles and saves, and blocks a bad retention', async () => {
    const { source } = await open('integrations');
    const put = vi.spyOn(source, 'putIntegrations');
    const code = await screen.findByLabelText('Пример команды для CI');
    expect(code.textContent).toContain('$DOZOR_CI_TOKEN');
    fireEvent.click(await screen.findByRole('switch', { name: 'Включить: OpenTelemetry' }));
    const days = screen.getByRole('textbox', { name: 'Хранить историю алертов, дней' });
    type(days, '0');
    expect(screen.getByText(/^От 1 до 3\s?650$/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Сохранить' }).hasAttribute('disabled')).toBe(true);
    type(days, '60');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(put).toHaveBeenCalledTimes(1); });
    expect(put.mock.calls[0]?.[0].alertHistoryDays).toBe(60);
    expect(put.mock.calls[0]?.[0].items.find((i) => i.id === 'opentelemetry')?.enabled).toBe(true);
  });
});


const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const saveButton = (): HTMLElement => screen.getAllByRole('button', { name: /^Сохран/ })[0] as HTMLElement;

describe('a save that is still running when the user moves on', () => {
  it('N5: it lands on its own pair; the draft of another pair and text typed meanwhile are kept', async () => {
    const { source } = await open('templates');
    const gate = deferred<Awaited<ReturnType<AlertingSource['putTemplate']>>>();
    const put = vi.spyOn(source, 'putTemplate').mockReturnValueOnce(gate.promise);
    const body = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Текст шаблона' });
    type(body, 'first {{cause}}');
    fireEvent.click(saveButton());
    await waitFor(() => { expect(put).toHaveBeenCalledWith('warning', 'telegram', 'first {{cause}}'); });
    // while it is pending: type more in the same pair, then switch to Email and type there
    type(screen.getByRole('textbox', { name: 'Текст шаблона' }), 'first {{cause}} more');
    fireEvent.click(screen.getByRole('radio', { name: 'Email' }));
    await waitFor(() => { expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Текст шаблона' }).value).toContain('{{service.name}}'); });
    type(screen.getByRole('textbox', { name: 'Текст шаблона' }), 'email draft');
    gate.resolve({ event: 'warning', channel: 'telegram', body: 'first {{cause}}', updated_at: '2026-12-03T00:00:00Z' });
    // the notice belongs to Telegram, the pair that was saved
    fireEvent.click(screen.getByRole('radio', { name: 'Telegram' }));
    await screen.findByText('Сохранено.');
    // Telegram keeps the text typed after the send (still a draft), not the sent one
    await waitFor(() => { expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Текст шаблона' }).value).toBe('first {{cause}} more'); });
    // Email is untouched by the answer
    fireEvent.click(screen.getByRole('radio', { name: 'Email' }));
    await waitFor(() => { expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Текст шаблона' }).value).toBe('email draft'); });
  });

  it('N5: the unknown-outcome banner stays on its own pair', async () => {
    const { source } = await open('templates');
    const gate = deferred<never>();
    vi.spyOn(source, 'putTemplate').mockReturnValueOnce(gate.promise);
    type(await screen.findByRole('textbox', { name: 'Текст шаблона' }), 'x {{cause}}');
    fireEvent.click(saveButton());
    fireEvent.click(screen.getByRole('radio', { name: 'Push' }));
    await waitFor(() => { expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Push' }).checked).toBe(true); });
    gate.reject(new Error('network'));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('Возможно, уже сохранено')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Telegram' }));
    await screen.findByText('Возможно, уже сохранено');
  });

  it('T-462 N5: the re-read after an unknown outcome does not keep the save busy; text typed during it survives the late read', async () => {
    const { source } = await open('templates');
    const realPut = source.putTemplate.bind(source);
    // the PUT is applied and its answer is lost: the re-read brings the sent text as the saved one
    const put = vi.spyOn(source, 'putTemplate').mockImplementationOnce(async (event, channel, text) => { await realPut(event, channel, text); throw new Error('network'); });
    const body = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Текст шаблона' });
    type(body, 'first {{cause}}');
    const reads = held();
    const get = source.getTemplate.bind(source);
    vi.spyOn(source, 'getTemplate').mockImplementation((event, channel, signal) => reads.pass(get(event, channel, signal)));
    try {
      fireEvent.click(saveButton());
      await screen.findByText('Возможно, уже сохранено');
      await waitFor(() => { expect(reads.asked()).toBeGreaterThan(0); });
      expect(screen.queryByRole('button', { name: 'Сохраняем…' })).toBeNull();
      expect(saveButton().getAttribute('aria-busy')).toBeNull();
      type(body, 'second {{cause}}');
    } finally {
      await reads.release();
    }
    await waitFor(() => { expect(reads.answered()).toBeGreaterThan(0); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(body.value).toBe('second {{cause}}');
    fireEvent.click(saveButton());
    await screen.findByText('Сохранено.');
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[1]).toEqual(['warning', 'telegram', 'second {{cause}}']);
  });

  it('T-462 review N5: a retry that succeeds while the re-read is still under way is not overwritten by that older read', async () => {
    const { source } = await open('templates');
    // the first PUT never reaches the server; the retry does
    const put = vi.spyOn(source, 'putTemplate').mockRejectedValueOnce(new Error('network'));
    const body = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Текст шаблона' });
    const before = body.value;
    type(body, 'retried {{cause}}');
    const reads = held();
    const get = source.getTemplate.bind(source);
    vi.spyOn(source, 'getTemplate').mockImplementation((event, channel, signal) => reads.pass(get(event, channel, signal)));
    try {
      fireEvent.click(saveButton());
      await screen.findByText('Возможно, уже сохранено');
      await waitFor(() => { expect(reads.asked()).toBeGreaterThan(0); });
      fireEvent.click(saveButton());
      await screen.findByText('Сохранено.');
    } finally {
      await reads.release();
    }
    await waitFor(() => { expect(reads.answered()).toBeGreaterThan(0); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(put).toHaveBeenCalledTimes(2);
    // the saved text stays saved (no draft left), not the text the older read brought
    expect(body.value).toBe('retried {{cause}}');
    expect(body.value).not.toBe(before);
    expect(screen.queryByRole('button', { name: 'Отменить изменения' })?.hasAttribute('disabled') ?? true).toBe(true);
  });
});

describe('G3 partial failure and unknown outcomes', () => {
  it('routes refused while the digest saves: each says its own, the routes stay a draft', async () => {
    const { source, app } = await open('notifications');
    vi.spyOn(source, 'putRoutes').mockRejectedValue(new ApiError({ code: 'unknown_code', status: 422, message: 'no' }));
    const put = vi.spyOn(source, 'putDigest');
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Warning в канал Push' }));
    type(screen.getByRole('textbox', { name: 'Время (ЧЧ:ММ)' }), '08:30');
    for (const b of screen.getAllByRole('button', { name: 'Сохранить' }).filter((x) => !x.hasAttribute('disabled'))) fireEvent.click(b);
    await screen.findByText('Не удалось сохранить');
    await waitFor(() => { expect(put).toHaveBeenCalledTimes(1); });
    await screen.findByText('Сохранено.');
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Warning в канал Push' }).checked).toBe(true);
    void app.app.router.navigate({ to: '/elsewhere' });
    await screen.findByRole('alertdialog', { name: 'Уйти без сохранения?' });
  });

  it.each([
    ['routes', 'putRoutes', async () => { fireEvent.click(await screen.findByRole('checkbox', { name: 'Warning в канал Push' })); }, 'getRoutes'],
    ['digest', 'putDigest', async () => { type(await screen.findByRole('textbox', { name: 'Время (ЧЧ:ММ)' }), '08:30'); }, 'getDigest'],
  ] as const)('%s: no answer says it may be saved, keeps the edit and reads again', async (_n, putName, edit, getName) => {
    const { source } = await open('notifications');
    const get = vi.spyOn(source, getName);
    vi.spyOn(source, putName).mockRejectedValue(new Error('network'));
    await edit();
    const before = get.mock.calls.length;
    fireEvent.click(screen.getAllByRole('button', { name: 'Сохранить' }).filter((x) => !x.hasAttribute('disabled'))[0] as HTMLElement);
    await screen.findByText('Возможно, уже сохранено');
    await waitFor(() => { expect(get.mock.calls.length).toBeGreaterThan(before); });
    expect(screen.getAllByRole('button', { name: 'Сохранить' }).some((x) => !x.hasAttribute('disabled'))).toBe(true);
  });

  it('integrations: no answer says it may be saved and keeps the edit', async () => {
    const { source } = await open('integrations');
    const get = vi.spyOn(source, 'getIntegrations');
    vi.spyOn(source, 'putIntegrations').mockRejectedValue(new Error('network'));
    fireEvent.click(await screen.findByRole('switch', { name: 'Включить: GitHub' }));
    const before = get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Возможно, уже сохранено');
    await waitFor(() => { expect(get.mock.calls.length).toBeGreaterThan(before); });
    expect(screen.getByRole('switch', { name: 'Включить: GitHub' }).getAttribute('aria-checked')).toBe('true');
  });

  it('routes keep the rows of an event this client does not know', async () => {
    const { source } = await open('notifications', ADMIN, (s) => ({
      ...s,
      getRoutes: (sig) => s.getRoutes(sig).then((r) => [...r, { event: 'newevent', channelId: r[0]?.channelId ?? '' }]),
    }));
    const put = vi.spyOn(source, 'putRoutes');
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Warning в канал Push' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Сохранить' }).filter((x) => !x.hasAttribute('disabled'))[0] as HTMLElement);
    await waitFor(() => { expect(put).toHaveBeenCalledTimes(1); });
    expect(put.mock.calls[0]?.[0].some((r) => r.event === 'newevent')).toBe(true);
  });

  it('a test alert refused with 403 or 4xx is not reported as unknown', async () => {
    const { source } = await open('notifications');
    const test = vi.spyOn(source, 'testChannel').mockRejectedValueOnce(new ApiError({ code: 'forbidden', status: 403, message: 'no' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Отправить тестовый алерт в канал Email' }));
    await screen.findByText('Нет права отправлять тестовый алерт: Email.');
    test.mockRejectedValueOnce(new ApiError({ code: 'unknown_code', status: 422, message: 'no' }));
    fireEvent.click(screen.getByRole('button', { name: 'Отправить тестовый алерт в канал Email' }));
    await screen.findByText('Сервер отклонил тестовый алерт: Email.');
  });
});

describe('G2 newer server', () => {
  it('unknown check kinds are not sent, the screen says so, and saving still works', async () => {
    const { parseRules } = await import('./contract');
    const { fakeRules } = await import('./fake');
    const base = fakeRules();
    const withKind = parseRules({ ...base, defaults: { ...base.defaults, thresholds: { ...base.defaults.thresholds, quantum: { qubits: { warning: 1, critical: 2 } } } } });
    if (withKind === null) throw new Error('fixture');
    const { source } = await open('rules', ADMIN, (s) => ({ ...s, getRules: () => Promise.resolve(withKind) }));
    const put = vi.spyOn(source, 'putRules').mockResolvedValue(withKind);
    await screen.findByText(/1 тип проверки неизвестен/);
    type(screen.getByRole('textbox', { name: 'Диск: Warning' }), '75');
    expect(screen.getByRole('button', { name: 'Сохранить' }).hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(put).toHaveBeenCalledTimes(1); });
    expect(Object.keys(put.mock.calls[0]?.[0].defaults.thresholds ?? {}).sort()).toEqual(['http', 'kafka', 'node', 'rabbitmq', 'ssl']);
  });

  it('a saved level without a warning (null) stays valid untouched; an edited row without a warning is refused', async () => {
    const { parseRules } = await import('./contract');
    const { fakeRules } = await import('./fake');
    const base = fakeRules();
    const odd = parseRules({ ...base, defaults: { ...base.defaults, thresholds: { ...base.defaults.thresholds, node: { ...base.defaults.thresholds.node, cpu: { warning: null, critical: 5 } } } } });
    if (odd === null) throw new Error('fixture');
    await open('rules', ADMIN, (s) => ({ ...s, getRules: () => Promise.resolve(odd) }));
    const cpu = await screen.findByRole('textbox', { name: 'CPU: Warning' });
    expect((cpu as HTMLInputElement).value).toBe('');
    expect(screen.queryByText('Укажите значение')).toBeNull();
    type(screen.getByRole('textbox', { name: 'Диск: Warning' }), '75');
    expect(screen.getByRole('button', { name: 'Сохранить' }).hasAttribute('disabled')).toBe(false);
    type(screen.getByRole('textbox', { name: 'CPU: Critical' }), '7');
    expect(screen.getByText('Укажите значение')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Сохранить' }).hasAttribute('disabled')).toBe(true);
  });
});

describe('N5 notice and nesting', () => {
  it('the "Сохранено." notice belongs to its pair', async () => {
    await open('templates');
    type(await screen.findByRole('textbox', { name: 'Текст шаблона' }), 'x {{cause}}');
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await screen.findByText('Сохранено.');
    fireEvent.click(screen.getByRole('radio', { name: 'Email' }));
    await waitFor(() => { expect(screen.queryByText('Сохранено.')).toBeNull(); });
    fireEvent.click(screen.getByRole('radio', { name: 'Telegram' }));
    await screen.findByText('Сохранено.');
  });

  it('an email with a list inside a paragraph renders without DOM nesting warnings', async () => {
    const spy = vi.spyOn(console, 'error');
    await open('templates');
    fireEvent.click(await screen.findByRole('radio', { name: 'Email' }));
    await waitFor(() => { expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Текст шаблона' }).value).toContain('service.name'); });
    type(screen.getByRole('textbox', { name: 'Текст шаблона' }), '<p>Hi<ul><li>{{service.name}}</li></ul></p>');
    await waitFor(() => { expect(document.querySelector('.al-msg li')?.textContent).toBe('gateway'); });
    expect(spy.mock.calls.filter((c) => String(c[0]).includes('cannot be a descendant') || String(c[0]).includes('validateDOMNesting'))).toEqual([]);
  });
});
