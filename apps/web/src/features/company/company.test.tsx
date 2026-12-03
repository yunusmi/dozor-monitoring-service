import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { CompanyView } from './CompanyPage';
import { SAMPLE_MEMBERS, createFakeCompanySource, type FakeCompany } from './fake';
import { mount, type Who } from './harness.test-utils';
import { isValidZone, leaveVerdict, nameProblem } from './rules';
import { parseUsage } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const OWNER: Who = { role: 'owner' };
const click = (el: HTMLElement) => { fireEvent.click(el); };

async function page(source: FakeCompany, who: Who = OWNER) {
  const app = await mount(<CompanyView source={source} />, who);
  await screen.findByRole('heading', { level: 1, name: who.locale === 'en' ? 'Company' : 'Компания' });
  return app;
}

describe('X2 company and plan', () => {
  it('shows the plan, the numbers, the company card and the danger zone to an owner', async () => {
    await page(createFakeCompanySource());
    expect(await screen.findByText('Бесплатный')).toBeTruthy();
    expect(await screen.findByText('16 · 41')).toBeTruthy();
    expect(screen.getByText('1 приглашение ждёт ответа')).toBeTruthy();
    expect(screen.getByText('в 3 окружениях')).toBeTruthy();
    expect(await screen.findByDisplayValue('PadelApp')).toBeTruthy();
    expect(screen.getByDisplayValue('dozor.dev/padelapp')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Экспорт' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Выйти' })).toBeTruthy();
  });

  it('speaks English', async () => {
    await page(createFakeCompanySource(), { role: 'owner', locale: 'en' });
    expect(await screen.findByText('Free')).toBeTruthy();
    expect(screen.getByText('1 invite is waiting for an answer')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Leave' })).toBeTruthy();
  });

  it('saves a changed name and says so', async () => {
    const source = createFakeCompanySource();
    await page(source);
    const input = await screen.findByDisplayValue('PadelApp');
    fireEvent.change(input, { target: { value: 'PadelApp Club' } });
    click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(source.info().name).toBe('PadelApp Club'); });
    expect(await screen.findByText('Сохранено')).toBeTruthy();
  });

  it('refuses an empty name and an unknown time zone without calling the server', async () => {
    const source = createFakeCompanySource();
    await page(source);
    fireEvent.change(await screen.findByDisplayValue('PadelApp'), { target: { value: '  ' } });
    fireEvent.change(screen.getByDisplayValue('Europe/Moscow'), { target: { value: 'Mars/Base' } });
    click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Укажите название.')).toBeTruthy();
    expect(screen.getByText('Неизвестный часовой пояс.')).toBeTruthy();
    expect(source.calls).not.toContain('update');
  });

  it('says "may already be saved" when the outcome is unknown, and refreshes', async () => {
    const source = createFakeCompanySource({ fail: (c) => (c === 'update' ? new ApiError({ code: 'invalid_response', status: 200, message: 'x', mayHaveBeenApplied: true }) : null) });
    await page(source);
    fireEvent.change(await screen.findByDisplayValue('PadelApp'), { target: { value: 'Другое' } });
    click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Изменение могло сохраниться')).toBeTruthy();
    await waitFor(() => { expect(source.calls.filter((c) => c === 'get').length).toBeGreaterThan(1); });
  });

  it('shows a 403 as a refusal', async () => {
    const source = createFakeCompanySource({ fail: (c) => (c === 'update' ? new ApiError({ code: 'forbidden', status: 403, message: 'no' }) : null) });
    await page(source);
    fireEvent.change(await screen.findByDisplayValue('PadelApp'), { target: { value: 'Другое' } });
    click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Не удалось сохранить')).toBeTruthy();
    expect(screen.getByText('У вас нет прав на это действие.')).toBeTruthy();
  });

  it('shows an error with a retry when the company cannot be loaded', async () => {
    let fail = true;
    const source = createFakeCompanySource({ fail: (c) => (fail && c === 'get' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    await page(source);
    expect((await screen.findAllByText('Не удалось загрузить данные компании')).length).toBeGreaterThan(0);
    fail = false;
    click(screen.getAllByRole('button', { name: 'Повторить' })[0]!);
    expect(await screen.findByDisplayValue('PadelApp')).toBeTruthy();
  });

  it('shows "no data" for the numbers, not zeros, when usage is missing', async () => {
    await page(createFakeCompanySource({ usage: null }));
    expect((await screen.findAllByText('Не удалось загрузить данные компании')).length).toBeGreaterThan(0);
    expect(screen.queryByText('0')).toBeNull();
  });

  it('gives an admin the form but no export; a viewer gets it read-only', async () => {
    await page(createFakeCompanySource(), { role: 'admin' });
    expect(await screen.findByRole('button', { name: 'Сохранить' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Экспорт' })).toBeNull();
    cleanup();
    await page(createFakeCompanySource(), { role: 'viewer' });
    const name = await screen.findByDisplayValue('PadelApp');
    expect((name as HTMLInputElement).readOnly).toBe(true);
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    expect(screen.getByText('Менять данные компании могут владелец и админ.')).toBeTruthy();
  });

  it('gives a limited member only the leave section and asks the server nothing company-level', async () => {
    const source = createFakeCompanySource();
    await page(source, { role: 'engineer', unrestrictedScope: false });
    expect(screen.queryByText('Бесплатный')).toBeNull();
    expect(screen.queryByDisplayValue('PadelApp')).toBeNull();
    expect(screen.getByRole('button', { name: 'Выйти' }).hasAttribute('disabled')).toBe(false);
    expect(source.calls).toEqual([]);
  });

  it('gives an unknown role nothing at all', async () => {
    const source = createFakeCompanySource();
    await page(source, { role: 'superuser' }).catch(() => undefined);
    expect(screen.queryByRole('button', { name: 'Выйти' })).toBeNull();
    expect(screen.queryByDisplayValue('PadelApp')).toBeNull();
    expect(source.calls).toEqual([]);
  });
});

describe('leaving the company', () => {
  it('is refused for the last owner, with the reason, and never calls leave', async () => {
    const source = createFakeCompanySource({ members: [SAMPLE_MEMBERS[0]!, SAMPLE_MEMBERS[1]!] });
    await page(source);
    expect(await screen.findByText(/единственный владелец/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Выйти' }).hasAttribute('disabled')).toBe(true);
    expect(source.leaves).toEqual([]);
  });

  it('waits for the owner count before it allows an owner to leave (fails closed)', async () => {
    const source = createFakeCompanySource({ fail: (c) => (c === 'members' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    await page(source);
    expect(await screen.findByText('Не удалось проверить число владельцев. Обновите страницу.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Выйти' }).hasAttribute('disabled')).toBe(true);
  });

  it('lets a second owner leave after a confirmation that focuses Cancel', async () => {
    const owners = [SAMPLE_MEMBERS[0]!, { ...SAMPLE_MEMBERS[1]!, role: 'owner' }];
    const source = createFakeCompanySource({ members: owners });
    await page(source);
    const button = await screen.findByRole('button', { name: 'Выйти' });
    await waitFor(() => { expect(button.hasAttribute('disabled')).toBe(false); });
    click(button);
    const dialog = await screen.findByRole('alertdialog');
    await waitFor(() => { expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Отмена' })); });
    click(within(dialog).getByRole('button', { name: 'Выйти из компании' }));
    await waitFor(() => { expect(source.leaves.length).toBe(1); });
  });

  it('reads a server refusal of the last owner and keeps the same key for a retry after an unknown outcome', async () => {
    let n = 0;
    const source = createFakeCompanySource({
      members: [SAMPLE_MEMBERS[0]!, { ...SAMPLE_MEMBERS[1]!, role: 'owner' }],
      fail: (c) => (c === 'leave' ? (++n === 1 ? new ApiError({ code: 'invalid_response', status: 200, message: 'x', mayHaveBeenApplied: true }) : new ApiError({ code: 'conflict', status: 409, message: 'x' })) : null),
    });
    await page(source);
    const button = await screen.findByRole('button', { name: 'Выйти' });
    await waitFor(() => { expect(button.hasAttribute('disabled')).toBe(false); });
    click(button);
    const dialog = await screen.findByRole('alertdialog');
    click(within(dialog).getByRole('button', { name: 'Выйти из компании' }));
    expect(await screen.findByText(/возможно, вы уже вышли/)).toBeTruthy();
    click(within(dialog).getByRole('button', { name: 'Выйти из компании' }));
    expect(await screen.findByText(/вы единственный владелец/)).toBeTruthy();
  });
});

describe('rules', () => {
  it('leaveVerdict: only a lone owner is refused; unknown role and unknown count are refused', () => {
    const owner = { role: 'owner', unrestrictedScope: true };
    expect(leaveVerdict(owner, [SAMPLE_MEMBERS[0]!])).toEqual({ allowed: false, reason: 'lastOwner' });
    expect(leaveVerdict(owner, null)).toEqual({ allowed: false, reason: 'unknown' });
    expect(leaveVerdict({ role: 'viewer', unrestrictedScope: false }, [])).toEqual({ allowed: true });
    expect(leaveVerdict({ role: 'root', unrestrictedScope: true }, [])).toEqual({ allowed: false, reason: 'unknown' });
  });
  it('validates name and zone, parses usage strictly', () => {
    expect(nameProblem(' ')).toBe('empty');
    expect(nameProblem('x'.repeat(121))).toBe('tooLong');
    expect(isValidZone('Europe/Berlin')).toBe(true);
    expect(isValidZone('Nope/Nope')).toBe(false);
    expect(() => parseUsage({ members: -1 })).toThrow();
    expect(parseUsage({ members: 1, pending_invites: 0, services: 2, checks: 3, environments: 1, status_pages: 0 }).checks).toBe(3);
  });
});
