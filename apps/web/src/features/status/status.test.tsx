import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeStatusPages, SAMPLE_PAGES, SAMPLE_PREVIEW, type FakeOptions } from './fake';
import { mount, type Who } from './harness.test-utils';
import { StatusView, canManageDomain, canManagePage } from './StatusPage';
import { domainState } from './domain';
import { conflictFields, draftFromPage, isValid, patchOf, rebaseDraft, validate } from './draft';
import { saveFailureOf } from './Editor';
import { componentsSignature, liveStateOf } from './Preview';
import { challengeIsFor, CNAME_TARGET, parsePage, parsePreview, readToggles, takenField, writeToggles, type PageRow } from './source';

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
const type = (el: HTMLElement, value: string) => { fireEvent.change(el, { target: { value } }); };
const PAGE = SAMPLE_PAGES[0] as PageRow;
const pending: PageRow = { ...PAGE, domainVerifiedAt: null };

async function open(pages: readonly PageRow[] = SAMPLE_PAGES, who: Who = OWNER, options: FakeOptions = {}) {
  const source = createFakeStatusPages(pages, options);
  const app = await mount(<StatusView source={source} />, who);
  await screen.findByRole('heading', { level: 1, name: who.locale === 'en' ? 'Status page' : 'Статус-страница' });
  return { source, app };
}
const nameInput = () => screen.findByRole<HTMLInputElement>('textbox', { name: /^(Название|Name)$/ });

