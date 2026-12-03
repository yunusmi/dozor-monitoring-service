import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeStatusPages, SAMPLE_PAGES, SAMPLE_PREVIEW, type FakeOptions } from './fake';
import { mount, type Who } from './harness.test-utils';
import { StatusView, canManageDomain, canManagePage } from './StatusPage';
import { domainState } from './domain';
import { draftFromPage, patchOf, validate } from './draft';
import { CNAME_TARGET, parsePage, parsePreview, readToggles, writeToggles, type PageRow } from './source';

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
    expect(screen.getByText(`CNAME → ${CNAME_TARGET} найден`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Проверить CNAME' })).toBeNull();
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
    const preview = { notice: { title: '<script>x()</script>', body: evil }, components: {}, incidents: [{ id: 'i', title: evil, updates: [{ id: 'u', at: 'not a date', body: '<a href="https://evil.example">update</a>' }] }] };
    await open(pages, OWNER, { preview });
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText('<script>x()</script>');
    expect(frame.querySelector('img, iframe, script, a, b, link')).toBeNull();
    expect(within(frame).getByText('<b>API</b>')).toBeTruthy();
    expect(within(frame).getByText('<a href="https://evil.example">update</a>')).toBeTruthy();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('reads an unknown component state of a newer server as "no data", never as healthy', () => {
    const feed = parsePreview({ components: { c: { state: 'on_fire', uptime: 99, days: ['operational', 'on_fire'] } } });
    expect(feed.components['c']?.state).toBe('unknown');
    expect(feed.components['c']?.days).toEqual(['operational', 'unknown']);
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
  it('pending: shows the CNAME target and checks it; a missing record is a failure with the TXT proof', async () => {
    const { source } = await open([pending]);
    await screen.findByText(`Ожидает проверки: создайте CNAME на ${CNAME_TARGET}`);
    expect(screen.getByText(/CNAME\s+status\.padelapp\.club\s+→\s+pages\.dozor\.dev/)).toBeTruthy();
    click(screen.getByRole('button', { name: 'Проверить CNAME' }));
    await screen.findByText(/^CNAME на pages\.dozor\.dev не найден/);
    expect(screen.getByText(/TXT\s+_dozor-challenge\.status\.padelapp\.club/)).toBeTruthy();
    expect(source.calls).toContain('verify');
  });

  it('failed, then verified once the record exists', async () => {
    const { source } = await open([pending]);
    click(await screen.findByRole('button', { name: 'Проверить CNAME' }));
    await screen.findByText(/^CNAME на pages\.dozor\.dev не найден/);
    source.dnsReady(true);
    click(screen.getByRole('button', { name: 'Проверить CNAME' }));
    await screen.findByText(`CNAME → ${CNAME_TARGET} найден`);
    expect(screen.queryByRole('button', { name: 'Проверить CNAME' })).toBeNull();
  });

  it('a domain verified by another company is a conflict on verify', async () => {
    await open([pending], OWNER, { takenDomains: ['status.padelapp.club'] });
    click(await screen.findByRole('button', { name: 'Проверить CNAME' }));
    await screen.findByText('Этот домен уже подтверждён другой компанией.');
  });

  it('an edited domain must be published before it can be checked; its state resets', async () => {
    const { source } = await open();
    type(await screen.findByRole('textbox', { name: /Домен/ }), 'Status.Example.com');
    await screen.findByText('Домен изменён. Опубликуйте страницу, затем проверьте CNAME.');
    expect(screen.queryByRole('button', { name: 'Проверить CNAME' })).toBeNull();
    click(screen.getByRole('button', { name: 'Опубликовать' }));
    await screen.findByText('Статус-страница опубликована.');
    expect(source.lastPatch()).toEqual({ customDomain: 'status.example.com' });
    await screen.findByText(`Ожидает проверки: создайте CNAME на ${CNAME_TARGET}`);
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
    expect(screen.queryByRole('button', { name: 'Проверить CNAME' })).toBeNull();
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
    expect(screen.queryByRole('button', { name: 'Проверить CNAME' })).toBeNull();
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
    const retry = await screen.findByRole('button', { name: 'Повторить' }, { timeout: 4000 });
    failing = false;
    click(retry);
    await screen.findByRole('heading', { level: 1, name: 'Статус-страница' });
    expect((await nameInput()).value).toBe('PadelApp Status');
  });

  it('a failed preview keeps the editor and the draft names visible, with a retry', async () => {
    let failing = true;
    await open(SAMPLE_PAGES, OWNER, { fail: (a) => (a === 'preview' && failing ? new ApiError({ code: 'unknown_code', status: 500, message: 'x' }) : null) });
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText(/Не удалось загрузить состояние/, undefined, { timeout: 4000 });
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
    expect(screen.getByText(`CNAME → ${CNAME_TARGET} found`)).toBeTruthy();
  });

  it.each([768, 390])('works at %i px: the same editor and preview', async (width) => {
    await open(SAMPLE_PAGES, { role: 'owner', width });
    expect((await nameInput()).value).toBe('PadelApp Status');
    const frame = await screen.findByTestId('status-preview');
    await within(frame).findByText('Недоступен');
    expect(screen.getByRole('button', { name: 'Опубликовать' })).toBeTruthy();
  });
});

describe('P1 source and draft logic', () => {
  it('keeps unknown option keys and toggles through a save', () => {
    const page = parsePage({ id: '8a7c1f0e-7a39-4d0a-9f6c-0a8d3f3b6c11', name: 'N', slug: 'abc', custom_domain: null, domain_verified_at: null, options: { theme: 'x', auto_status: false }, components: [] });
    expect(page).not.toBeNull();
    const row = page as PageRow;
    expect(readToggles(row.options)).toEqual({ autoStatus: false, criticalTemplate: true, subscriptions: true, showResponseTime: false });
    const draft = draftFromPage(row);
    const patch = patchOf({ ...draft, toggles: { ...draft.toggles, showResponseTime: true } }, row);
    expect(patch.options).toEqual({ theme: 'x', auto_status: false, critical_template: true, subscriptions: true, show_response_time: true });
    expect(writeToggles({}, draft.toggles)['auto_status']).toBe(false);
  });

  it('a row that is not a status page is refused', () => {
    expect(parsePage({ id: 'nope' })).toBeNull();
    expect(validate({ ...draftFromPage(PAGE), slug: 'A', domain: 'x' }).slug).toBe('errorSlug');
  });

  it('the sample preview has the shape the screen reads', () => {
    expect(parsePreview(JSON.parse(JSON.stringify({ ...SAMPLE_PREVIEW, components: {}, incidents: [] }))).incidents).toEqual([]);
  });
});
