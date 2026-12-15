import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { ME, createFakeTeamSource, sampleInvites, sampleTokens, type FakeTeam } from './fake';
import { mount, type Who } from './harness.test-utils';
import { TeamView } from './TeamPage';
import { TokensView } from './TokensPage';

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

async function team(source: FakeTeam, who: Who = OWNER) {
  const app = await mount(<TeamView source={source} />, who);
  await screen.findByRole('heading', { level: 1, name: who.locale === 'en' ? 'Members' : 'Участники' });
  return app;
}
async function tokensPage(source: FakeTeam, who: Who = OWNER) {
  const app = await mount(<TokensView source={source} />, who);
  await screen.findByRole('heading', { level: 1, name: who.locale === 'en' ? 'API tokens' : 'API-токены' });
  return app;
}
const MAYBE_CREATED = 'Не удалось подтвердить результат: токен мог быть создан. Проверьте список токенов.';
const click = (el: HTMLElement) => { fireEvent.click(el); };
async function openMenu(name: string) {
  const trigger = await screen.findByRole('button', { name });
  click(trigger);
  return trigger;
}
/** Save once the tokens of the member are known: a step that may cost tokens rights is held back until the check is in. */
async function saveWhenChecked(dialog: HTMLElement, name: string): Promise<void> {
  await waitFor(() => {
    const save = within(dialog).queryByRole('button', { name });
    if (save !== null) click(save);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
}
function rowOf(text: string): HTMLElement {
  const row = screen.getByText(text).closest('tr');
  if (row === null) throw new Error(`no row for ${text}`);
  return row;
}

describe('T1 members: roles and the list', () => {
  it('shows members with role, environments and status in a table with headers', async () => {
    await team(createFakeTeamSource());
    const table = await screen.findByRole('table', { name: 'Участники' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Участник', 'Роль', 'Окружения', 'Команды', 'Статус', 'Действия']);
    const igor = rowOf('Игорь Савин');
    expect(within(igor).getByText('Инженер')).toBeTruthy();
    expect(within(igor).getByText('production, staging')).toBeTruthy();
    expect(within(igor).getByText('Активен')).toBeTruthy();
    expect(within(rowOf('Марк Лебедев')).getByText('Все окружения')).toBeTruthy();
    // Russian plural of the counter
    expect(screen.getByText('5 участников')).toBeTruthy();
  });

  it('speaks English with English plurals', async () => {
    await team(createFakeTeamSource({ members: [createFakeTeamSource().members[0]!] }), { role: 'owner', locale: 'en' });
    expect(await screen.findByText('1 member')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Invite' })).toBeTruthy();
    expect(screen.getAllByText('Owner').length).toBeGreaterThan(0);
  });

  it.each(['viewer', 'engineer'])('offers nothing to %s: no invite button, no menus, no invite or token requests', async (role) => {
    const source = createFakeTeamSource();
    await team(source, { role });
    expect(screen.queryByRole('button', { name: 'Пригласить' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Действия:/ })).toBeNull();
    expect(screen.queryByText('Приглашения')).toBeNull();
    expect(screen.getByText('Менять состав команды могут владелец и админ.')).toBeTruthy();
    expect(source.calls).toEqual(['listMembers']);
  });

  it('gives nobody a menu on their own row', async () => {
    await team(createFakeTeamSource(), OWNER);
    await screen.findByText('Игорь Савин');
    expect(screen.queryByRole('button', { name: 'Действия: Вы' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Действия: Игорь Савин' })).toBeTruthy();
  });

  it('disables the actions on the owner for an admin, with the reason', async () => {
    const source = createFakeTeamSource({ members: [{ user_id: 'u-boss', name: 'Босс', email: 'boss@x.ru', role: 'owner', env_scope: null, teams: [] }, ...createFakeTeamSource().members] });
    await team(source, { role: 'admin' });
    await openMenu('Действия: Босс');
    const role = await screen.findByRole('menuitem', { name: /Изменить роль/ });
    expect(role.getAttribute('aria-disabled') === 'true' || (role as HTMLButtonElement).disabled).toBe(true);
    expect(role.textContent).toContain('только владелец');
  });

  const boss = { user_id: 'u-boss', name: 'Босс', email: 'boss@x.ru', role: 'owner', env_scope: null, teams: [] };

  it('keeps the last owner: no removal, no role change, with the reasons', async () => {
    const members = [boss, { user_id: ME, name: 'Вы', email: 'you@x.ru', role: 'admin', env_scope: null, teams: [] }];
    // the screen's viewer is an owner by the session while the only owner of the list is somebody else: exactly the last-owner rule
    await team(createFakeTeamSource({ members }), OWNER);
    await openMenu('Действия: Босс');
    const remove = await screen.findByRole('menuitem', { name: /Удалить из компании/ });
    expect(remove.textContent).toContain('единственный владелец');
    expect(remove.getAttribute('aria-disabled') === 'true' || (remove as HTMLButtonElement).disabled).toBe(true);
  });

  it('does not offer a co-owner a role change (it would demote them) or a limited scope; removing is still possible', async () => {
    const members = [boss, { ...boss, user_id: ME, name: 'Вы', email: 'you@x.ru' }];
    const source = createFakeTeamSource({ members });
    await team(source, OWNER);
    await openMenu('Действия: Босс');
    const role = await screen.findByRole('menuitem', { name: /Изменить роль/ });
    expect(role.textContent).toContain('владение передаётся отдельно');
    expect(role.getAttribute('aria-disabled') === 'true' || (role as HTMLButtonElement).disabled).toBe(true);
    click(role);
    expect(screen.queryByRole('dialog')).toBeNull();
    const scope = screen.getByRole('menuitem', { name: /Изменить окружения/ });
    expect(scope.textContent).toContain('владельца нельзя ограничить');
    const remove = screen.getByRole('menuitem', { name: /Удалить из компании/ });
    expect(remove.getAttribute('aria-disabled')).not.toBe('true');
    expect(source.calls).not.toContain('updateMember');
  });

  it('changes a role and refreshes the list; focus returns to the menu button', async () => {
    const source = createFakeTeamSource();
    await team(source);
    const trigger = await openMenu('Действия: Игорь Савин');
    click(await screen.findByRole('menuitem', { name: 'Изменить роль' }));
    const dialog = await screen.findByRole('dialog', { name: 'Роль: Игорь Савин' });
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Роль' }), { target: { value: 'viewer' } });
    await saveWhenChecked(dialog, 'Сохранить');
    await waitFor(() => { expect(within(rowOf('Игорь Савин')).getByText('Наблюдатель')).toBeTruthy(); });
    expect(source.members.find((m) => m.user_id === 'u-igor')?.role).toBe('viewer');
    expect(document.activeElement).toBe(trigger);
  });

  it('shows an error in the dialog when the change fails, and keeps it open', async () => {
    const source = createFakeTeamSource({ fail: (c) => (c === 'updateMember' ? new ApiError({ code: 'forbidden', status: 403, message: 'no' }) : null) });
    await team(source);
    await openMenu('Действия: Игорь Савин');
    click(await screen.findByRole('menuitem', { name: 'Изменить роль' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Роль' }), { target: { value: 'viewer' } });
    await waitFor(() => {
      click(within(dialog).getByRole('button', { name: 'Сохранить' }));
      expect(within(dialog).getByText('У вас нет прав на это действие.')).toBeTruthy();
    });
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('closes a dialog with Escape', async () => {
    await team(createFakeTeamSource());
    await openMenu('Действия: Игорь Савин');
    click(await screen.findByRole('menuitem', { name: 'Изменить роль' }));
    await screen.findByRole('dialog');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });

  it('gives a limited admin nothing: no invite, no menus, no invite or token requests (Q-39 item 11)', async () => {
    const source = createFakeTeamSource();
    await team(source, { role: 'admin', unrestrictedScope: false });
    await screen.findByText('Игорь Савин');
    expect(screen.queryByRole('button', { name: 'Пригласить' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Действия:/ })).toBeNull();
    expect(screen.queryByText('Приглашения')).toBeNull();
    expect(source.calls).toEqual(['listMembers']);
    cleanup();
    const tokens = createFakeTeamSource();
    await tokensPage(tokens, { role: 'admin', unrestrictedScope: false });
    expect(screen.queryByRole('button', { name: 'Новый токен' })).toBeNull();
    expect(tokens.calls).toEqual([]);
  });

  it('shows loading, then an error with a retry that works', async () => {
    let fail = true;
    // the list request waits for an explicit release: loading stays visible as long as the test wants, no timing involved
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const base = createFakeTeamSource({ fail: (c) => (c === 'listMembers' && fail ? new ApiError({ code: 'forbidden', status: 403, message: 'x' }) : null) });
    const source = { ...base, listMembers: async (signal: AbortSignal) => { await gate; return base.listMembers(signal); } };
    await mount(<TeamView source={source} />, OWNER);
    expect((await screen.findAllByText('Загружаем…')).length).toBeGreaterThan(0);
    release();
    expect(await screen.findByText('Не удалось загрузить список')).toBeTruthy();
    fail = false;
    click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('Игорь Савин')).toBeTruthy();
  });
});

describe('a member who created tokens (acceptance 3)', () => {
  it('warns by name before a role drop that loses scopes, and the confirm says so', async () => {
    const source = createFakeTeamSource();
    await team(source);
    await openMenu('Действия: Аня Ковалёва');
    click(await screen.findByRole('menuitem', { name: 'Изменить роль' }));
    const dialog = await screen.findByRole('dialog', { name: 'Роль: Аня Ковалёва' });
    // no change yet: no warning
    expect(within(dialog).queryByText(/Потеряют права/)).toBeNull();
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Роль' }), { target: { value: 'viewer' } });
    expect(await within(dialog).findByText('Потеряют права 2 токена участника')).toBeTruthy();
    expect(within(dialog).getByText('GitLab CI · деплои')).toBeTruthy();
    expect(within(dialog).getByText('Terraform')).toBeTruthy();
    click(within(dialog).getByRole('button', { name: 'Понизить всё равно' }));
    await waitFor(() => { expect(source.members.find((m) => m.user_id === 'u-anya')?.role).toBe('viewer'); });
  });

  it('does not warn when the step loses nothing: admin to engineer keeps every write scope; a member without tokens', async () => {
    const source = createFakeTeamSource();
    await team(source);
    await openMenu('Действия: Аня Ковалёва');
    click(await screen.findByRole('menuitem', { name: 'Изменить роль' }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Роль' }), { target: { value: 'engineer' } });
    await waitFor(() => { expect(source.calls).toContain('listTokens'); });
    expect(within(dialog).queryByText(/Потеряют права/)).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Сохранить' })).toBeTruthy();
    click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    await openMenu('Действия: Марк Лебедев');
    click(await screen.findByRole('menuitem', { name: 'Изменить роль' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Роль' }), { target: { value: 'viewer' } });
    expect(within(dialog).queryByText(/Потеряют права/)).toBeNull();
  });

  it('warns before narrowing the environments of a member whose tokens would lose them', async () => {
    const source = createFakeTeamSource();
    await team(source);
    await openMenu('Действия: Аня Ковалёва');
    click(await screen.findByRole('menuitem', { name: 'Изменить окружения' }));
    const dialog = await screen.findByRole('dialog', { name: 'Окружения: Аня Ковалёва' });
    click(within(dialog).getByRole('checkbox', { name: 'Все окружения' }));
    click(within(dialog).getByRole('checkbox', { name: 'staging' }));
    expect(await within(dialog).findByText('Потеряют права 2 токена участника')).toBeTruthy();
    click(within(dialog).getByRole('button', { name: 'Сузить всё равно' }));
    await waitFor(() => { expect(source.members.find((m) => m.user_id === 'u-anya')?.env_scope).toEqual(['00000000-0000-4000-8000-0000000000b1']); });
  });

  it('warns before removing and says how many when the list is long', async () => {
    const many = sampleTokens(Date.now()).concat(
      ['a', 'b', 'c', 'd', 'e'].map((n) => ({ ...sampleTokens(Date.now())[0]!, id: `x-${n}`, name: `Токен ${n}`, created_by: 'u-anya' })),
    );
    await team(createFakeTeamSource({ tokens: many }));
    await openMenu('Действия: Аня Ковалёва');
    click(await screen.findByRole('menuitem', { name: 'Удалить из компании' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText('Потеряют права 7 токенов участника')).toBeTruthy();
    expect(within(dialog).getByText('и ещё 2')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Удалить всё равно' })).toBeTruthy();
  });

  it('says so when the tokens could not be checked, and the removal without tokens is a plain confirm', async () => {
    await team(createFakeTeamSource({ fail: (c) => (c === 'listTokens' ? new Error('down') : null) }));
    await openMenu('Действия: Игорь Савин');
    click(await screen.findByRole('menuitem', { name: 'Удалить из компании' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText(/Не удалось проверить токены участника/)).toBeTruthy();
    cleanup();
    await team(createFakeTeamSource({ tokens: [] }));
    await openMenu('Действия: Игорь Савин');
    click(await screen.findByRole('menuitem', { name: 'Удалить из компании' }));
    const plain = await screen.findByRole('alertdialog');
    await waitFor(() => { expect(within(plain).getByRole('button', { name: 'Удалить' })).toBeTruthy(); });
    expect(within(plain).queryByText(/Потеряют права/)).toBeNull();
  });
});

describe('T2 invites', () => {
  it('marks an expired invite with a word and keeps the pending one plain', async () => {
    await team(createFakeTeamSource());
    const table = await screen.findByRole('table', { name: 'Приглашения' });
    expect(within(within(table).getByText('dima@padelapp.club').closest('tr')!).getByText('Ожидает')).toBeTruthy();
    expect(within(within(table).getByText('stas@padelapp.club').closest('tr')!).getByText('Истекло')).toBeTruthy();
    expect(screen.getByText('2 приглашения')).toBeTruthy();
  });

  it('validates the email, the role and the scope, then sends', async () => {
    const source = createFakeTeamSource();
    await team(source);
    const trigger = await screen.findByRole('button', { name: 'Пригласить' });
    trigger.focus();
    click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Пригласить в команду' });
    const email = within(dialog).getByLabelText(/Эл\. почта/);
    const send = within(dialog).getByRole('button', { name: 'Отправить приглашение' });

    click(send);
    expect(await within(dialog).findByText('Укажите почту.')).toBeTruthy();
    expect(email.getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(email, { target: { value: 'not-an-email' } });
    click(send);
    expect(await within(dialog).findByText('Это не похоже на адрес почты.')).toBeTruthy();
    fireEvent.change(email, { target: { value: 'igor@padelapp.club' } });
    expect(await within(dialog).findByText('Этот человек уже в команде.')).toBeTruthy();
    fireEvent.change(email, { target: { value: 'dima@padelapp.club' } });
    expect(await within(dialog).findByText('Этому адресу уже отправлено приглашение.')).toBeTruthy();
    expect(source.calls).not.toContain('createInvite');

    fireEvent.change(email, { target: { value: 'new@padelapp.club' } });
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Роль' }), { target: { value: 'viewer' } });
    click(within(dialog).getByRole('checkbox', { name: 'Все окружения' }));
    click(within(dialog).getByRole('checkbox', { name: 'staging' }));
    click(within(dialog).getByRole('checkbox', { name: 'production' }));
    click(send);
    expect(await within(dialog).findByText('Выберите хотя бы одно окружение.')).toBeTruthy();
    click(within(dialog).getByRole('checkbox', { name: 'production' }));
    click(send);
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    const created = source.invites.find((i) => i.email === 'new@padelapp.club');
    expect(created).toMatchObject({ role: 'viewer', env_scope: ['00000000-0000-4000-8000-0000000000b1'] });
    expect(await screen.findByText('Приглашение отправлено: new@padelapp.club')).toBeTruthy();
    expect(await screen.findByText('new@padelapp.club')).toBeTruthy();
    expect(document.activeElement).toBe(trigger);
  });

  it('T-249: names teams, comma-separated: repeats collapse, bounds are said before sending, none is fine', async () => {
    const source = createFakeTeamSource();
    await team(source);
    click(await screen.findByRole('button', { name: 'Пригласить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Пригласить в команду' });
    const teams = within(dialog).getByLabelText('Команды');
    expect(within(dialog).getByText('Необязательно. Через запятую: человек войдёт в эти команды, когда примет приглашение.')).toBeTruthy();
    // no maxLength: a browser would cut a pasted list silently (jsdom does not, so the attribute itself is checked)
    expect(teams.hasAttribute('maxlength')).toBe(false);
    fireEvent.change(within(dialog).getByLabelText(/Эл\. почта/), { target: { value: 'team@padelapp.club' } });
    const send = within(dialog).getByRole('button', { name: 'Отправить приглашение' });

    // 21 labels of 80 characters pasted: the whole value reaches the parser, and the form says "at most 20" instead of dropping one
    const pasted = Array.from({ length: 21 }, (_, i) => `${i}`.padEnd(80, 'x')).join(', ');
    fireEvent.change(teams, { target: { value: pasted } });
    expect(teams).toHaveProperty('value', pasted);
    expect(await within(dialog).findByText('Не больше 20 команд.')).toBeTruthy();
    click(send);
    expect(source.calls).not.toContain('createInvite');

    // 21 teams: refused before sending, the field says why
    fireEvent.change(teams, { target: { value: Array.from({ length: 21 }, (_, i) => `t${i}`).join(', ') } });
    expect(await within(dialog).findByText('Не больше 20 команд.')).toBeTruthy();
    expect(teams.getAttribute('aria-invalid')).toBe('true');
    click(send);
    // a name of 81 characters
    fireEvent.change(teams, { target: { value: `Backend, ${'к'.repeat(81)}` } });
    expect(await within(dialog).findByText('Название команды — не длиннее 80 символов.')).toBeTruthy();
    click(send);
    expect(source.calls).not.toContain('createInvite');

    fireEvent.change(teams, { target: { value: ' Backend, ML,, Backend ' } });
    await waitFor(() => { expect(within(dialog).queryByText(/Не больше|не длиннее/)).toBeNull(); });
    expect(teams.getAttribute('aria-invalid')).not.toBe('true');
    click(send);
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.invites.find((i) => i.email === 'team@padelapp.club')).toMatchObject({ teams: ['Backend', 'ML'] });

    // without teams the invite names none
    click(await screen.findByRole('button', { name: 'Пригласить' }));
    const second = await screen.findByRole('dialog', { name: 'Пригласить в команду' });
    fireEvent.change(within(second).getByLabelText(/Эл\. почта/), { target: { value: 'plain@padelapp.club' } });
    click(within(second).getByRole('button', { name: 'Отправить приглашение' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.invites.find((i) => i.email === 'plain@padelapp.club')).toMatchObject({ teams: [] });
  });

  it('T-249: the teams field speaks English', async () => {
    await team(createFakeTeamSource(), { role: 'owner', locale: 'en' });
    click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite to the team' });
    fireEvent.change(within(dialog).getByLabelText('Teams'), { target: { value: 'x'.repeat(81) } });
    expect(await within(dialog).findByText('A team name has at most 80 characters.')).toBeTruthy();
  });

  const limited = (retryAfter?: string) =>
    new ApiError({ code: 'rate_limited', status: 429, message: 'x', headers: new Headers(retryAfter === undefined ? {} : { 'Retry-After': retryAfter }) });
  async function resendLimited(error: ApiError, who: Who = OWNER) {
    const source = createFakeTeamSource({ fail: (c) => (c === 'resendInvite' ? error : null) });
    await team(source, who);
    click(await screen.findByRole('button', { name: who.locale === 'en' ? 'Send again: stas@padelapp.club' : 'Отправить ещё раз: stas@padelapp.club' }));
    const dialog = await screen.findByRole('dialog');
    click(within(dialog).getByRole('button', { name: who.locale === 'en' ? 'Send' : 'Отправить' }));
    return dialog;
  }

  it.each([
    ['60', 'Слишком много приглашений. Попробуйте через 1 минуту.'],
    ['7200', 'Слишком много приглашений. Попробуйте через 2 часа.'],
    ['30', 'Слишком много приглашений. Попробуйте через 30 секунд.'],
    [undefined, 'Слишком много приглашений. Попробуйте позже.'],
    ['NaN', 'Слишком много приглашений. Попробуйте позже.'],
    ['-5', 'Слишком много приглашений. Попробуйте позже.'],
    ['Wed, 21 Oct 2026 07:28:00 GMT', 'Слишком много приглашений. Попробуйте позже.'],
  ])('tells a resend refused with 429 (Retry-After %s) how long to wait', async (retryAfter, text) => {
    const dialog = await resendLimited(limited(retryAfter));
    expect(await within(dialog).findByText(text)).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/NaN|Не удалось выполнить действие/);
    // a definite refusal: the dialog stays open for another try
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('speaks English about the wait', async () => {
    const dialog = await resendLimited(limited('7200'), { role: 'owner', locale: 'en' });
    expect(await within(dialog).findByText('Too many invites. Try again in 2 hours.')).toBeTruthy();
  });

  it('tells the invite form the same when a new invite is refused with 429', async () => {
    const source = createFakeTeamSource({ fail: (c) => (c === 'createInvite' ? limited('60') : null) });
    await team(source);
    click(await screen.findByRole('button', { name: 'Пригласить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Пригласить в команду' });
    fireEvent.change(within(dialog).getByLabelText(/Эл\. почта/), { target: { value: 'new@padelapp.club' } });
    click(within(dialog).getByRole('button', { name: 'Отправить приглашение' }));
    expect(await within(dialog).findByText('Слишком много приглашений. Попробуйте через 1 минуту.')).toBeTruthy();
  });

  it('asks before resending and before revoking, and does nothing on cancel', async () => {
    const source = createFakeTeamSource();
    await team(source);
    click(await screen.findByRole('button', { name: 'Отправить ещё раз: stas@padelapp.club' }));
    let dialog = await screen.findByRole('dialog', { name: 'Отправить приглашение ещё раз?' });
    expect(dialog.textContent).toContain('stas@padelapp.club');
    click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.calls).not.toContain('resendInvite');

    click(screen.getByRole('button', { name: 'Отправить ещё раз: stas@padelapp.club' }));
    dialog = await screen.findByRole('dialog');
    click(within(dialog).getByRole('button', { name: 'Отправить' }));
    await waitFor(() => { expect(source.calls).toContain('resendInvite'); });
    // the link is new: the invite is pending now
    await waitFor(() => { expect(within(rowOf('stas@padelapp.club')).getByText('Ожидает')).toBeTruthy(); });

    click(screen.getByRole('button', { name: 'Отозвать: dima@padelapp.club' }));
    dialog = await screen.findByRole('alertdialog', { name: 'Отозвать приглашение?' });
    click(within(dialog).getByRole('button', { name: 'Отозвать' }));
    await waitFor(() => { expect(screen.queryByText('dima@padelapp.club')).toBeNull(); });
    expect(source.invites.map((i) => i.email)).toEqual(['stas@padelapp.club']);
  });

  it('shows an empty state and an error with a retry for the invites', async () => {
    await team(createFakeTeamSource({ invites: [] }));
    expect(await screen.findByText('Приглашений нет')).toBeTruthy();
    cleanup();
    let fail = true;
    await team(createFakeTeamSource({ fail: (c) => (c === 'listInvites' && fail ? new Error('x') : null) }));
    expect(await screen.findByText('Не удалось загрузить список')).toBeTruthy();
    fail = false;
    click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('dima@padelapp.club')).toBeTruthy();
  });
});

describe('API tokens', () => {
  it('is for owner and admin only: nothing is requested for anybody else', async () => {
    for (const role of ['engineer', 'viewer']) {
      const source = createFakeTeamSource();
      await tokensPage(source, { role });
      expect(screen.getByText('API-токены доступны владельцу и админу.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Новый токен' })).toBeNull();
      expect(source.calls).not.toContain('listTokens');
      cleanup();
    }
  });

  it('lists tokens with scopes, last use and expiry; marks an expired one', async () => {
    const tokens = sampleTokens(Date.now()).map((t, i) => (i === 3 ? { ...t, expires_at: '2020-01-01T00:00:00Z' } : t));
    await tokensPage(createFakeTeamSource({ tokens }));
    const table = await screen.findByRole('table', { name: 'API-токены' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Токен', 'Права', 'Использован', 'Срок действия', 'Действия']);
    const tf = rowOf('Terraform');
    expect(within(tf).getByText('services:write')).toBeTruthy();
    expect(within(tf).getByText('бессрочно')).toBeTruthy();
    expect(within(tf).getByText(/создал Аня Ковалёва/)).toBeTruthy();
    expect(within(rowOf('Скрипт поддержки')).getByText('истёк')).toBeTruthy();
    expect(screen.getByText('4 токена')).toBeTruthy();
  });

  it('shows the empty state with the way forward', async () => {
    await tokensPage(createFakeTeamSource({ tokens: [] }));
    expect(await screen.findByText('Токенов пока нет')).toBeTruthy();
    click(screen.getAllByRole('button', { name: 'Новый токен' })[1]!);
    expect(await screen.findByRole('dialog', { name: 'Новый токен' })).toBeTruthy();
  });

  it('validates the form: name, scopes', async () => {
    const source = createFakeTeamSource();
    await tokensPage(source);
    click(await screen.findByRole('button', { name: 'Новый токен' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новый токен' });
    click(within(dialog).getByRole('button', { name: 'Создать токен' }));
    expect(await within(dialog).findByText('Дайте токену название.')).toBeTruthy();
    expect(await within(dialog).findByText('Выберите хотя бы одно право.')).toBeTruthy();
    expect(source.calls).not.toContain('createToken');
  });

  it('revokes after a confirmation', async () => {
    const source = createFakeTeamSource();
    await tokensPage(source);
    click(await screen.findByRole('button', { name: 'Отозвать: Terraform' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Отозвать токен «Terraform»?' });
    click(within(dialog).getByRole('button', { name: 'Отозвать токен' }));
    await waitFor(() => { expect(screen.queryByText('Terraform')).toBeNull(); });
    expect(source.tokens.some((t) => t.id === 'tok-tf')).toBe(false);
  });

  it('shows the token once and then it is gone from the DOM, the cache, the URL, the storage and the logs (acceptance 2)', async () => {
    const SECRET = 'dz_live_Zk3VERYsecret9QwErTy0000';
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'debug')];
    const source = createFakeTeamSource({ tokenValue: SECRET });
    const app = await tokensPage(source);

    const trigger = await screen.findByRole('button', { name: 'Новый токен' });
    trigger.focus();
    click(trigger);
    const form = await screen.findByRole('dialog', { name: 'Новый токен' });
    fireEvent.change(within(form).getByLabelText(/Название/), { target: { value: 'GitHub Actions' } });
    click(within(form).getByRole('checkbox', { name: /deploys:write/ }));
    fireEvent.change(within(form).getByRole('combobox', { name: 'Срок действия' }), { target: { value: '90' } });
    click(within(form).getByRole('button', { name: 'Создать токен' }));

    // shown once, with a copy button and a clear warning
    const reveal = await screen.findByRole('dialog', { name: 'Токен создан' });
    expect(reveal.textContent).toContain(SECRET);
    expect(within(reveal).getByRole('button', { name: 'Копировать' })).toBeTruthy();
    expect(within(reveal).getByRole('alert').textContent).toContain('больше нельзя будет увидеть');
    const created = source.tokens.find((t) => t.name === 'GitHub Actions');
    expect(created?.scopes).toEqual(['deploys:write']);
    expect(created?.expires_at).not.toBeNull();
    // while it is open, nothing but the dialog holds it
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
    expect(JSON.stringify(source.tokens)).not.toContain(SECRET);

    click(within(reveal).getByRole('button', { name: 'Готово, токен сохранён' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });

    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(document.body.textContent).not.toContain(SECRET);
    expect(everything()).not.toContain(SECRET);
    for (const spy of logs) expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET);
    // the list shows the prefix, not the value, and focus is back where it was
    expect(await screen.findByText('GitHub Actions')).toBeTruthy();
    expect(document.activeElement).toBe(trigger);
    // opening the form again does not bring it back
    click(trigger);
    await screen.findByRole('dialog', { name: 'Новый токен' });
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it('keeps the form open with a "may have been created" error when creation fails with a 500 (no token, nothing shown)', async () => {
    const source = createFakeTeamSource({ fail: (c) => (c === 'createToken' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    await tokensPage(source);
    click(await screen.findByRole('button', { name: 'Новый токен' }));
    const form = await screen.findByRole('dialog', { name: 'Новый токен' });
    fireEvent.change(within(form).getByLabelText(/Название/), { target: { value: 'X' } });
    click(within(form).getByRole('checkbox', { name: /deploys:write/ }));
    click(within(form).getByRole('button', { name: 'Создать токен' }));
    expect(await within(form).findByText(MAYBE_CREATED)).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Токен создан' })).toBeNull();
  });
});

describe('API tokens: the edges', () => {
  async function fillAndCreate(): Promise<void> {
    click(await screen.findByRole('button', { name: 'Новый токен' }));
    const form = await screen.findByRole('dialog', { name: 'Новый токен' });
    fireEvent.change(within(form).getByLabelText(/Название/), { target: { value: 'X' } });
    click(within(form).getByRole('checkbox', { name: /deploys:write/ }));
    click(within(form).getByRole('button', { name: 'Создать токен' }));
  }

  it('does not lose the token to a stray Escape: it only reminds, "Готово" closes', async () => {
    await tokensPage(createFakeTeamSource({ tokenValue: 'dz_esc_value_123456' }));
    await fillAndCreate();
    const reveal = await screen.findByRole('dialog', { name: 'Токен создан' });
    fireEvent.keyDown(document.activeElement ?? reveal, { key: 'Escape' });
    expect(await within(reveal).findByText(/Окно закрывается кнопкой/)).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Токен создан' }).textContent).toContain('dz_esc_value_123456');
    click(within(reveal).getByRole('button', { name: 'Готово, токен сохранён' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });

  it('says so when the clipboard refuses', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('denied')) } });
    await tokensPage(createFakeTeamSource({ tokenValue: 'dz_clip_value_123456' }));
    await fillAndCreate();
    const reveal = await screen.findByRole('dialog', { name: 'Токен создан' });
    click(within(reveal).getByRole('button', { name: 'Копировать' }));
    expect(await within(reveal).findByText(/Не удалось скопировать/)).toBeTruthy();
  });

  it('when the answer is lost, refreshes the list and says a token may have been created', async () => {
    const lost = new ApiError({ code: 'invalid_response', status: 200, message: 'unreadable', mayHaveBeenApplied: true });
    const source = createFakeTeamSource({ fail: (c) => (c === 'createToken' ? lost : null) });
    await tokensPage(source);
    await screen.findByText('Terraform');
    const before = source.calls.filter((c) => c === 'listTokens').length;
    await fillAndCreate();
    expect(await screen.findByText(/токен мог быть создан/)).toBeTruthy();
    await waitFor(() => { expect(source.calls.filter((c) => c === 'listTokens').length).toBeGreaterThan(before); });
  });

  it('an unreadable 4xx answer is a definite refusal: the exact failure text, no "may have been created"', async () => {
    const refused = new ApiError({ code: 'invalid_response', status: 400, message: 'unreadable', mayHaveBeenApplied: false });
    await tokensPage(createFakeTeamSource({ fail: (c) => (c === 'createToken' ? refused : null) }));
    await screen.findByText('Terraform');
    await fillAndCreate();
    expect(await screen.findByText('Не удалось выполнить действие. Попробуйте ещё раз.')).toBeTruthy();
    expect(screen.queryByText(/токен мог быть создан/)).toBeNull();
  });

  const transport = (name: string): Error => Object.assign(new Error(name), { name, mayHaveBeenApplied: true });
  it.each([
    ['an unreadable 502 (HTML body)', new ApiError({ code: 'invalid_response', status: 502, message: 'html' })],
    ['an unreadable 504 (HTML body)', new ApiError({ code: 'invalid_response', status: 504, message: 'html' })],
    ['a readable 500 JSON error', new ApiError({ code: 'internal', status: 500, message: 'x' })],
    ['a 408', new ApiError({ code: 'unknown_code', status: 408, message: 'x' })],
    ['idempotency_in_progress', new ApiError({ code: 'idempotency_in_progress', status: 409, message: 'x' })],
    ['a network error', transport('NetworkError')],
    ['a timeout', transport('TimeoutError')],
  ])('%s: says the token may have been created', async (_name, error) => {
    await tokensPage(createFakeTeamSource({ fail: (c) => (c === 'createToken' ? error : null) }));
    await screen.findByText('Terraform');
    await fillAndCreate();
    expect(await screen.findByText(MAYBE_CREATED)).toBeTruthy();
  });

  it('marks a token whose author left as not working', async () => {
    const tokens = sampleTokens(Date.now()).map((t, i) => (i === 1 ? { ...t, created_by: null } : t));
    await tokensPage(createFakeTeamSource({ tokens }));
    const row = await screen.findByText('Terraform').then((el) => el.closest('tr')!);
    expect(within(row).getByText('не работает')).toBeTruthy();
    expect(within(row).getByText(/автор покинул компанию/)).toBeTruthy();
  });
});

describe('invites listed by sample data stay consistent', () => {
  it('has one pending and one expired invite', () => {
    const [a, b] = sampleInvites(Date.now());
    expect(Date.parse(a!.expires_at)).toBeGreaterThan(Date.now());
    expect(Date.parse(b!.expires_at)).toBeLessThan(Date.now());
  });
});