describe('P1 editor and live preview', () => {
  it('shows the page: fields, components with services, options, a quiet verified domain', async () => {
    await open();
    expect((await nameInput()).value).toBe('PadelApp Status');
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: /Домен/ }).value).toBe('status.padelapp.club');
    expect(screen.getByText(`Домен подтверждён · CNAME → ${CNAME_TARGET} · SSL выпускается автоматически`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Проверить домен' })).toBeNull();
    expect(screen.getAllByRole('textbox', { name: 'Название компонента' })).toHaveLength(5);
    expect(await screen.findByRole('button', { name: /Сервисы компонента Приложение и вход: auth, sso, oauth/ })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Менять статус компонента автоматически по инциденту' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('switch', { name: 'Показывать время ответа' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Опубликовать' }).disabled).toBe(true);
  });

  it('updates the preview while typing, before anything is saved', async () => {
    await open();
    const frame = await screen.findByTestId('status-preview');
    expect(within(frame).getByText('PadelApp Status')).toBeTruthy();
    type(await nameInput(), 'Новое имя');
    expect(within(frame).getByText('Новое имя')).toBeTruthy();
    const first = screen.getAllByRole('textbox', { name: 'Название компонента' })[0] as HTMLInputElement;
    type(first, 'Вход');
    expect(within(frame).getByText('Вход')).toBeTruthy();
    expect(screen.getByText('Есть неопубликованные изменения.')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Опубликовать' }).disabled).toBe(false);
    click(screen.getByRole('switch', { name: 'Подписки по email и Telegram' }));
    expect(within(frame).queryByText('Подписаться')).toBeNull();
  });

  it('shows the state, uptime and the maintenance notice of the feed; the quiet state of a healthy component is not named', async () => {
    await open();
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText('Недоступен');
    expect(within(frame).getByText('Деградация')).toBeTruthy();
    expect(within(frame).getByText('Плановые работы 4 дек, 02:00–02:30')).toBeTruthy();
    expect(within(frame).queryByText('Работает')).toBeNull();
    expect(within(frame).getAllByRole('img').length).toBe(5);
    // response time follows its switch
    expect(within(frame).queryByText('120 мс')).toBeNull();
    click(screen.getByRole('switch', { name: 'Показывать время ответа' }));
    expect(within(frame).getByText('120 мс')).toBeTruthy();
  });

  it('draws user text as text only: no markup, no frames, nothing from another origin', async () => {
    const evil = '<img src="https://evil.example/x.png" onerror="alert(1)"><iframe src="https://evil.example"></iframe>';
    const pages = [{ ...PAGE, name: evil, components: [{ id: 'cmp-api', name: '<b>API</b>', serviceIds: [] }] }];
    const preview = { notice: { title: '<script>x()</script>', body: evil }, components: new Map(), incidents: [{ id: 'i', title: evil, updates: [{ id: 'u', at: 'not a date', body: '<a href="https://evil.example">update</a>' }] }] };
    await open(pages, OWNER, { preview });
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText('<script>x()</script>');
    expect(frame.querySelector('img, iframe, script, a, b, link')).toBeNull();
    expect(within(frame).getByText('<b>API</b>')).toBeTruthy();
    expect(within(frame).getByText('<a href="https://evil.example">update</a>')).toBeTruthy();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('keeps a hostile component id as a plain key', () => {
    const feed = parsePreview(JSON.parse('{"components":{"__proto__":{"state":"degraded"}}}'));
    expect(feed.components.get('__proto__')?.state).toBe('degraded');
    expect(Object.keys(Object.prototype)).toEqual([]);
  });

  it('reads an unknown component state of a newer server as "no data", never as healthy', () => {
    const feed = parsePreview({ components: { c: { state: 'on_fire', uptime: 99, days: ['operational', 'on_fire'] } } });
    expect(feed.components.get('c')?.state).toBe('unknown');
    expect(feed.components.get('c')?.days).toEqual(['operational', 'unknown']);
  });

  it('reorders a component with buttons and removes one', async () => {
    await open();
    await nameInput();
    click(screen.getByRole('button', { name: 'Поднять компонент API' }));
    const names = () => screen.getAllByRole('textbox', { name: 'Название компонента' }).map((i) => (i as HTMLInputElement).value);
    expect(names().slice(0, 2)).toEqual(['API', 'Приложение и вход']);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Поднять компонент API' }).disabled).toBe(true);
    click(screen.getByRole('button', { name: 'Убрать компонент Почта' }));
    expect(names()).toHaveLength(4);
  });

  it('picks services of a component in a dialog and applies them on Done only', async () => {
    await open();
    await screen.findByRole('button', { name: /Сервисы компонента API: gateway/ });
    click(screen.getByRole('button', { name: /Сервисы компонента API: gateway/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Сервисы компонента «API»' });
    click(await within(dialog).findByRole('checkbox', { name: 'mailer' }));
    click(within(dialog).getByRole('button', { name: 'Отмена' }));
    expect(screen.getByRole('button', { name: /Сервисы компонента API: gateway\./ })).toBeTruthy();
    click(screen.getByRole('button', { name: /Сервисы компонента API: gateway/ }));
    const again = await screen.findByRole('dialog');
    click(await within(again).findByRole('checkbox', { name: 'mailer' }));
    click(within(again).getByRole('button', { name: 'Готово' }));
    expect(screen.getByRole('button', { name: /Сервисы компонента API: gateway, mailer/ })).toBeTruthy();
  });

  it('adds a component and focuses its name', async () => {
    await open();
    await nameInput();
    click(screen.getByRole('button', { name: 'Компонент' }));
    const inputs = screen.getAllByRole('textbox', { name: 'Название компонента' });
    expect(inputs).toHaveLength(6);
    expect(document.activeElement).toBe(inputs[5]);
  });
});

describe('P1 publishing', () => {
  it('sends only what changed and clears the draft state', async () => {
    const { source } = await open();
    type(await nameInput(), '  Dozor Status ');
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Статус-страница опубликована.');
    expect(source.lastPatch()).toEqual({ name: 'Dozor Status' });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Опубликовать' }).disabled).toBe(true);
  });

  it('shows field errors and sends nothing for an invalid slug or an empty component name', async () => {
    const { source } = await open();
    type(await screen.findByRole('textbox', { name: /Адрес/ }), 'Bad Slug');
    type(screen.getAllByRole('textbox', { name: 'Название компонента' })[0] as HTMLElement, '  ');
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    expect(await screen.findByText(/От 3 до 40 символов/)).toBeTruthy();
    expect(screen.getByText('Название компонента: от 1 до 120 символов')).toBeTruthy();
    expect(source.calls).not.toContain('update');
  });

  it('names a taken address and keeps the draft', async () => {
    const other: PageRow = { ...PAGE, id: 'sp-2', slug: 'taken', name: 'Other' };
    await open([PAGE, other]);
    type(await screen.findByRole('textbox', { name: /Адрес/ }), 'taken');
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Такой адрес уже занят. Выберите другой.');
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: /Адрес/ }).value).toBe('taken');
  });

  it('says "may already be saved" after an unknown outcome, keeps the draft and refreshes the data', async () => {
    let failing = true;
    const { source } = await open(SAMPLE_PAGES, OWNER, { fail: (a) => (a === 'update' && failing ? new ApiError({ code: 'unknown_code', status: 503, message: 'x' }) : null) });
    type(await nameInput(), 'Другое');
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText(/возможно, изменения уже сохранены/);
    expect((await nameInput()).value).toBe('Другое');
    await waitFor(() => { expect(source.calls.filter((c) => c === 'list').length).toBeGreaterThan(1); });
    failing = false;
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Статус-страница опубликована.');
  });

  it('discards the changes', async () => {
    await open();
    type(await nameInput(), 'Другое');
    click(screen.getByRole('button', { name: 'Отменить изменения' }));
    expect((await nameInput()).value).toBe('PadelApp Status');
  });
});

describe('P1 custom domain', () => {
  it('pending: shows the CNAME target and the TXT proof of the page answer before any check (T-273); a missing record is a failure', async () => {
    const { source } = await open([pending]);
    await screen.findByText(`Ожидает проверки: создайте CNAME на ${CNAME_TARGET} и запись подтверждения TXT`);
    expect(screen.getByText(/CNAME\s+status\.padelapp\.club\s+→\s+status\.dozor\.run/)).toBeTruthy();
    expect(screen.getByText(/^TXT\s+_dozor-verification\.status\.padelapp\.club\s+dozor-verification=demo-token$/)).toBeTruthy();
    expect(source.calls).not.toContain('verify');
    click(screen.getByRole('button', { name: 'Проверить домен' }));
    await screen.findByText(/^Запись подтверждения TXT не найдена/);
    expect(screen.getByText(/TXT\s+_dozor-verification\.status\.padelapp\.club/)).toBeTruthy();
    expect(source.calls).toContain('verify');
  });

  it('a page answer without the proof (an older server): the TXT record is promised after the check, then shown from the check', async () => {
    await open([{ ...pending, domainChallenge: null }]);
    await screen.findByText('Запись появится после первой проверки.');
    expect(screen.queryByText(/^TXT\s/)).toBeNull();
    click(screen.getByRole('button', { name: 'Проверить домен' }));
    await screen.findByText(/^TXT\s+_dozor-verification\.status\.padelapp\.club\s+dozor-verification=demo-token$/);
    expect(screen.queryByText('Запись появится после первой проверки.')).toBeNull();
  });

  it('a verified domain shows no DNS records and no check', async () => {
    await open();
    await nameInput();
    expect(screen.queryByText(/^TXT\s/)).toBeNull();
    expect(screen.queryByText('Запись DNS')).toBeNull();
  });

  it('a proof read for the old domain is not shown for a new one', async () => {
    const { source, app } = await open([{ ...pending, domainChallenge: null }]);
    click(await screen.findByRole('button', { name: 'Проверить домен' }));
    await screen.findByText(/^TXT\s+_dozor-verification\.status\.padelapp\.club/);
    // somebody else moves the page to another domain; that page answer has no proof (an older server)
    source.external(PAGE.id, (r) => ({ ...r, customDomain: 'other.example.com', domainVerifiedAt: null, domainChallenge: null }));
    await app.app.queryClient.invalidateQueries();
    await screen.findByText(/CNAME\s+other\.example\.com\s+→/);
    expect(screen.queryByText(/^TXT\s/)).toBeNull();
    expect(screen.getByText('Запись появится после первой проверки.')).toBeTruthy();
  });

  it('failed, then verified once the record exists', async () => {
    const { source } = await open([pending]);
    click(await screen.findByRole('button', { name: 'Проверить домен' }));
    await screen.findByText(/^Запись подтверждения TXT не найдена/);
    source.dnsReady(true);
    click(screen.getByRole('button', { name: 'Проверить домен' }));
    await screen.findByText(`Домен подтверждён · CNAME → ${CNAME_TARGET} · SSL выпускается автоматически`);
    expect(screen.queryByRole('button', { name: 'Проверить домен' })).toBeNull();
  });

  it('a domain verified by another company is a conflict on verify', async () => {
    await open([pending], OWNER, { takenDomains: ['status.padelapp.club'] });
    click(await screen.findByRole('button', { name: 'Проверить домен' }));
    await screen.findByText('Этот домен уже подтверждён другой компанией.');
  });

  it('an edited domain must be published before it can be checked; its state resets', async () => {
    const { source } = await open();
    type(await screen.findByRole('textbox', { name: /Домен/ }), 'Status.Example.com');
    await screen.findByText('Домен изменён. Опубликуйте страницу, затем проверьте домен.');
    expect(screen.queryByRole('button', { name: 'Проверить домен' })).toBeNull();
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Статус-страница опубликована.');
    expect(source.lastPatch()).toEqual({ customDomain: 'status.example.com' });
    await screen.findByText(`Ожидает проверки: создайте CNAME на ${CNAME_TARGET} и запись подтверждения TXT`);
  });

  it('rejects a malformed domain without sending it', async () => {
    const { source } = await open();
    type(await screen.findByRole('textbox', { name: /Домен/ }), 'not a domain');
    expect(screen.getByText('Введите имя домена, например status.example.com')).toBeTruthy();
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    expect(source.calls).not.toContain('update');
  });

  it('domain states are derived from the page and the last check', () => {
    expect(domainState({ customDomain: null, domainVerifiedAt: null }, false)).toBe('none');
    expect(domainState({ customDomain: 'a.example.com', domainVerifiedAt: null }, false)).toBe('pending');
    expect(domainState({ customDomain: 'a.example.com', domainVerifiedAt: null }, true)).toBe('failed');
    expect(domainState({ customDomain: 'a.example.com', domainVerifiedAt: '2026-11-20T10:00:00Z' }, true)).toBe('verified');
  });
});

describe('P1 rights (Q-51)', () => {
  it('a viewer sees the page read-only: no publish, no add, no verify', async () => {
    await open([pending], { role: 'viewer' });
    await screen.findByText('Только просмотр');
    expect((await nameInput()).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Опубликовать' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Компонент' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Проверить домен' })).toBeNull();
    expect(screen.getByRole('switch', { name: 'Показывать время ответа' }).hasAttribute('disabled')).toBe(true);
  });

  it('a member limited to some environments views only, whatever the role', async () => {
    await open(SAMPLE_PAGES, { role: 'admin', unrestrictedScope: false });
    await screen.findByText('Только просмотр');
    expect(screen.queryByRole('button', { name: 'Опубликовать' })).toBeNull();
  });

  it('an engineer edits the page but not the domain', async () => {
    await open([pending], { role: 'engineer' });
    expect((await nameInput()).disabled).toBe(false);
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: /Домен/ }).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Проверить домен' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Опубликовать' })).toBeTruthy();
  });

  it('deny by default: an unknown role may do nothing', () => {
    expect(canManagePage('superuser', true)).toBe(false);
    expect(canManagePage(undefined, true)).toBe(false);
    expect(canManagePage('owner', undefined)).toBe(false);
    expect(canManageDomain('engineer', true)).toBe(false);
    expect(canManageDomain('admin', true)).toBe(true);
  });
});

