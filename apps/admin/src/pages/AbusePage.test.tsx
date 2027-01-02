import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeAdminApi, FAKE_ORG, FAKE_SIGNUPS } from '../api/fake';
import { AdminApiError, type AdminApi, type FlagTarget } from '../api/types';
import { open, signIn } from '../testing';

afterEach(() => {
  cleanup();
});

const SCANNER = FAKE_ORG.scanner;

async function openAbuse(api: AdminApi): Promise<void> {
  await signIn(api);
  open('Абузы и лимиты');
  await screen.findByRole('heading', { name: 'Абузы и лимиты', level: 1 });
}

const openTable = (): Promise<HTMLElement> => screen.findByRole('table', { name: 'Открытые флаги подозрений' });
const signupsTable = (): Promise<HTMLElement> => screen.findByRole('table', { name: 'Новые регистрации и их сигналы' });

describe('abuse and limits: reading', () => {
  it('shows company names and slugs for sign-ups and open flags', async () => {
    const org = { org_id: SCANNER, name: 'Example Workspace', slug: 'example' };
    const api = createFakeAdminApi({ signups: { items: [{ ...org, flags: [] }], next_cursor: null } });
    vi.spyOn(api, 'abuseFlags').mockResolvedValue({ items: [{ ...org, flag: 'port_scan', cleared_at: null }], truncated: false });
    await openAbuse(api);
    for (const table of [await signupsTable(), await openTable()]) {
      expect(within(table).getByText(org.name)).toBeTruthy();
      expect(within(table).getByText(org.slug)).toBeTruthy();
      expect(within(table).queryByText(SCANNER)).toBeNull();
    }
  });

  it('lists the open flags and the sign-ups with their computed signals and the thresholds', async () => {
    await openAbuse(createFakeAdminApi());
    const flags = await openTable();
    expect(within(flags).getAllByRole('row')).toHaveLength(3);
    expect(within(flags).getByText('подозрение: сканер')).toBeTruthy();
    const signups = await signupsTable();
    const scanner = within(signups).getByText(SCANNER).closest('tr');
    expect(scanner?.textContent).toContain('подозрение: много компаний с одного адреса');
    expect(scanner?.textContent).toContain('не считается');
    const quiet = within(signups).getByText(FAKE_ORG.company).closest('tr');
    expect(quiet?.textContent).toContain('нет');
    expect(quiet?.textContent).toContain('адрес не сохранён');
    expect(quiet?.textContent).not.toContain('подозрение');
    expect(screen.getByText('Пороги: 3 компаний с одного адреса за 30 дн · 100 проверок за первые 1 ч · 20 отказов целей.')).toBeTruthy();
    expect(within(signups).getByRole('columnheader', { name: 'Проверок за первые 1 ч' })).toBeTruthy();
  });

  it('a computed flag that is already open is shown as marked, not offered again', async () => {
    await openAbuse(createFakeAdminApi());
    const signups = await signupsTable();
    const scanner = within(signups).getByText(SCANNER).closest('tr');
    if (scanner === null) throw new Error('the sign-up of the scanner has no row');
    await waitFor(() => {
      expect(within(scanner).getByText('отмечено: сотни проверок сразу')).toBeTruthy();
    });
    expect(within(scanner).queryByRole('button', { name: new RegExp('сотни проверок') })).toBeNull();
    expect(within(scanner).getByRole('button', { name: `Отметить компанию ${SCANNER}: много компаний с одного адреса` })).toBeTruthy();
  });

  it('flags the server did not name are a warning only: no Mark action for the panel-made signals_invalid', async () => {
    const other = FAKE_ORG.potok;
    const row = (org_id: string, flags: unknown) => ({ org_id, created_at: '2026-12-24T09:00:00Z', address_known: true, companies_from_address: 1, checks_in_first_window: 1, refused_targets: null, flags });
    await openAbuse(
      createFakeAdminApi({
        openFlags: [],
        signups: { items: [row(SCANNER, ['port_scan', 'new_flag']), row(other, undefined)], next_cursor: null, thresholds: {} },
      }),
    );
    const signups = await signupsTable();
    const scanner = within(signups).getByText(SCANNER).closest('tr');
    const missing = within(signups).getByText(other).closest('tr');
    if (scanner === null || missing === null) throw new Error('rows missing');
    expect(scanner.textContent).toContain('подозрение: сигналы не прочитаны');
    expect(within(scanner).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([`Отметить компанию ${SCANNER}: сканер`]);
    expect(missing.textContent).toContain('подозрение: сигналы не прочитаны');
    expect(missing.textContent).not.toContain('нет');
    expect(within(missing).queryByRole('button')).toBeNull();
  });

  it('the server\'s own signals_invalid stays a flag that can be marked', async () => {
    const row = { org_id: SCANNER, created_at: '2026-12-24T09:00:00Z', address_known: true, companies_from_address: 1, checks_in_first_window: 1, refused_targets: null, flags: ['signals_invalid'] };
    await openAbuse(createFakeAdminApi({ openFlags: [], signups: { items: [row], next_cursor: null, thresholds: {} } }));
    await signupsTable();
    expect(screen.getByRole('button', { name: `Отметить компанию ${SCANNER}: сигналы не прочитаны` })).toBeTruthy();
  });

  it('no open flags and no sign-ups: quiet lines, no tables', async () => {
    await openAbuse(createFakeAdminApi({ openFlags: [], signups: { items: [], next_cursor: null, thresholds: {} } }));
    expect(await screen.findByText('Открытых флагов нет.')).toBeTruthy();
    expect(await screen.findByText('Новых регистраций нет.')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('says when the open flags are cut', async () => {
    const api = createFakeAdminApi();
    const inner = api.abuseFlags.bind(api);
    await openAbuse({
      ...api,
      abuseFlags: async (request) => {
        const answer = await inner(request);
        return typeof answer === 'object' && answer !== null ? { ...answer, truncated: true } : answer;
      },
    });
    expect(await screen.findByText('Показаны не все открытые флаги: список обрезан.')).toBeTruthy();
  });

  it('errors of each list are shown with a retry; an unreadable list is an error, not empty', async () => {
    await openAbuse({ ...createFakeAdminApi(), abuseFlags: () => Promise.resolve({ items: [] }), signups: () => Promise.reject(new AdminApiError('unavailable')) });
    expect(await screen.findByText('Ответ сервера не удалось прочитать. Данные не показаны.')).toBeTruthy();
    expect(await screen.findByText('Сервер не отвечает. Попробуйте ещё раз.')).toBeTruthy();
    expect(screen.queryByText('Открытых флагов нет.')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Повторить' })).toHaveLength(2);
  });

  it('loads limits only for the chosen company and never counts all checks as quota usage', async () => {
    const api = createFakeAdminApi();
    const read = vi.spyOn(api, 'limits');
    await openAbuse(api);
    await screen.findByRole('option', { name: /CompanyApp/ });
    expect(read).not.toHaveBeenCalled();
    const select = screen.getByRole('combobox', { name: 'Выберите компанию' });
    fireEvent.change(select, { target: { value: FAKE_ORG.company } });
    expect(await screen.findByText('Всего проверок в компании: 41')).toBeTruthy();
    expect(screen.getByText(/до 20 проверок.*300 с/)).toBeTruthy();
    expect(screen.getByText(/Статистика по неподтверждённым доменам недоступна/)).toBeTruthy();
    fireEvent.change(select, { target: { value: FAKE_ORG.kinetic } });
    expect(await screen.findByText('Всего проверок в компании: 480')).toBeTruthy();
    expect(screen.queryByText('Всего проверок в компании: 41')).toBeNull();
  });

  it('more sign-ups: "show more" follows next_cursor', async () => {
    const cursors: (string | null | undefined)[] = [];
    const page = FAKE_SIGNUPS as { items: object[]; thresholds: object };
    const next = '0b6f2c1e-1111-4a8e-9a51-0000000000aa';
    const api: AdminApi = {
      ...createFakeAdminApi(),
      signups: (_request, query) => {
        cursors.push(query.cursor);
        return Promise.resolve(
          query.cursor === null
            ? { ...page, next_cursor: FAKE_ORG.company }
            : { items: [{ org_id: next, created_at: '2026-12-20T00:00:00Z', address_known: false, companies_from_address: null, checks_in_first_window: 1, refused_targets: null, flags: [] }], next_cursor: null, thresholds: page.thresholds },
        );
      },
    };
    await openAbuse(api);
    await signupsTable();
    fireEvent.click(screen.getByRole('button', { name: 'Показать ещё' }));
    expect(await screen.findByText(next)).toBeTruthy();
    expect(cursors).toEqual([null, FAKE_ORG.company]);
  });
});

describe('abuse and limits: changes are confirmed first', () => {
  it('marking asks for confirmation; cancel sends nothing', async () => {
    const api = createFakeAdminApi();
    const set = vi.spyOn(api, 'setFlag');
    await openAbuse(api);
    await signupsTable();
    fireEvent.click(screen.getByRole('button', { name: `Отметить компанию ${SCANNER}: много компаний с одного адреса` }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Отметить компанию?' });
    expect(dialog.textContent).toContain('много компаний с одного адреса');
    expect(dialog.textContent).toContain(SCANNER);
    expect(dialog.textContent).toContain('Изменение записывается в журнал оператора на сервере.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(set).not.toHaveBeenCalled();
  });

  it('confirming opens the flag with PUT once and the lists are read again', async () => {
    const api = createFakeAdminApi();
    const calls: FlagTarget[] = [];
    const inner = api.setFlag.bind(api);
    const reads = vi.spyOn(api, 'abuseFlags');
    await openAbuse({ ...api, setFlag: (request, target) => { calls.push(target); return inner(request, target); } });
    await signupsTable();
    const before = reads.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: `Отметить компанию ${SCANNER}: много компаний с одного адреса` }));
    const dialog = await screen.findByRole('alertdialog');
    const confirm = within(dialog).getByRole('button', { name: 'Отметить' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(calls).toEqual([{ org: SCANNER, flag: 'many_companies_same_address' }]);
    await waitFor(() => {
      expect(reads.mock.calls.length).toBeGreaterThan(before);
    });
    const flags = await openTable();
    await waitFor(() => {
      expect(within(flags).getAllByRole('row')).toHaveLength(4);
    });
  });

  it('clearing asks for confirmation, then DELETE; the flag leaves the list', async () => {
    const api = createFakeAdminApi();
    const clear = vi.spyOn(api, 'clearFlag');
    await openAbuse(api);
    await openTable();
    fireEvent.click(screen.getByRole('button', { name: `Снять флаг «сканер» с компании ${SCANNER}` }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Снять флаг?' });
    expect(dialog.textContent).toContain('Другой оператор не сможет открыть его снова.');
    expect(clear).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Снять флаг' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clear.mock.calls[0]?.[1]).toEqual({ org: SCANNER, flag: 'port_scan' });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: `Снять флаг «сканер» с компании ${SCANNER}` })).toBeNull();
    });
  });

  it('a refused change keeps the dialog open with the reason; a new one starts clean', async () => {
    const api = createFakeAdminApi();
    await openAbuse({ ...api, setFlag: () => Promise.reject(new AdminApiError('invalid_state')) });
    await signupsTable();
    fireEvent.click(screen.getByRole('button', { name: `Отметить компанию ${SCANNER}: много компаний с одного адреса` }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отметить' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Этот флаг снял другой оператор: открыть его снова нельзя.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    fireEvent.click(screen.getByRole('button', { name: `Отметить компанию ${SCANNER}: много компаний с одного адреса` }));
    const again = await screen.findByRole('alertdialog');
    expect(within(again).queryByRole('alert')).toBeNull();
  });

  it('clear + 409 conflict (raced writes): "the state changed, lists read again, may repeat", and the lists are read again', async () => {
    for (const code of ['conflict', 'invalid_state'] as const) {
      const api = createFakeAdminApi();
      const reads = vi.spyOn(api, 'abuseFlags');
      await openAbuse({ ...api, clearFlag: () => Promise.reject(new AdminApiError(code)) });
      await openTable();
      const before = reads.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: `Снять флаг «сканер» с компании ${SCANNER}` }));
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Снять флаг' }));
      const alert = await within(dialog).findByRole('alert');
      expect(alert.textContent, code).toBe('Состояние флага успело измениться. Списки прочитаны заново: проверьте их и при необходимости повторите.');
      expect(alert.textContent).not.toContain('другой оператор');
      await waitFor(() => {
        expect(reads.mock.calls.length).toBeGreaterThan(before);
      });
      cleanup();
    }
  });

  it('set + 409 conflict is the neutral wording; only set + invalid_state says it is final', async () => {
    await openAbuse({ ...createFakeAdminApi(), setFlag: () => Promise.reject(new AdminApiError('conflict')) });
    await signupsTable();
    fireEvent.click(screen.getByRole('button', { name: `Отметить компанию ${SCANNER}: много компаний с одного адреса` }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отметить' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Состояние флага успело измениться. Списки прочитаны заново: проверьте их и при необходимости повторите.',
    );
  });

  it('while a change is in flight the dialog cannot be closed (Cancel, Escape) and no second request starts', async () => {
    const api = createFakeAdminApi();
    let release: (() => void) | undefined;
    const set = vi.fn(() => new Promise<unknown>((resolve) => { release = () => { resolve({}); }; }));
    await openAbuse({ ...api, setFlag: set });
    await signupsTable();
    const mark = (): void => {
      fireEvent.click(screen.getByRole('button', { name: `Отметить компанию ${SCANNER}: много компаний с одного адреса` }));
    };
    mark();
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отметить' }));
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Отмена' }).hasAttribute('disabled')).toBe(true);
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отметить' }));
    expect(set).toHaveBeenCalledTimes(1);
    release?.();
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('a change without an answer may have been applied: it says so and reads the lists again', async () => {
    const api = createFakeAdminApi();
    const reads = vi.spyOn(api, 'abuseFlags');
    await openAbuse({ ...api, clearFlag: () => Promise.reject(new AdminApiError('unavailable')) });
    await openTable();
    const before = reads.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: `Снять флаг «сканер» с компании ${SCANNER}` }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Снять флаг' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Сервер не подтвердил изменение. Оно могло примениться: списки обновлены.');
    await waitFor(() => {
      expect(reads.mock.calls.length).toBeGreaterThan(before);
    });
  });

  it('a change refused as unauthenticated ends the session', async () => {
    const api = createFakeAdminApi();
    await openAbuse({ ...api, clearFlag: () => Promise.reject(new AdminApiError('unauthenticated')) });
    await openTable();
    fireEvent.click(screen.getByRole('button', { name: `Снять флаг «сканер» с компании ${SCANNER}` }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Снять флаг' }));
    expect(await screen.findByText('Ключ не принят.')).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
  });
});
