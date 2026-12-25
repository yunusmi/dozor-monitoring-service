import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { FAKE_SNAPSHOT } from '../../app/session/fake';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { CompanyView } from './CompanyPage';
import { ME, SAMPLE_INFO, SAMPLE_MEMBERS, createFakeCompanySource, type FakeCompany } from './fake';
import { mount, type Who } from './harness.test-utils';
import { canEditCompany, canExport, canLeave, canRequireMfa, canTransferOwnership, canViewCompany, isValidZone, leaveVerdict, memberLabel, nameProblem, proofProblem, transferCandidates } from './rules';
import { createHttpCompanySource, parseUsage } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  vi.stubEnv('VITE_DOZOR_REGIONS', undefined);
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const OWNER: Who = { role: 'owner' };
const ACME = FAKE_SNAPSHOT.companies[0]!.id;
const click = (el: HTMLElement) => { fireEvent.click(el); };

async function page(source: FakeCompany, who: Who = OWNER) {
  const app = await mount(<CompanyView source={source} />, who);
  await screen.findByRole('heading', { level: 1, name: who.locale === 'en' ? 'Company' : 'Компания' });
  return app;
}

describe('X2 company and plan', () => {
  it('keeps the existing storage region read-only with multiple choices', async () => {
    vi.stubEnv('VITE_DOZOR_REGIONS', 'ru,eu');
    await page(createFakeCompanySource());
    const region = await screen.findByLabelText<HTMLInputElement>('Хранение данных');
    expect(region.readOnly).toBe(true);
    expect(region.value).toBe('ЕС (Франкфурт)');
  });

  it('shows the plan, the numbers, the company card and the danger zone to an owner', async () => {
    await page(createFakeCompanySource());
    expect(await screen.findByText('Бесплатный')).toBeTruthy();
    expect(await screen.findByText('16 · 41')).toBeTruthy();
    expect(screen.getByText('1 приглашение ждёт ответа')).toBeTruthy();
    expect(screen.getByText('в 3 окружениях')).toBeTruthy();
    expect(await screen.findByDisplayValue('PadelApp')).toBeTruthy();
    expect(screen.getByDisplayValue('app.dozor.run/padelapp')).toBeTruthy();
    expect(screen.queryByLabelText('Хранение данных')).toBeNull();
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

  it('shows an error with a retry, never zeros, when the usage cannot be read', async () => {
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

  it('turns an unknown role away at the route and asks the server nothing', async () => {
    const source = createFakeCompanySource();
    await page(source, { role: 'superuser' }).catch(() => undefined);
    expect(screen.queryByRole('button', { name: 'Выйти' })).toBeNull();
    expect(screen.queryByDisplayValue('PadelApp')).toBeNull();
    expect(source.calls).toEqual([]);
  });

  it('denies by itself what the route lets through: a viewer sees no export and no editable form', async () => {
    // the probe route admits any viewer, so this is the component's own decision, not the route's
    await page(createFakeCompanySource(), { role: 'viewer' });
    await screen.findByDisplayValue('PadelApp');
    expect(screen.queryByRole('link', { name: 'Экспорт' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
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

  it('keeps the same key for a retry after an unknown outcome, reads only a conflict as the last owner', async () => {
    let n = 0;
    const source = createFakeCompanySource({
      members: [SAMPLE_MEMBERS[0]!, { ...SAMPLE_MEMBERS[1]!, role: 'owner' }],
      fail: (c) => {
        if (c !== 'leave') return null;
        n += 1;
        if (n === 1) return new ApiError({ code: 'invalid_response', status: 200, message: 'x', mayHaveBeenApplied: true });
        if (n === 2) return new ApiError({ code: 'idempotency_conflict', status: 409, message: 'x' });
        return new ApiError({ code: 'conflict', status: 409, message: 'x' });
      },
    });
    await page(source);
    const button = await screen.findByRole('button', { name: 'Выйти' });
    await waitFor(() => { expect(button.hasAttribute('disabled')).toBe(false); });
    click(button);
    const dialog = await screen.findByRole('alertdialog');
    click(within(dialog).getByRole('button', { name: 'Выйти из компании' }));
    expect(await screen.findByText(/возможно, вы уже вышли/)).toBeTruthy();
    click(within(dialog).getByRole('button', { name: 'Выйти из компании' }));
    await waitFor(() => { expect(source.leaves.length).toBe(2); });
    // an idempotency conflict is a 409 too, but it is not "you are the last owner"
    expect(await screen.findByText(/возможно, вы уже вышли/)).toBeTruthy();
    expect(screen.queryByText(/вы единственный владелец/)).toBeNull();
    expect(source.leaves[0]).toBe(source.leaves[1]);
    // the idempotency conflict is a definite refusal: the next attempt gets a new key; a plain conflict is the last owner
    click(within(dialog).getByRole('button', { name: 'Выйти из компании' }));
    expect(await screen.findByText(/вы единственный владелец/)).toBeTruthy();
    expect(source.leaves[2]).not.toBe(source.leaves[1]);
  });

  it('on success loads the session again, drops the cache of the company and leaves the page', async () => {
    const source = createFakeCompanySource({ members: [SAMPLE_MEMBERS[0]!, { ...SAMPLE_MEMBERS[1]!, role: 'owner' }] });
    const app = await page(source);
    app.app.queryClient.setQueryData(['dozor', ACME, 'all', 'marker'], 1);
    const loads = app.fake.loads;
    app.fake.state.snapshot = { ...FAKE_SNAPSHOT, companies: [FAKE_SNAPSHOT.companies[1]!] };
    const button = await screen.findByRole('button', { name: 'Выйти' });
    await waitFor(() => { expect(button.hasAttribute('disabled')).toBe(false); });
    click(button);
    click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Выйти из компании' }));
    await waitFor(() => { expect(app.fake.loads).toBeGreaterThan(loads); });
    await waitFor(() => { expect(app.app.queryClient.getQueryData(['dozor', ACME, 'all', 'marker'])).toBeUndefined(); });
    await waitFor(() => { expect(app.app.router.state.location.pathname).not.toBe('/probe'); });
  });

  it('does not walk into the company when the reload still lists it: says so and stays', async () => {
    const source = createFakeCompanySource({ members: [SAMPLE_MEMBERS[0]!, { ...SAMPLE_MEMBERS[1]!, role: 'owner' }] });
    const app = await page(source);
    app.app.queryClient.setQueryData(['dozor', ACME, 'all', 'marker'], 1);
    const button = await screen.findByRole('button', { name: 'Выйти' });
    await waitFor(() => { expect(button.hasAttribute('disabled')).toBe(false); });
    click(button);
    click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Выйти из компании' }));
    expect(await screen.findByText(/компания всё ещё в вашем списке/)).toBeTruthy();
    expect(app.app.router.state.location.pathname).toBe('/probe');
    expect(app.app.queryClient.getQueryData(['dozor', ACME, 'all', 'marker'])).toBe(1);
  });

  it('takes the owner role from the member list, not from the session: an admin there may leave', async () => {
    // the session says owner, the list says this member is only an admin, and another one is the owner
    const source = createFakeCompanySource({ members: [{ ...SAMPLE_MEMBERS[0]!, role: 'admin' }, { ...SAMPLE_MEMBERS[1]!, role: 'owner' }] });
    await page(source);
    const button = await screen.findByRole('button', { name: 'Выйти' });
    await waitFor(() => { expect(button.hasAttribute('disabled')).toBe(false); });
  });

  it('refuses an owner the member list does not contain', async () => {
    await page(createFakeCompanySource({ members: [SAMPLE_MEMBERS[1]!] }));
    const button = await screen.findByRole('button', { name: 'Выйти' });
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Выйти' }).hasAttribute('disabled')).toBe(true); });
    expect(button.hasAttribute('disabled')).toBe(true);
  });
});

describe('rules', () => {
  it('leaveVerdict: only a lone owner is refused; unknown role and unknown count are refused', () => {
    const owner = { role: 'owner', unrestrictedScope: true };
    expect(leaveVerdict(owner, ME, [SAMPLE_MEMBERS[0]!])).toEqual({ allowed: false, reason: 'lastOwner' });
    expect(leaveVerdict(owner, ME, null)).toEqual({ allowed: false, reason: 'unknown' });
    expect(leaveVerdict(owner, 'someone-else', [SAMPLE_MEMBERS[0]!])).toEqual({ allowed: false, reason: 'unknown' });
    expect(leaveVerdict({ role: 'viewer', unrestrictedScope: false }, 'u-9', [])).toEqual({ allowed: true });
    expect(leaveVerdict({ role: 'root', unrestrictedScope: true }, ME, [])).toEqual({ allowed: false, reason: 'unknown' });
  });
  it('denies an unknown role everything the component offers', () => {
    const root = { role: 'root', unrestrictedScope: true };
    expect([canViewCompany(root), canEditCompany(root), canExport(root), canLeave(root)]).toEqual([false, false, false, false]);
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

describe('transferring the ownership (T-383)', () => {
  const ADMIN = SAMPLE_MEMBERS[1]!;
  const ADMIN_LABEL = `${ADMIN.name ?? ''} (${ADMIN.email})`;

  async function openDialog(): Promise<HTMLElement> {
    const button = await screen.findByRole('button', { name: 'Передать' });
    await waitFor(() => { expect(button.hasAttribute('disabled')).toBe(false); });
    click(button);
    return screen.findByRole('alertdialog');
  }

  /** T-420: the factor field once GET /me answered (2FA off: the password). */
  async function typeFactor(dialog: HTMLElement, value = 'pw secret 1', label: RegExp = /Текущий пароль/): Promise<HTMLElement> {
    const field = await within(dialog).findByLabelText(label);
    fireEvent.change(field, { target: { value } });
    return field;
  }

  it('the owner picks an admin in a confirmation that focuses Cancel; confirm waits for a choice; done: said, session reloaded', async () => {
    const source = createFakeCompanySource();
    const app = await page(source);
    const loads = app.fake.loads;
    const dialog = await openDialog();
    await waitFor(() => { expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Отмена' })); });
    expect(within(dialog).getByText(/Вы станете админом/)).toBeTruthy();
    const confirm = within(dialog).getByRole('button', { name: 'Передать владение' });
    expect(confirm.hasAttribute('disabled')).toBe(true);
    const select = within(dialog).getByRole('combobox', { name: /Новый владелец/ });
    // only the admin of every environment is offered: not "you", not the engineer
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Выберите админа', ADMIN_LABEL]);
    click(confirm);
    expect(source.transfers).toEqual([]);
    fireEvent.change(select, { target: { value: ADMIN.user_id } });
    // T-420: not without the factor; the password is sent as typed (spaces kept)
    click(confirm);
    expect(await within(dialog).findByText('Введите пароль или код.')).toBeTruthy();
    expect(source.transfers).toEqual([]);
    const field = await typeFactor(dialog, ' pw secret 1 ');
    expect(field.getAttribute('type')).toBe('password');
    expect(field.getAttribute('autocomplete')).toBe('current-password');
    click(confirm);
    await waitFor(() => { expect(source.transfers.map((x) => x.userId)).toEqual([ADMIN.user_id]); });
    expect(source.transfers[0]!.proof).toEqual({ factor: 'password', value: ' pw secret 1 ' });
    expect(await screen.findByText(`Владение передано: ${ADMIN_LABEL}. Теперь вы админ.`)).toBeTruthy();
    await waitFor(() => { expect(app.fake.loads).toBeGreaterThan(loads); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(source.members().find((m) => m.user_id === ME)?.role).toBe('admin');
  });

  it('Cancel closes without asking the server', async () => {
    const source = createFakeCompanySource();
    await page(source);
    const dialog = await openDialog();
    click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(source.transfers).toEqual([]);
  });

  it('no admin of every environment: the button is off with the reason (an engineer, a limited admin are not offered)', async () => {
    const limitedAdmin = { ...ADMIN, env_scope: ['00000000-0000-4000-8000-000000000999'] };
    await page(createFakeCompanySource({ members: [SAMPLE_MEMBERS[0]!, limitedAdmin, SAMPLE_MEMBERS[2]!] }));
    expect(await screen.findByText(/Нет подходящих админов/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Передать' }).hasAttribute('disabled')).toBe(true);
  });

  it('fails closed: members not loaded, or the list says "you" are no longer the owner', async () => {
    await page(createFakeCompanySource({ fail: (c) => (c === 'members' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) }));
    expect(await screen.findByText('Не удалось загрузить участников. Обновите страницу.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Передать' }).hasAttribute('disabled')).toBe(true);
    cleanup();
    await page(createFakeCompanySource({ members: [{ ...SAMPLE_MEMBERS[0]!, role: 'admin' }, { ...ADMIN, user_id: '00000000-0000-4000-8000-000000000077', role: 'owner' }, { ...ADMIN }] }));
    expect(await screen.findByText(/Нет подходящих админов/)).toBeTruthy();
  });

  it('only the owner gets the row: an admin, an engineer and a viewer do not', async () => {
    for (const role of ['admin', 'engineer', 'viewer']) {
      await page(createFakeCompanySource(), { role });
      await screen.findByText('Опасная зона');
      expect(screen.queryByText('Передать владение'), role).toBeNull();
      cleanup();
    }
  });

  it('the server refuses the member (no longer an admin): explained, the list read again', async () => {
    const source = createFakeCompanySource({ fail: (c) => (c === 'transfer' ? new ApiError({ code: 'invalid_state', status: 409, message: 'x', field: 'body.user_id' }) : null) });
    await page(source);
    const dialog = await openDialog();
    const before = source.calls.filter((c) => c === 'members').length;
    fireEvent.change(within(dialog).getByRole('combobox', { name: /Новый владелец/ }), { target: { value: ADMIN.user_id } });
    await typeFactor(dialog);
    click(within(dialog).getByRole('button', { name: 'Передать владение' }));
    expect(await screen.findByText(/больше не может стать владельцем/)).toBeTruthy();
    await waitFor(() => { expect(source.calls.filter((c) => c === 'members').length).toBeGreaterThan(before); });
  });

  it('an unknown outcome says "may be done" and the retry keeps the key; another 409 is not taken for a refusal of the member', async () => {
    let n = 0;
    const source = createFakeCompanySource({
      fail: (c) => {
        if (c !== 'transfer') return null;
        n += 1;
        if (n === 1) return new ApiError({ code: 'invalid_response', status: 200, message: 'x', mayHaveBeenApplied: true });
        return new ApiError({ code: 'conflict', status: 409, message: 'x' });
      },
    });
    await page(source);
    const dialog = await openDialog();
    fireEvent.change(within(dialog).getByRole('combobox', { name: /Новый владелец/ }), { target: { value: ADMIN.user_id } });
    await typeFactor(dialog);
    click(within(dialog).getByRole('button', { name: 'Передать владение' }));
    expect(await screen.findByText(/возможно, владение уже передано/)).toBeTruthy();
    click(within(dialog).getByRole('button', { name: 'Передать владение' }));
    expect(await screen.findByText(/Одновременно шло другое изменение/)).toBeTruthy();
    expect(screen.queryByText(/больше не может стать владельцем/)).toBeNull();
    expect(source.transfers.map((x) => x.key)).toEqual([source.transfers[0]!.key, source.transfers[0]!.key]);
  });

  it('warns about the company-required 2FA in the confirmation', async () => {
    await page(createFakeCompanySource({ info: { ...SAMPLE_INFO, mfa_required: true } }));
    await screen.findByDisplayValue('PadelApp');
    const dialog = await openDialog();
    expect(within(dialog).getByText(/В компании обязательна 2FA/)).toBeTruthy();
  });

  it('speaks English', async () => {
    await page(createFakeCompanySource(), { role: 'owner', locale: 'en' });
    expect(await screen.findByText('Transfer ownership')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Transfer' })).toBeTruthy();
  });

  it('rules: the owner of every environment only; candidates are the unlimited admins, never "you", only when the list says you own it', () => {
    expect(canTransferOwnership({ role: 'owner', unrestrictedScope: true })).toBe(true);
    for (const role of ['admin', 'engineer', 'viewer', 'root', '']) expect(canTransferOwnership({ role, unrestrictedScope: true }), role).toBe(false);
    expect(canTransferOwnership({ role: 'owner', unrestrictedScope: false })).toBe(false);
    expect(transferCandidates(ME, SAMPLE_MEMBERS).map((m) => m.user_id)).toEqual([ADMIN.user_id]);
    expect(transferCandidates(ME, null)).toEqual([]);
    expect(transferCandidates('someone-else', SAMPLE_MEMBERS)).toEqual([]);
    expect(transferCandidates(ME, [SAMPLE_MEMBERS[0]!, { ...ADMIN, env_scope: [] }])).toEqual([]);
    expect(transferCandidates(ME, [{ ...SAMPLE_MEMBERS[0]!, role: 'admin' }, ADMIN])).toEqual([]);
    expect(memberLabel({ ...ADMIN, name: null })).toBe(ADMIN.email);
    expect(memberLabel({ ...ADMIN, name: '  ' })).toBe(ADMIN.email);
  });

  it('the HTTP source posts {user_id} with the Idempotency-Key of the action and reads both members', async () => {
    const sent: unknown[] = [];
    const answer = { previous_owner: { ...SAMPLE_MEMBERS[0]!, role: 'admin' }, owner: { ...ADMIN, role: 'owner' } };
    const api = { request: (options: { method?: string; path: string; body?: unknown; idempotencyKey?: string; parse: (raw: unknown) => unknown }) => { sent.push([options.method, options.path, options.body, options.idempotencyKey]); return Promise.resolve(options.parse(answer)); } };
    const http = createHttpCompanySource(api as unknown as Parameters<typeof createHttpCompanySource>[0], SAMPLE_INFO.id);
    const result = await http.transferOwnership(ADMIN.user_id, { factor: 'password', value: 'pw' }, 'k-1');
    expect(result.owner.user_id).toBe(ADMIN.user_id);
    await http.transferOwnership(ADMIN.user_id, { factor: 'code', value: '123456' }, 'k-2');
    await http.transferOwnership(ADMIN.user_id, { factor: 'backup_code', value: 'abcd-efgh' }, 'k-3');
    const path = `/orgs/${SAMPLE_INFO.id}/transfer-ownership`;
    expect(sent).toEqual([
      ['POST', path, { user_id: ADMIN.user_id, current_password: 'pw' }, 'k-1'],
      ['POST', path, { user_id: ADMIN.user_id, code: '123456' }, 'k-2'],
      ['POST', path, { user_id: ADMIN.user_id, backup_code: 'abcd-efgh' }, 'k-3'],
    ]);
  });
});

describe('step-up of the transfer (T-420)', () => {
  const ADMIN = SAMPLE_MEMBERS[1]!;
  const failing = (error: ApiError) => (c: string) => (c === 'transfer' ? error : null);

  async function dialogFor(source: FakeCompany, who: Who = OWNER): Promise<HTMLElement> {
    await page(source, who);
    const button = await screen.findByRole('button', { name: who.locale === 'en' ? 'Transfer' : 'Передать' });
    await waitFor(() => { expect(button.hasAttribute('disabled')).toBe(false); });
    click(button);
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.change(within(dialog).getByRole('combobox', { name: who.locale === 'en' ? /New owner/ : /Новый владелец/ }), { target: { value: ADMIN.user_id } });
    return dialog;
  }
  const confirm = (dialog: HTMLElement) => { click(within(dialog).getByRole('button', { name: 'Передать владение' })); };

  it('2FA on: asks for the app code (6 digits, checked before sending), a backup code on request; never the password', async () => {
    const source = createFakeCompanySource({ ownSecondFactor: true });
    const dialog = await dialogFor(source);
    const code = await within(dialog).findByLabelText(/Код из приложения/);
    expect(within(dialog).queryByLabelText(/Текущий пароль/)).toBeNull();
    expect(code.getAttribute('autocomplete')).toBe('one-time-code');
    expect(code.getAttribute('inputmode')).toBe('numeric');
    fireEvent.change(code, { target: { value: '12a456' } });
    confirm(dialog);
    expect(await within(dialog).findByText('Код — 6 цифр.')).toBeTruthy();
    expect(source.transfers).toEqual([]);
    fireEvent.change(code, { target: { value: ' 123456 ' } });
    confirm(dialog);
    await waitFor(() => { expect(source.transfers.map((x) => x.proof)).toEqual([{ factor: 'code', value: '123456' }]); });
  });

  it('2FA on: the backup code instead, trimmed; a short one is refused here', async () => {
    const source = createFakeCompanySource({ ownSecondFactor: true });
    const dialog = await dialogFor(source);
    await within(dialog).findByLabelText(/Код из приложения/);
    click(within(dialog).getByRole('button', { name: 'Использовать резервный код' }));
    const backup = await within(dialog).findByLabelText(/Резервный код/);
    fireEvent.change(backup, { target: { value: 'abc' } });
    confirm(dialog);
    expect(await within(dialog).findByText('Резервный код — от 6 до 32 символов.')).toBeTruthy();
    fireEvent.change(backup, { target: { value: ' abcd-efgh ' } });
    confirm(dialog);
    await waitFor(() => { expect(source.transfers.map((x) => x.proof)).toEqual([{ factor: 'backup_code', value: 'abcd-efgh' }]); });
  });

  it('a wrong password: said at the field, the field emptied, no "not the owner" and no reload of the members', async () => {
    const source = createFakeCompanySource({ fail: failing(new ApiError({ code: 'invalid_credentials', status: 403, message: 'x', field: 'body.current_password' })) });
    const dialog = await dialogFor(source);
    const field = await within(dialog).findByLabelText(/Текущий пароль/);
    fireEvent.change(field, { target: { value: 'nope nope' } });
    const members = source.calls.filter((c) => c === 'members').length;
    confirm(dialog);
    expect(await within(dialog).findByText('Неверный пароль.')).toBeTruthy();
    expect((field as HTMLInputElement).value).toBe('');
    expect(screen.queryByText(/больше не владелец/)).toBeNull();
    expect(source.calls.filter((c) => c === 'members').length).toBe(members);
  });

  it('a wrong code, a lock, and a refused new owner without 2FA are each explained', async () => {
    const cases: [ApiError, string][] = [
      [new ApiError({ code: 'invalid_code', status: 400, message: 'x', field: 'body.code' }), 'Неверный код.'],
      [new ApiError({ code: 'account_locked', status: 423, message: 'x' }), 'Слишком много неверных попыток. Попробуйте снова через 15 минут.'],
      [new ApiError({ code: 'mfa_required', status: 409, message: 'x', field: 'body.user_id' }), 'В компании обязательна 2FA, а у этого админа она не включена. Попросите его включить 2FA в профиле.'],
    ];
    for (const [error, text] of cases) {
      const source = createFakeCompanySource({ ownSecondFactor: true, fail: failing(error) });
      const dialog = await dialogFor(source);
      fireEvent.change(await within(dialog).findByLabelText(/Код из приложения/), { target: { value: '123456' } });
      confirm(dialog);
      expect(await within(dialog).findByText(text), error.code).toBeTruthy();
      expect(screen.queryByText(/больше не владелец/), error.code).toBeNull();
      cleanup();
    }
  });

  it('the server wants the other factor (GET /me was old): said, and the dialog switches to it', async () => {
    // GET /me says 2FA off, the server (2FA on by now) refuses the password with invalid_state on body.code.
    const source = createFakeCompanySource({ fail: failing(new ApiError({ code: 'invalid_state', status: 409, message: 'x', field: 'body.code' })) });
    const dialog = await dialogFor(source);
    await typeAndConfirm(dialog);
    expect(await within(dialog).findByText('У вас включена 2FA: подтвердите кодом из приложения или резервным кодом.')).toBeTruthy();
    expect(await within(dialog).findByLabelText(/Код из приложения/)).toBeTruthy();
    // a refusal about the factor is not one about the member
    expect(screen.queryByText(/больше не может стать владельцем/)).toBeNull();
  });

  async function typeAndConfirm(dialog: HTMLElement): Promise<void> {
    fireEvent.change(await within(dialog).findByLabelText(/Текущий пароль/), { target: { value: 'pw secret 1' } });
    confirm(dialog);
  }

  it('GET /me failed: the person picks the factor', async () => {
    const source = createFakeCompanySource({ fail: (c) => (c === 'me' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    const dialog = await dialogFor(source);
    const kind = await within(dialog).findByRole('combobox', { name: /Чем подтвердить/ });
    expect(within(kind).getAllByRole('option').map((o) => o.textContent)).toEqual(['Текущий пароль', 'Код из приложения', 'Резервный код']);
    fireEvent.change(kind, { target: { value: 'code' } });
    fireEvent.change(await within(dialog).findByLabelText(/^Код из приложения/), { target: { value: '654321' } });
    confirm(dialog);
    await waitFor(() => { expect(source.transfers.map((x) => x.proof)).toEqual([{ factor: 'code', value: '654321' }]); });
  });

  it('speaks English', async () => {
    const dialog = await dialogFor(createFakeCompanySource({ ownSecondFactor: true }), { role: 'owner', locale: 'en' });
    expect(await within(dialog).findByLabelText(/Code from the app/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Use a backup code' })).toBeTruthy();
  });

  it('rules: the bounds of the contract, the password never trimmed', () => {
    expect(proofProblem('password', '')).toBe('empty');
    expect(proofProblem('password', ' ')).toBeNull();
    expect(proofProblem('password', 'x'.repeat(256))).toBeNull();
    expect(proofProblem('password', 'x'.repeat(257))).toBe('empty');
    expect(proofProblem('code', '  ')).toBe('empty');
    expect(proofProblem('code', '12345')).toBe('codeFormat');
    expect(proofProblem('code', '1234567')).toBe('codeFormat');
    expect(proofProblem('code', '١٢٣٤٥٦')).toBe('codeFormat');
    expect(proofProblem('code', ' 123456 ')).toBeNull();
    expect(proofProblem('backup_code', 'abcde')).toBe('backupFormat');
    expect(proofProblem('backup_code', 'abcdef')).toBeNull();
    expect(proofProblem('backup_code', 'a'.repeat(32))).toBeNull();
    expect(proofProblem('backup_code', 'a'.repeat(33))).toBe('backupFormat');
  });

  it('the HTTP source reads the own second factor from GET /me', async () => {
    const paths: string[] = [];
    const me = { id: ME, email: 'me@padelapp.club', name: null, locale: 'ru', timezone: 'Europe/Moscow', mfa_enabled: true, created_at: '2026-06-01T10:00:00.000Z' };
    const api = { request: (options: { path: string; parse: (raw: unknown) => unknown }) => { paths.push(options.path); return Promise.resolve(options.parse(me)); } };
    const http = createHttpCompanySource(api as unknown as Parameters<typeof createHttpCompanySource>[0], SAMPLE_INFO.id);
    expect(await http.ownSecondFactor(new AbortController().signal)).toBe(true);
    expect(paths).toEqual(['/me']);
  });
});

describe('company-required two-factor authentication (T-382)', () => {
  const MFA = 'Требовать двухфакторную защиту от всех участников';
  const toggle = async (): Promise<HTMLElement> => screen.findByRole('switch', { name: MFA });

  it('the owner switches it on: a warning before saving, the patch carries only the change, the card shows it on', async () => {
    const source = createFakeCompanySource();
    await page(source);
    const sw = await toggle();
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(sw.hasAttribute('disabled')).toBe(false);
    expect(screen.getByText(/не сможет работать в компании/)).toBeTruthy();
    click(sw);
    expect(screen.getByText(/сразу потеряют доступ/)).toBeTruthy();
    click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(source.info().mfa_required).toBe(true); });
    expect(source.patches).toEqual([{ name: 'PadelApp', timezone: 'Europe/Moscow', aiEnabled: true, mfaRequired: true }]);
    await waitFor(async () => { expect((await toggle()).getAttribute('aria-checked')).toBe('true'); });
    expect(screen.queryByText(/сразу потеряют доступ/)).toBeNull();
  });

  it('a save that leaves it alone does not send it (the server refuses the field to anyone but the owner)', async () => {
    const source = createFakeCompanySource();
    await page(source);
    click(await toggle());
    click(await toggle());
    fireEvent.change(screen.getByDisplayValue('PadelApp'), { target: { value: 'PadelApp Club' } });
    click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(source.patches.length).toBe(1); });
    expect(source.patches[0]).not.toHaveProperty('mfaRequired');
  });

  it('only the toggle changed is a change: Save is enabled by it alone', async () => {
    await page(createFakeCompanySource());
    const save = await screen.findByRole('button', { name: 'Сохранить' });
    expect(save.hasAttribute('disabled')).toBe(true);
    click(await toggle());
    expect(save.hasAttribute('disabled')).toBe(false);
  });

  it('an admin edits the form but not the requirement, and never sends it; a viewer sees the state read-only', async () => {
    const source = createFakeCompanySource({ info: { ...SAMPLE_INFO, mfa_required: true } });
    await page(source, { role: 'admin' });
    const sw = await toggle();
    expect(sw.hasAttribute('disabled')).toBe(true);
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/Меняет только владелец\./)).toBeTruthy();
    fireEvent.change(screen.getByDisplayValue('PadelApp'), { target: { value: 'Renamed' } });
    click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(source.patches.length).toBe(1); });
    expect(source.patches[0]).not.toHaveProperty('mfaRequired');
    cleanup();
    await page(createFakeCompanySource({ info: { ...SAMPLE_INFO, mfa_required: true } }), { role: 'viewer' });
    const read = await toggle();
    expect([read.hasAttribute('disabled'), read.getAttribute('aria-checked')]).toEqual([true, 'true']);
  });

  it('the server refusal "own second factor first" is explained; another 409 is not taken for it', async () => {
    let field: string | undefined = 'body.mfa_required';
    const source = createFakeCompanySource({ fail: (c) => (c === 'update' ? new ApiError({ code: 'invalid_state', status: 409, message: 'x', field }) : null) });
    await page(source);
    click(await toggle());
    click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText(/Сначала включите двухфакторную защиту для себя/)).toBeTruthy();
    expect(source.info().mfa_required).toBe(false);
    field = undefined;
    click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(source.patches.length).toBe(2); });
    expect(await screen.findByText('Данные не изменены. Попробуйте ещё раз.')).toBeTruthy();
    expect(screen.queryByText(/Сначала включите двухфакторную защиту для себя/)).toBeNull();
  });

  it('speaks English', async () => {
    await page(createFakeCompanySource(), { role: 'admin', locale: 'en' });
    expect(await screen.findByRole('switch', { name: 'Require two-factor authentication from every member' })).toBeTruthy();
    expect(screen.getByText(/Only the owner changes it\./)).toBeTruthy();
  });

  it('rules: the owner of every environment only; an unknown role, a limited owner and the others never', () => {
    expect(canRequireMfa({ role: 'owner', unrestrictedScope: true })).toBe(true);
    for (const role of ['admin', 'engineer', 'viewer', 'root', '']) expect(canRequireMfa({ role, unrestrictedScope: true })).toBe(false);
    expect(canRequireMfa({ role: 'owner', unrestrictedScope: false })).toBe(false);
  });

  it('the HTTP source sends mfa_required only when the patch names it', async () => {
    const bodies: unknown[] = [];
    const api = { request: (options: { body?: unknown; parse: (raw: unknown) => unknown }) => { bodies.push(options.body); return Promise.resolve(options.parse({ ...SAMPLE_INFO, mfa_required: true })); } };
    const http = createHttpCompanySource(api as unknown as Parameters<typeof createHttpCompanySource>[0], SAMPLE_INFO.id);
    expect((await http.update({ name: 'A' })).mfa_required).toBe(true);
    await http.update({ mfaRequired: false });
    expect(bodies).toEqual([{ name: 'A' }, { mfa_required: false }]);
  });
});