describe('P1 states and languages', () => {
  it('loading, then the empty state with a create dialog for an engineer', async () => {
    const source = createFakeStatusPages([], { delayMs: 5 });
    await mount(<StatusView source={source} />, OWNER);
    expect(await screen.findByText('Загружаем статус-страницы…')).toBeTruthy();
    await screen.findByText('Статус-страниц пока нет');
    click(screen.getByRole('button', { name: 'Создать страницу' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новая статус-страница' });
    type(within(dialog).getByRole('textbox', { name: /Название/ }), 'My Status');
    expect(within(dialog).getByRole<HTMLInputElement>('textbox', { name: /Адрес/ }).value).toBe('my-status');
    click(within(dialog).getByRole('button', { name: 'Создать' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect((await nameInput()).value).toBe('My Status');
  });

  it('an empty list for a viewer offers no creation', async () => {
    await open([], { role: 'viewer' });
    await screen.findByText('Статус-страниц пока нет');
    expect(screen.queryByRole('button', { name: 'Создать страницу' })).toBeNull();
  });

  it('an error of the list has a retry', async () => {
    let failing = true;
    const source = createFakeStatusPages(SAMPLE_PAGES, { fail: (a) => (a === 'list' && failing ? new ApiError({ code: 'unknown_code', status: 500, message: 'x' }) : null) });
    await mount(<StatusView source={source} />, OWNER);
    const retry = await screen.findByRole('button', { name: 'Повторить' });
    failing = false;
    click(retry);
    await screen.findByRole('heading', { level: 1, name: 'Статус-страница' });
    expect((await nameInput()).value).toBe('PadelApp Status');
  });

  it('a failed preview keeps the editor and the draft names visible, with a retry', async () => {
    let failing = true;
    await open(SAMPLE_PAGES, OWNER, { fail: (a) => (a === 'preview' && failing ? new ApiError({ code: 'unknown_code', status: 500, message: 'x' }) : null) });
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText(/Не удалось загрузить состояние/, undefined);
    expect(within(frame).getByText('Почта')).toBeTruthy();
    failing = false;
    click(within(frame).getByRole('button', { name: 'Повторить' }));
    await within(frame).findByText('Недоступен');
  });

  it('English', async () => {
    await open(SAMPLE_PAGES, { role: 'owner', locale: 'en' });
    expect(await screen.findByRole('button', { name: 'Publish' })).toBeTruthy();
    expect(screen.getByText('Components → services')).toBeTruthy();
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText('Major outage');
    expect(screen.getByText(`Domain verified · CNAME → ${CNAME_TARGET} · SSL is issued automatically`)).toBeTruthy();
  });

  it.each([768, 390])('works at %i px: the same editor and preview', async (width) => {
    await open(SAMPLE_PAGES, { role: 'owner', width });
    expect((await nameInput()).value).toBe('PadelApp Status');
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText('Недоступен');
    expect(screen.getByRole('button', { name: 'Опубликовать' })).toBeTruthy();
  });
});

describe('P1 lost update and leaving', () => {
  const refetch = (app: Awaited<ReturnType<typeof open>>['app']) => app.app.queryClient.invalidateQueries();

  it('a refetch that changed the name does not revert the components being edited, and publishing does not write the old name back', async () => {
    const { source, app } = await open();
    await nameInput();
    type(screen.getAllByRole('textbox', { name: 'Название компонента' })[0] as HTMLElement, 'Вход');
    source.external(PAGE.id, (r) => ({ ...r, name: 'Renamed elsewhere' }));
    await refetch(app);
    await screen.findByText('Страница изменена в другом месте');
    expect((await nameInput()).value).toBe('Renamed elsewhere');
    expect(screen.getAllByRole<HTMLInputElement>('textbox', { name: 'Название компонента' })[0]?.value).toBe('Вход');
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Статус-страница опубликована.');
    const patch = source.lastPatch();
    expect(patch?.name).toBeUndefined();
    expect(patch?.components?.[0]?.name).toBe('Вход');
    expect((await nameInput()).value).toBe('Renamed elsewhere');
  });

  it('a changed domain elsewhere is followed; an engineer who cannot change the domain is not stuck', async () => {
    const { source, app } = await open([PAGE], { role: 'engineer' });
    type(await nameInput(), 'Мой заголовок');
    source.external(PAGE.id, (r) => ({ ...r, customDomain: 'new.example.com', domainVerifiedAt: null }));
    await refetch(app);
    await waitFor(() => { expect(screen.getByRole<HTMLInputElement>('textbox', { name: /Домен/ }).value).toBe('new.example.com'); });
    const publish = screen.getByRole<HTMLButtonElement>('button', { name: 'Опубликовать' });
    expect(publish.disabled).toBe(false);
    click(publish);
    await screen.findByText('Статус-страница опубликована.');
    expect(source.lastPatch()).toEqual({ name: 'Мой заголовок' });
  });

  it('both sides change the same field: the banner names it, the edit stays, and "keep my edits" publishes it', async () => {
    const { source, app } = await open();
    type(await nameInput(), 'Мой заголовок');
    source.external(PAGE.id, (r) => ({ ...r, name: 'Чужой' }));
    await refetch(app);
    await screen.findByText(/Изменено и у вас, и в другом месте: название\./);
    expect((await nameInput()).value).toBe('Мой заголовок');
    click(screen.getByRole('button', { name: 'Оставить мои правки' }));
    expect(screen.queryByText('Страница изменена в другом месте')).toBeNull();
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Статус-страница опубликована.');
    expect(source.lastPatch()).toEqual({ name: 'Мой заголовок' });
  });

  it('a save that was applied but whose answer was lost raises no false banner', async () => {
    const { source } = await open(SAMPLE_PAGES, OWNER, { failAfter: (a) => (a === 'update' ? new ApiError({ code: 'unknown_code', status: 503, message: 'x' }) : null) });
    type(await nameInput(), 'Другое');
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText(/возможно, изменения уже сохранены/);
    await waitFor(() => { expect(source.calls.filter((c) => c === 'list').length).toBeGreaterThan(1); });
    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Опубликовать' }).disabled).toBe(true); });
    expect(screen.queryByText('Страница изменена в другом месте')).toBeNull();
    expect((await nameInput()).value).toBe('Другое');
  });

  it('"load the latest version" drops the edits', async () => {
    const { source, app } = await open();
    type(await nameInput(), 'Мой заголовок');
    source.external(PAGE.id, (r) => ({ ...r, name: 'Чужой' }));
    await refetch(app);
    click(await screen.findByRole('button', { name: 'Загрузить свежую версию' }));
    expect((await nameInput()).value).toBe('Чужой');
    expect(screen.queryByText('Страница изменена в другом месте')).toBeNull();
  });

  it('says why publishing is blocked', async () => {
    await open();
    type(await screen.findByRole('textbox', { name: /Адрес/ }), 'Bad Slug');
    expect(screen.getByText('Публикация недоступна: исправьте отмеченные поля.')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Опубликовать' }).disabled).toBe(true);
  });

  it('asks before leaving with unpublished changes; Stay is focused and keeps the draft', async () => {
    const { app } = await open();
    type(await nameInput(), 'Черновик');
    void app.app.router.navigate({ to: '/other' });
    const dialog = await screen.findByRole('alertdialog', { name: 'Выйти без публикации?' });
    const stay = within(dialog).getByRole('button', { name: 'Остаться' });
    // The dialog moves the focus in an effect after it is in the DOM (ModalSurface): on a loaded machine the effect may run after
    // findByRole has resolved, so the focus is awaited, still on exactly this button.
    await waitFor(() => { expect(document.activeElement).toBe(stay); });
    click(stay);
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect((await nameInput()).value).toBe('Черновик');
    void app.app.router.navigate({ to: '/other' });
    click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Выйти и потерять изменения' }));
    await screen.findByText('Другая страница');
  });

  it('does not ask when leaving right after a save (the dirty flag is already cleared)', async () => {
    const { app } = await open();
    type(await nameInput(), 'Новое имя');
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Статус-страница опубликована.');
    void app.app.router.navigate({ to: '/other' });
    await screen.findByText('Другая страница');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('does not ask when nothing changed', async () => {
    const { app } = await open();
    await nameInput();
    void app.app.router.navigate({ to: '/other' });
    await screen.findByText('Другая страница');
  });

  it('asks before switching to another page while the draft is dirty', async () => {
    const { source } = await open([PAGE, { ...PAGE, id: 'sp-2', name: 'Second', slug: 'second' }]);
    type(await nameInput(), 'Черновик');
    fireEvent.change(screen.getByRole('combobox', { name: 'Статус-страница' }), { target: { value: 'sp-2' } });
    const dialog = await screen.findByRole('alertdialog');
    click(within(dialog).getByRole('button', { name: 'Остаться' }));
    expect((await nameInput()).value).toBe('Черновик');
    fireEvent.change(screen.getByRole('combobox', { name: 'Статус-страница' }), { target: { value: 'sp-2' } });
    click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Выйти и потерять изменения' }));
    await waitFor(() => { expect(screen.getByRole<HTMLInputElement>('textbox', { name: /^Название$/ }).value).toBe('Second'); });
    expect(source.calls).not.toContain('update');
  });

  it('reloads the preview after a save', async () => {
    const { source } = await open();
    await screen.findByTestId('status-preview');
    await waitFor(() => { expect(source.calls.filter((c) => c === 'preview')).toHaveLength(1); });
    type(await nameInput(), 'Другое');
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await waitFor(() => { expect(source.calls.filter((c) => c === 'preview')).toHaveLength(2); });
  });
});

describe('T-347: P1 per the mockup, draft and published', () => {
  const tag = () => screen.getByTestId('status-published');
  const dt = () => {
    const data = new Map<string, string>();
    return { effectAllowed: '', dropEffect: '', setData: (k: string, v: string) => { data.set(k, v); }, getData: (k: string) => data.get(k) ?? '', setDragImage: () => undefined };
  };
  const names = () => screen.getAllByRole<HTMLInputElement>('textbox', { name: 'Название компонента' }).map((i) => i.value);

  it('name and domain stand side by side; the address is below the domain state', async () => {
    await open();
    const name = await nameInput();
    const domain = screen.getByRole('textbox', { name: /Домен/ });
    const row = name.closest('.status-two');
    expect(row).not.toBeNull();
    expect(row?.contains(domain)).toBe(true);
    expect(row?.contains(screen.getByRole('textbox', { name: /Адрес/ }))).toBe(false);
  });

  it('the tag says published while the editor holds the saved page, and unpublished changes while it holds a draft', async () => {
    await open();
    await nameInput();
    expect(tag().textContent).toBe('опубликована');
    expect(tag().className).not.toMatch(/accent/);
    type(await nameInput(), 'Черновик');
    expect(tag().textContent).toBe('есть неопубликованные изменения');
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Статус-страница опубликована.');
    expect(tag().textContent).toBe('опубликована');
    type(await nameInput(), 'Ещё');
    click(screen.getByRole('button', { name: 'Отменить изменения' }));
    expect(tag().textContent).toBe('опубликована');
  });

  it('no tag while loading, on an error or with no page', async () => {
    await open([]);
    await screen.findByText('Статус-страниц пока нет');
    expect(screen.queryByTestId('status-published')).toBeNull();
  });

  it('the preview is drawn from the draft: order, a new component and changed services have no borrowed state', async () => {
    await open();
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText('Недоступен');
    const items = () => within(frame).getAllByRole('listitem').map((li) => li.textContent);
    // the order of the draft
    click(screen.getByRole('button', { name: 'Поднять компонент API' }));
    expect(items()[0]).toMatch(/^API/);
    // a new component: no state until published
    click(screen.getByRole('button', { name: 'Компонент' }));
    type(screen.getAllByRole('textbox', { name: 'Название компонента' })[5] as HTMLElement, 'Биллинг');
    expect(within(frame).getByText('Биллинг').closest('li')?.textContent).toMatch(/состояние появится после публикации/);
    // API is down on the saved services; with other services in the draft its state is not that of gateway
    click(screen.getByRole('button', { name: /Сервисы компонента API: gateway/ }));
    const dialog = await screen.findByRole('dialog');
    click(await within(dialog).findByRole('checkbox', { name: 'gateway' }));
    click(await within(dialog).findByRole('checkbox', { name: 'mailer' }));
    click(within(dialog).getByRole('button', { name: 'Готово' }));
    expect(within(frame).queryByText('Недоступен')).toBeNull();
    expect(within(frame).getByText('API').closest('li')?.textContent).toMatch(/состояние появится после публикации/);
    // back to the saved services (another order counts as the same): the state returns
    click(screen.getByRole('button', { name: /Сервисы компонента API: mailer/ }));
    const again = await screen.findByRole('dialog');
    click(await within(again).findByRole('checkbox', { name: 'mailer' }));
    click(await within(again).findByRole('checkbox', { name: 'gateway' }));
    click(within(again).getByRole('button', { name: 'Готово' }));
    expect(within(frame).getByText('Недоступен')).toBeTruthy();
  });

  it('the preview asks nothing but its state: no state endpoint, still a full preview from the draft', async () => {
    await open(SAMPLE_PAGES, OWNER, { fail: (a) => (a === 'preview' ? new ApiError({ code: 'not_found', status: 404, message: 'x' }) : null) });
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText(/Не удалось загрузить состояние/);
    expect(within(frame).getByText('PadelApp Status')).toBeTruthy();
    expect(within(frame).getAllByRole('listitem')).toHaveLength(5);
    expect(within(frame).queryByText(/состояние появится после публикации/)).toBeNull();
    expect(screen.getByText('Предпросмотр · status.padelapp.club')).toBeTruthy();
    type(screen.getByRole('textbox', { name: /Домен/ }), '');
    expect(screen.getByText('Предпросмотр · адрес padelapp')).toBeTruthy();
  });

  it('liveStateOf: only the saved component with its saved services has a state', () => {
    const feed = { feed: SAMPLE_PREVIEW, base: componentsSignature(PAGE) };
    expect(liveStateOf({ key: 'cmp-api', name: 'x', serviceIds: ['svc-gateway'] }, PAGE, feed)?.state).toBe('major_outage');
    expect(liveStateOf({ key: 'cmp-api', name: 'x', serviceIds: [] }, PAGE, feed)).toBeNull();
    expect(liveStateOf({ key: 'cmp-api', name: 'x', serviceIds: ['svc-mailer'] }, PAGE, feed)).toBeNull();
    expect(liveStateOf({ key: 'new-1', name: 'x', serviceIds: [] }, PAGE, feed)).toBeNull();
    expect(liveStateOf({ key: 'cmp-api', name: 'x', serviceIds: ['svc-gateway'] }, PAGE, null)).toBeNull();
    expect(liveStateOf({ key: 'cmp-app', name: 'x', serviceIds: ['svc-oauth', 'svc-auth', 'svc-sso'] }, PAGE, feed)?.state).toBe('operational');
    // a repeated id of the saved list is not a second service: [a, a] and [b, a] are different sets
    const twice: PageRow = { ...PAGE, components: [{ id: 'cmp-api', name: 'API', serviceIds: ['svc-gateway', 'svc-gateway'] }] };
    const forTwice = { feed: SAMPLE_PREVIEW, base: componentsSignature(twice) };
    expect(liveStateOf({ key: 'cmp-api', name: 'x', serviceIds: ['svc-mailer', 'svc-gateway'] }, twice, forTwice)).toBeNull();
    expect(liveStateOf({ key: 'cmp-api', name: 'x', serviceIds: ['svc-gateway'] }, twice, forTwice)?.state).toBe('major_outage');
  });

  it('liveStateOf: a feed read for another saved page (other services, before a publish) gives no state at all', () => {
    const moved: PageRow = { ...PAGE, components: PAGE.components.map((c) => (c.id === 'cmp-api' ? { ...c, serviceIds: ['svc-mailer'] } : c)) };
    const old = { feed: SAMPLE_PREVIEW, base: componentsSignature(PAGE) };
    expect(liveStateOf({ key: 'cmp-api', name: 'x', serviceIds: ['svc-mailer'] }, moved, old)).toBeNull();
    // even a component that did not move: the answer is not of this page
    expect(liveStateOf({ key: 'cmp-app', name: 'x', serviceIds: ['svc-auth', 'svc-sso', 'svc-oauth'] }, moved, old)).toBeNull();
    // the signature ignores the order and repeats of services, not the ids
    expect(componentsSignature({ components: [{ id: 'a', name: 'n', serviceIds: ['y', 'x', 'x'] }] })).toBe(componentsSignature({ components: [{ id: 'a', name: 'm', serviceIds: ['x', 'y'] }] }));
    expect(componentsSignature({ components: [{ id: 'a', name: 'n', serviceIds: ['x'] }] })).not.toBe(componentsSignature({ components: [{ id: 'b', name: 'n', serviceIds: ['x'] }] }));
  });

  it('a publish that moves services: while the new preview is held, the old state is not shown; then the new answer is', async () => {
    const held: (() => void)[] = [];
    const release = () => { for (const r of held.splice(0)) r(); };
    let holding = false;
    const { source } = await open(SAMPLE_PAGES, OWNER, { hold: (a) => (a === 'preview' && holding ? new Promise<void>((r) => { held.push(r); }) : undefined) });
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText('Недоступен');
    click(screen.getByRole('button', { name: /Сервисы компонента API: gateway/ }));
    const dialog = await screen.findByRole('dialog');
    click(await within(dialog).findByRole('checkbox', { name: 'gateway' }));
    click(await within(dialog).findByRole('checkbox', { name: 'mailer' }));
    click(within(dialog).getByRole('button', { name: 'Готово' }));
    holding = true;
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Статус-страница опубликована.');
    await waitFor(() => { expect(source.calls.filter((c) => c === 'preview').length).toBeGreaterThanOrEqual(2); });
    // the saved API now has mailer; the answer for gateway is not drawn for it, and no state at all until the new answer arrives
    expect(within(frame).queryByText('Недоступен')).toBeNull();
    expect(within(frame).queryByText('Деградация')).toBeNull();
    expect(within(frame).queryByText(/состояние появится после публикации/)).toBeNull();
    holding = false;
    release();
    await within(frame).findByText('Деградация');
  });

  it('services moved elsewhere and only the list is refetched: the preview is read again and the old state is not shown meanwhile', async () => {
    const held: (() => void)[] = [];
    const release = () => { for (const r of held.splice(0)) r(); };
    let holding = false;
    const { source, app } = await open(SAMPLE_PAGES, OWNER, { hold: (a) => (a === 'preview' && holding ? new Promise<void>((r) => { held.push(r); }) : undefined) });
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText('Недоступен');
    holding = true;
    source.external(PAGE.id, (r) => ({ ...r, components: r.components.map((c) => (c.id === 'cmp-api' ? { ...c, serviceIds: ['svc-mailer'] } : c)) }));
    await app.app.queryClient.invalidateQueries({ predicate: (q) => q.queryKey[3] === 'status-pages' && q.queryKey[4] === 'list' });
    await screen.findByRole('button', { name: /Сервисы компонента API: mailer/ });
    await waitFor(() => { expect(source.calls.filter((c) => c === 'preview').length).toBeGreaterThanOrEqual(2); });
    expect(within(frame).queryByText('Недоступен')).toBeNull();
    holding = false;
    release();
    await within(frame).findByText('Деградация');
  });

  it('a change elsewhere that keeps the services still reads the preview again (the rebase invalidates it)', async () => {
    const { source, app } = await open();
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText('Недоступен');
    source.external(PAGE.id, (r) => ({ ...r, options: { ...r.options, show_response_time: true } }));
    await app.app.queryClient.invalidateQueries({ predicate: (q) => q.queryKey[3] === 'status-pages' && q.queryKey[4] === 'list' });
    await waitFor(() => { expect(source.calls.filter((c) => c === 'preview').length).toBeGreaterThanOrEqual(2); });
    expect(within(frame).getByText('Недоступен')).toBeTruthy();
  });

  it('drags a component by its grip to another place; arrows stay for the keyboard', async () => {
    await open();
    await nameInput();
    const data = dt();
    fireEvent.dragStart(screen.getByTestId('status-grip-cmp-mail'), { dataTransfer: data });
    const target = screen.getByTestId('status-row-cmp-app');
    fireEvent.dragOver(target, { dataTransfer: data });
    expect(target.className).toMatch(/is-over/);
    fireEvent.drop(target, { dataTransfer: data });
    expect(names()).toEqual(['Почта', 'Приложение и вход', 'API', 'Push-уведомления', 'Чаты']);
    expect(screen.getByTestId('status-row-cmp-app').className).not.toMatch(/is-over/);
    // dropping a row on itself changes nothing
    fireEvent.dragStart(screen.getByTestId('status-grip-cmp-api'), { dataTransfer: data });
    fireEvent.drop(screen.getByTestId('status-row-cmp-api'), { dataTransfer: data });
    expect(names()).toEqual(['Почта', 'Приложение и вход', 'API', 'Push-уведомления', 'Чаты']);
  });

  it('a drop without a drag in progress moves nothing; a viewer has no grips', async () => {
    await open();
    await nameInput();
    fireEvent.drop(screen.getByTestId('status-row-cmp-app'), { dataTransfer: dt() });
    expect(names()[0]).toBe('Приложение и вход');
    cleanup();
    await open(SAMPLE_PAGES, { role: 'viewer' });
    await nameInput();
    expect(screen.queryByTestId('status-grip-cmp-app')).toBeNull();
  });

  it('"Плановые работы" opens the maintenance screen, for a viewer too; with a draft the leave guard asks first', async () => {
    const { app } = await open(SAMPLE_PAGES, { role: 'viewer' });
    const link = await screen.findByRole('link', { name: 'Плановые работы' });
    expect(link.getAttribute('href')).toBe('/maintenance');
    click(link);
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/maintenance'); });
    cleanup();
    const second = await open();
    type(await nameInput(), 'Черновик');
    click(screen.getByRole('link', { name: 'Плановые работы' }));
    await screen.findByRole('alertdialog', { name: 'Выйти без публикации?' });
    expect(second.app.app.router.state.location.pathname).toBe('/probe');
  });

  it('the critical template switch of T-268 is kept: on shows the text, off hides it and publishes the switch only', async () => {
    const { source } = await open();
    const text = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /Текст обновления при открытии Critical/ });
    expect(text.value).toBe('Мы расследуем сбой и скоро сообщим подробности.');
    click(screen.getByRole('switch', { name: 'Шаблон сообщения при открытии Critical' }));
    expect(screen.queryByRole('textbox', { name: /Текст обновления при открытии Critical/ })).toBeNull();
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Статус-страница опубликована.');
    expect(source.lastPatch()?.options).toMatchObject({ critical_template: false, critical_message: 'Мы расследуем сбой и скоро сообщим подробности.' });
  });

  it('English: tag, maintenance, the TXT proof and the preview note', async () => {
    await open([pending], { role: 'owner', locale: 'en' });
    expect(await screen.findByText('published')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Maintenance' })).toBeTruthy();
    expect(screen.getByText('Proof (TXT)')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Check the domain' })).toBeTruthy();
    click(screen.getByRole('button', { name: 'Component' }));
    expect(await screen.findByText('state appears after publishing')).toBeTruthy();
    expect(screen.getByText('unpublished changes')).toBeTruthy();
  });
});

describe('T-347: the refusals of the real API', () => {
  it('a taken slug (slug_taken on body.slug) names the address', async () => {
    await open(SAMPLE_PAGES, OWNER, { fail: (a) => (a === 'update' ? new ApiError({ code: 'slug_taken', status: 409, message: 'x', field: 'body.slug' }) : null) });
    type(await screen.findByRole('textbox', { name: /Адрес/ }), 'taken');
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Такой адрес уже занят. Выберите другой.');
  });

  it('a domain confirmed by another company (conflict on body.custom_domain) names the domain, not the address', async () => {
    await open(SAMPLE_PAGES, OWNER, { fail: (a) => (a === 'update' ? new ApiError({ code: 'conflict', status: 409, message: 'x', field: 'body.custom_domain' }) : null) });
    type(await screen.findByRole('textbox', { name: /Домен/ }), 'status.other.com');
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Этот домен уже подтверждён другой компанией.');
  });

  it('takenField: no guess on another conflict', () => {
    const err = (code: 'conflict' | 'slug_taken' | 'forbidden', field?: string) => new ApiError({ code, status: 409, message: 'x', ...(field === undefined ? {} : { field }) });
    expect(takenField(err('slug_taken'))).toBe('slug');
    expect(takenField(err('conflict', 'body.custom_domain'))).toBe('domain');
    expect(takenField(err('conflict', 'custom_domain'))).toBe('domain');
    expect(takenField(err('conflict', 'body.slug'))).toBe('slug');
    expect(takenField(err('conflict'))).toBeNull();
    expect(takenField(err('conflict', 'body.name'))).toBeNull();
    expect(takenField(err('forbidden', 'body.slug'))).toBeNull();
    expect(takenField(new Error('x'))).toBeNull();
    expect(saveFailureOf(err('conflict'))).toBe('saveFail');
  });

  it('the create dialog names a taken address (slug_taken)', async () => {
    await open([], OWNER, { fail: (a) => (a === 'create' ? new ApiError({ code: 'slug_taken', status: 409, message: 'x', field: 'body.slug' }) : null) });
    click(await screen.findByRole('button', { name: 'Создать страницу' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новая статус-страница' });
    type(within(dialog).getByRole('textbox', { name: /Название/ }), 'My Status');
    click(within(dialog).getByRole('button', { name: 'Создать' }));
    await within(dialog).findByText('Такой адрес уже занят. Выберите другой.');
  });
});

describe('T-273: domain_challenge of the page answer', () => {
  const base = { id: '8a7c1f0e-7a39-4d0a-9f6c-0a8d3f3b6c11', name: 'N', slug: 'abc', custom_domain: 'status.example.com', domain_verified_at: null, options: {}, components: [] };
  const record = { type: 'TXT', name: '_dozor-verification.status.example.com', content: 'dozor-verification=abc' };

  it('is read when it is a TXT record of the page domain', () => {
    expect(parsePage({ ...base, domain_challenge: record })?.domainChallenge).toEqual({ name: record.name, content: record.content });
    // the case and a final dot do not matter, on either side
    expect(parsePage({ ...base, domain_challenge: { ...record, name: '_DOZOR-VERIFICATION.Status.Example.com.' } })?.domainChallenge?.content).toBe(record.content);
    expect(challengeIsFor('_dozor-verification.status.example.com', 'Status.Example.COM.')).toBe(true);
    expect(challengeIsFor('_dozor-verification.status.example.com', 'example.com')).toBe(false);
  });

  it('a verify answer whose record names another domain is not shown', async () => {
    const fake = createFakeStatusPages([{ ...pending, domainChallenge: null }]);
    const source = { ...fake, verifyDomain: async (id: string, key: string) => ({ ...(await fake.verifyDomain(id, key)), challenge: { name: '_dozor-verification.evil.example.net', content: 'dozor-verification=x' } }) };
    await mount(<StatusView source={source} />, OWNER);
    click(await screen.findByRole('button', { name: 'Проверить домен' }));
    await screen.findByText(/^Запись подтверждения TXT не найдена/);
    expect(screen.queryByText(/evil/)).toBeNull();
    expect(screen.getByText('Запись появится после первой проверки.')).toBeTruthy();
  });

  it('a verify answer in another case is the proof of the same domain', async () => {
    const fake = createFakeStatusPages([{ ...pending, domainChallenge: null }]);
    const source = { ...fake, verifyDomain: async (id: string, key: string) => ({ ...(await fake.verifyDomain(id, key)), challenge: { name: '_DOZOR-VERIFICATION.STATUS.PADELAPP.CLUB', content: 'dozor-verification=up' } }) };
    await mount(<StatusView source={source} />, OWNER);
    click(await screen.findByRole('button', { name: 'Проверить домен' }));
    await screen.findByText(/dozor-verification=up/);
  });

  it('is null when missing, null, malformed, too long, of another type or of another domain; the page itself still reads', () => {
    const read = (challenge: unknown) => parsePage({ ...base, domain_challenge: challenge });
    expect(parsePage(base)?.domainChallenge).toBeNull();
    expect(read(null)?.domainChallenge).toBeNull();
    expect(read('TXT x')?.domainChallenge).toBeNull();
    expect(read({ ...record, type: 'CNAME' })?.domainChallenge).toBeNull();
    expect(read({ ...record, content: 'x'.repeat(513) })?.domainChallenge).toBeNull();
    expect(read({ ...record, content: 'a\u0000b' })?.domainChallenge).toBeNull();
    expect(read({ ...record, name: '_dozor-verification.evil.example.net' })?.domainChallenge).toBeNull();
    // a name that only ends with the same letters is another domain
    expect(read({ ...record, name: '_dozor-verification.xstatus.example.com' })?.domainChallenge).toBeNull();
    // only the API's own name: another prefix under the same domain, or a deeper name, is not the proof
    expect(read({ ...record, name: '_acme-challenge.status.example.com' })?.domainChallenge).toBeNull();
    expect(read({ ...record, name: 'x._dozor-verification.status.example.com' })?.domainChallenge).toBeNull();
    expect(parsePage({ ...base, custom_domain: null, domain_challenge: record })?.domainChallenge).toBeNull();
    expect(read({ ...record, name: 'x' })?.name).toBe('N');
  });

  it('a new challenge alone does not raise the "changed elsewhere" banner', async () => {
    const { source, app } = await open([pending]);
    type(await nameInput(), 'Мой заголовок');
    source.external(PAGE.id, (r) => ({ ...r, domainChallenge: { name: '_dozor-verification.status.padelapp.club', content: 'dozor-verification=new' } }));
    await app.app.queryClient.invalidateQueries();
    await screen.findByText(/dozor-verification=new/);
    expect(screen.queryByText('Страница изменена в другом месте')).toBeNull();
    expect((await nameInput()).value).toBe('Мой заголовок');
  });
});

describe('P1 source and draft logic', () => {
  it('keeps unknown option keys and toggles through a save', () => {
    const page = parsePage({ id: '8a7c1f0e-7a39-4d0a-9f6c-0a8d3f3b6c11', name: 'N', slug: 'abc', custom_domain: null, domain_verified_at: null, options: { theme: 'x', auto_status: false }, components: [] });
    expect(page).not.toBeNull();
    const row = page as PageRow;
    // T-268: the automatic update of a Critical incident is off when missing (the server's default)
    expect(readToggles(row.options)).toEqual({ autoStatus: false, criticalTemplate: false, subscriptions: true, showResponseTime: false });
    const draft = draftFromPage(row);
    const patch = patchOf({ ...draft, toggles: { ...draft.toggles, showResponseTime: true } }, row);
    expect(patch.options).toEqual({ theme: 'x', auto_status: false, critical_template: false, subscriptions: true, show_response_time: true });
    expect(writeToggles({}, draft.toggles)['auto_status']).toBe(false);
  });

  it('T-268: the template of the automatic Critical update is read, validated, written only when changed, and rebased like the toggles', () => {
    const page = parsePage({ id: '8a7c1f0e-7a39-4d0a-9f6c-0a8d3f3b6c11', name: 'N', slug: 'abc', custom_domain: null, domain_verified_at: null, options: { theme: 'x' }, components: [] });
    const row = page as PageRow;
    const draft = draftFromPage(row);
    expect(draft.template).toBe('');
    expect(validate(draft).template).toBeUndefined();
    // on without a text: refused (nothing would be published); a blank text too
    const on = { ...draft, toggles: { ...draft.toggles, criticalTemplate: true } };
    expect(validate(on).template).toBe('errorTemplateRequired');
    expect(validate({ ...on, template: '   ' }).template).toBe('errorTemplateRequired');
    expect(isValid(validate(on))).toBe(false);
    // too long or with control characters: refused whatever the switch says (the server answers 422)
    expect(validate({ ...draft, template: 'x'.repeat(4001) }).template).toBe('errorTemplateLong');
    expect(validate({ ...on, template: 'a\u0000b' }).template).toBe('errorTemplateLong');
    expect(validate({ ...on, template: 'x'.repeat(4000) }).template).toBeUndefined();
    const ready = { ...on, template: 'Мы расследуем сбой.' };
    expect(isValid(validate(ready))).toBe(true);
    expect(patchOf(ready, row).options).toEqual({ theme: 'x', auto_status: true, critical_template: true, subscriptions: true, show_response_time: false, critical_message: 'Мы расследуем сбой.' });
    // only the text changed: still an options patch; nothing changed: no patch, and an unchanged text is not written
    const saved = parsePage({ ...JSON.parse(JSON.stringify({ id: row.id, name: 'N', slug: 'abc', custom_domain: null, domain_verified_at: null, components: [] })), options: { critical_template: true, critical_message: 'old' } }) as PageRow;
    expect(patchOf({ ...draftFromPage(saved), template: 'new' }, saved).options).toMatchObject({ critical_message: 'new' });
    expect(patchOf(draftFromPage(saved), saved).options).toBeUndefined();
    expect(patchOf({ ...draftFromPage(saved), toggles: { ...draftFromPage(saved).toggles, subscriptions: false } }, saved).options).toMatchObject({ critical_message: 'old' });
    // somebody else changed the text while I edited the switches: their text is kept; both edited it differently: a conflict on options
    const theirs = { ...saved, options: { ...saved.options, critical_message: 'theirs' } };
    expect(rebaseDraft(draftFromPage(saved), saved, theirs).template).toBe('theirs');
    expect(conflictFields({ ...draftFromPage(saved), template: 'mine' }, saved, theirs)).toEqual(['options']);
  });

  it('T-268 review: a page saved earlier with the switch on and no text reads off; saving another field is not blocked and writes it off', () => {
    const legacy = parsePage({ id: '8a7c1f0e-7a39-4d0a-9f6c-0a8d3f3b6c11', name: 'N', slug: 'abc', custom_domain: null, domain_verified_at: null, options: { critical_template: true }, components: [] }) as PageRow;
    const draft = draftFromPage(legacy);
    expect(draft.toggles.criticalTemplate).toBe(false);
    expect(patchOf(draft, legacy)).toEqual({});
    const renamed = { ...draft, name: 'New name' };
    expect(isValid(validate(renamed))).toBe(true);
    expect(patchOf(renamed, legacy)).toEqual({ name: 'New name' });
    expect(patchOf({ ...draft, toggles: { ...draft.toggles, subscriptions: false } }, legacy).options).toMatchObject({ critical_template: false });
    // a blank text reads off too; a text reads on
    expect(readToggles({ critical_template: true, critical_message: '  ' }).criticalTemplate).toBe(false);
    expect(readToggles({ critical_template: true, critical_message: 'x' }).criticalTemplate).toBe(true);
  });

  it('a row that is not a status page is refused', () => {
    expect(parsePage({ id: 'nope' })).toBeNull();
    expect(validate({ ...draftFromPage(PAGE), slug: 'A', domain: 'x' }).slug).toBe('errorSlug');
  });

  it('the sample preview has the shape the screen reads', () => {
    expect(parsePreview(JSON.parse(JSON.stringify({ ...SAMPLE_PREVIEW, components: {}, incidents: [] }))).incidents).toEqual([]);
  });
});
