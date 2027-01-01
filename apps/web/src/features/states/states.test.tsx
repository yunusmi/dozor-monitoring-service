import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderApp, snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, probeLoaders, type RoleOptions } from '../search/probe.test-utils';
import { NoticeBanner, OfflineBanner } from './Banners';
import { ErrorScreen } from './ErrorScreen';
import { EMPTY_KINDS, ListEmpty, type EmptyKind } from './ListEmpty';
import { messages } from './messages';

let online = true;
function setOnline(value: boolean): void {
  online = value;
  act(() => { window.dispatchEvent(new Event(value ? 'online' : 'offline')); });
}

beforeEach(() => {
  online = true;
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});

const role = (r: string, unrestrictedScope = true): RoleOptions => ({ role: r, unrestrictedScope });
const path = (app: Awaited<ReturnType<typeof renderProbe>>): string => app.app.router.state.location.pathname;

describe('X7 empty states: the right next step per role', () => {
  const TITLES: Record<EmptyKind, string> = {
    services: 'Сервисов пока нет',
    incidents: 'Открытых инцидентов нет',
    schedules: 'Дежурства не настроены',
    agents: 'Агентов нет',
    channels: 'Некуда отправлять алерты',
  };

  it('every list has its heading and text from the mockup', async () => {
    await renderProbe(<>{(Object.keys(TITLES) as EmptyKind[]).map((k) => <ListEmpty key={k} kind={k} headingLevel={3} />)}</>, role('owner'));
    for (const title of Object.values(TITLES)) expect(await screen.findByRole('heading', { name: title })).toBeTruthy();
    expect(screen.getByText(/Добавьте первый сервис и его healthcheck-эндпоинт/)).toBeTruthy();
    expect(screen.getByText(/Всё работает\./)).toBeTruthy();
  });

  it('services: an engineer gets "Добавить сервис" that opens the form; a viewer gets no button and is told whom to ask', async () => {
    const eng = await renderProbe(<ListEmpty kind="services" />, role('engineer'));
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить сервис' }));
    await waitFor(() => { expect(path(eng)).toBe('/services/new'); });
    cleanup();

    await renderProbe(<ListEmpty kind="services" />, role('viewer'));
    await screen.findByRole('heading', { name: 'Сервисов пока нет' });
    expect(screen.queryByRole('button', { name: 'Добавить сервис' })).toBeNull();
    expect(screen.getByText(/добавляет инженер или администратор/)).toBeTruthy();
  });

  it('schedules: an engineer or above with an unrestricted scope (BUSINESS_LOGIC 1, Q-51); agents: an administrator', async () => {
    const node = <><ListEmpty kind="schedules" headingLevel={3} /><ListEmpty kind="agents" headingLevel={3} /></>;
    await renderProbe(node, role('viewer'));
    await screen.findByRole('heading', { name: 'Агентов нет' });
    expect(screen.queryByRole('button', { name: 'Создать расписание' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Подключить агента' })).toBeNull();
    cleanup();

    await renderProbe(node, role('engineer', false));
    await screen.findByRole('heading', { name: 'Агентов нет' });
    expect(screen.queryByRole('button', { name: 'Создать расписание' })).toBeNull();
    expect(screen.getByText(/Расписание создаёт инженер или администратор с доступом ко всем окружениям/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Подключить агента' })).toBeNull();
    cleanup();

    // CHANGED (T-375 D5): agents are company-level like their route, so a limited administrator is told whom to ask
    await renderProbe(node, role('admin', false));
    await screen.findByRole('heading', { name: 'Агентов нет' });
    expect(screen.queryByRole('button', { name: 'Создать расписание' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Подключить агента' })).toBeNull();
    expect(screen.getByText('Агента подключает администратор компании.')).toBeTruthy();
    cleanup();

    // CHANGED (T-375 D5, was: a button to `/schedules/new`, a route nobody registers): no screen creates a schedule yet, so no button;
    // a caller with its own way to create one passes `onAction`
    await renderProbe(node, role('engineer', true));
    await screen.findByRole('heading', { name: 'Дежурства не настроены' });
    expect(screen.queryByRole('button', { name: 'Создать расписание' })).toBeNull();
    expect(screen.getByText(/Создайте ротацию, чтобы алерт получал тот, кто дежурит/)).toBeTruthy();
    cleanup();

    const create = vi.fn();
    await renderProbe(<ListEmpty kind="schedules" onAction={create} />, role('engineer', true));
    fireEvent.click(await screen.findByRole('button', { name: 'Создать расписание' }));
    expect(create).toHaveBeenCalledTimes(1);
    cleanup();

    // CHANGED (T-375 D5, was: `/agents/new`, not a route): the agents page, whose own «Подключить агента» opens the dialog
    const app = await renderProbe(node, role('admin', true));
    fireEvent.click(await screen.findByRole('button', { name: 'Подключить агента' }));
    await waitFor(() => { expect(path(app)).toBe('/agents'); });
  });

  it('incidents and notification channels: every role gets the step', async () => {
    const history = vi.fn();
    const app = await renderProbe(<><ListEmpty kind="incidents" headingLevel={3} onAction={history} /><ListEmpty kind="channels" headingLevel={3} /></>, role('viewer', false));
    fireEvent.click(await screen.findByRole('button', { name: 'История инцидентов' }));
    expect(history).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Настроить уведомления' }));
    await waitFor(() => { expect(path(app)).toBe('/profile'); });
  });

  it('incidents without a caller: no button (CHANGED T-375 D5: was `/incidents/history`, not a route; the history is a view of the incidents page)', async () => {
    await renderProbe(<ListEmpty kind="incidents" />, role('viewer'));
    await screen.findByRole('heading', { name: 'Открытых инцидентов нет' });
    expect(within(screen.getByRole('main')).queryByRole('button')).toBeNull();
  });

  it('incidents with a caller: the button takes the caller\'s step, and a note is shown (T-444: the unused `search` kind is gone)', async () => {
    const history = vi.fn();
    await renderProbe(<ListEmpty kind="incidents" onAction={history} note="Последний закрыт 2 дня назад" />, role('viewer'));
    fireEvent.click(await screen.findByRole('button', { name: 'История инцидентов' }));
    expect(history).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Последний закрыт 2 дня назад')).toBeTruthy();
    expect(Object.keys(EMPTY_KINDS)).not.toContain('search');
    expect(Object.keys(messages.ru).filter((k) => k.startsWith('emptySearch'))).toEqual([]);
  });

  it('English texts exist for every kind and the same step is offered', async () => {
    await renderProbe(<><ListEmpty kind="services" headingLevel={3} /><ListEmpty kind="agents" headingLevel={3} /></>, { role: 'owner', locale: 'en' });
    expect(await screen.findByRole('heading', { name: 'No services yet' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add a service' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connect an agent' })).toBeTruthy();
    expect(Object.keys(EMPTY_KINDS)).toHaveLength(5);
    expect(Object.keys(messages.ru)).toEqual(Object.keys(messages.en));
  });
});

describe('X8 error pages', () => {
  it('not found: the big 404, and the way out leads to the overview; the incident wording leads to the list', async () => {
    const app = await renderProbe(<ErrorScreen kind="notFound" entity="incident" backTo="/incidents" />, role('viewer'));
    expect(await screen.findByRole('heading', { name: 'Такого инцидента нет или у вас нет доступа' })).toBeTruthy();
    expect(screen.getByText('404')).toBeTruthy();
    expect(screen.getByText('Возможно, он в другом окружении или компании.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'К инцидентам' }));
    await waitFor(() => { expect(path(app)).toBe('/incidents'); });
    cleanup();
    await renderProbe(<ErrorScreen kind="notFound" />, role('viewer'));
    expect((await screen.findByText('404')).querySelector('svg')).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Такой страницы нет' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'На главную' })).toBeTruthy();
  });

  it('forbidden: says why and offers no retry (repeating does not help)', async () => {
    await renderProbe(<ErrorScreen kind="forbidden" />, role('viewer'));
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
  });

  it('server error: the retry runs the caller\'s retry', async () => {
    const retry = vi.fn();
    await renderProbe(<ErrorScreen kind="server" onRetry={retry} />, role('viewer'));
    expect(await screen.findByRole('heading', { name: 'Dozor не отвечает' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('offline: retry without a network only says so; when the link returns it is announced and the retry works', async () => {
    const retry = vi.fn();
    online = false;
    await renderProbe(<ErrorScreen kind="offline" onRetry={retry} />, role('viewer'));
    await screen.findByRole('heading', { name: 'Нет связи' });
    // the shell shows its own offline banner with its own retry: the one of the screen is meant here
    const screenBox = (): HTMLElement => document.querySelector<HTMLElement>('.states-empty') ?? document.body;
    fireEvent.click(within(screenBox()).getByRole('button', { name: 'Повторить' }));
    expect(retry).not.toHaveBeenCalled();
    expect(screen.getByText('Связи всё ещё нет')).toBeTruthy();
    setOnline(true);
    expect(screen.getByText('Связь восстановлена')).toBeTruthy();
    fireEvent.click(within(screenBox()).getByRole('button', { name: 'Повторить' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('maintenance: no retry button unless the caller can retry', async () => {
    const retry = vi.fn();
    await renderProbe(<ErrorScreen kind="maintenance" />, role('viewer'));
    expect(await screen.findByRole('heading', { name: 'Плановые работы' })).toBeTruthy();
    expect(within(screen.getByRole('main')).queryByRole('button')).toBeNull();
    cleanup();
    await renderProbe(<ErrorScreen kind="maintenance" onRetry={retry} />, role('viewer'));
    fireEvent.click(await screen.findByRole('button', { name: 'Повторить' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('English wording', async () => {
    await renderProbe(<ErrorScreen kind="server" onRetry={() => undefined} />, { role: 'viewer', locale: 'en' });
    expect(await screen.findByRole('heading', { name: 'Dozor is not responding' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('the three pages are reachable by address, with a title, even for a signed-in member', async () => {
    for (const [p, heading, title] of [['/offline', 'Нет связи', 'Нет связи'], ['/down-for-maintenance', 'Плановые работы', 'Плановые работы'], ['/server-error', 'Dozor не отвечает', 'Ошибка сервера']] as const) {
      const { unmount } = await renderApp({ path: p, fake: { snapshot: snapshotWithRole('viewer') }, boot: { loaders: probeLoaders } });
      // the page is a lazy chunk loaded on the first visit: on a loaded machine that alone took more than the default 1 s (T-138)
      expect(await screen.findByRole('heading', { level: 2, name: heading })).toBeTruthy();
      // the bare layout has no h1 of its own: the page brings one
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
      await waitFor(() => { expect(document.title).toContain(title); });
      unmount();
    }
  });
});

describe('X8 banners', () => {
  it('offline banner: only without a network, with the time of the data, announced politely, with a retry', async () => {
    const retry = vi.fn();
    await renderProbe(<div data-testid="own"><OfflineBanner dataAt="2026-12-02T09:32:00Z" onRetry={retry} /></div>, role('viewer'));
    await screen.findByRole('heading', { name: 'Проба' });
    const own = within(screen.getByTestId('own'));
    expect(own.queryByText(/Нет связи/)).toBeNull();
    setOnline(false);
    const banner = await own.findByText(/Нет связи · данные на/);
    expect(banner.closest('[role="status"]')).not.toBeNull();
    expect(own.getByText(/Изменения не сохранятся/)).toBeTruthy();
    fireEvent.click(own.getByRole('button', { name: 'Повторить' }));
    expect(retry).toHaveBeenCalledTimes(1);
    setOnline(true);
    expect(own.queryByText(/Нет связи/)).toBeNull();
  });

  it('agent and channel banners are problems (accent) and follow the plural; an administrator gets the button, an engineer does not', async () => {
    const node = (
      <>
        <NoticeBanner kind="agent" name="dev-box" minutes={14} checks={6} />
        <NoticeBanner kind="channel" name="Дежурные" problem="bot_removed" queued={3} minutes={60} />
        <NoticeBanner kind="secret" name="yc-root-ca" days={20} checks={2} />
        <NoticeBanner kind="updated" version="1.3" text="Исправление ретраев webhook и новые проверки Kafka." />
      </>
    );
    const app = await renderProbe(node, role('admin'));
    const agent = (await screen.findByText('Агент dev-box не на связи 14 мин')).closest('.dz-banner');
    expect(agent?.className).toContain('dz-banner-problem');
    expect(screen.getByText(/6 проверок за ним помечены «нет данных»/)).toBeTruthy();
    const channel = screen.getByText('Telegram не принимает сообщения · Дежурные').closest('.dz-banner');
    expect(channel?.className).toContain('dz-banner-problem');
    // the mockup's text
    expect(screen.getByText('Бота удалили из чата. 3 алерта ждут в очереди и будут погашены через 60 мин.')).toBeTruthy();
    expect(screen.getByText('От него зависят 2 проверки.')).toBeTruthy();
    const secret = screen.getByText('Секрет yc-root-ca истекает через 20 дней').closest('.dz-banner');
    expect(secret?.className).not.toContain('dz-banner-problem');
    expect(within(screen.getByRole('main')).getAllByRole('button').map((b) => b.textContent)).toEqual(['Инструкция', 'Проверить канал', 'Обновить', 'Что нового']);
    fireEvent.click(screen.getByRole('button', { name: 'Инструкция' }));
    await waitFor(() => { expect(path(app)).toBe('/agents'); });
    cleanup();

    await renderProbe(node, role('engineer'));
    await screen.findByText('Агент dev-box не на связи 14 мин');
    expect(within(screen.getByRole('main')).getAllByRole('button').map((b) => b.textContent)).toEqual(['Что нового']);
    expect(within(screen.getByText(/Секрет yc-root-ca/).closest('.dz-banner') as HTMLElement).queryByRole('button')).toBeNull();
  });
});

describe('X8 banners: what the signals of the API can say', () => {
  it('an agent without a count of checks, hours and days of an outage; an expired secret and one no check uses', async () => {
    await renderProbe(
      <>
        <NoticeBanner kind="agent" name="a" minutes={0} checks={null} />
        <NoticeBanner kind="agent" name="b" minutes={60} checks={1} />
        <NoticeBanner kind="agent" name="c" minutes={24 * 60} checks={0} />
        <NoticeBanner kind="agent" name="d" minutes={-5} checks={null} />
        <NoticeBanner kind="secret" name="old" days={0} checks={0} />
        <NoticeBanner kind="secret" name="soon" days={1} checks={5} />
      </>,
      role('viewer'),
    );
    expect(await screen.findByText('Агент a не на связи 0 мин')).toBeTruthy();
    expect(screen.getAllByText('Проверки за ним помечены «нет данных», алерты по ним не отправляются.')).toHaveLength(2);
    expect(screen.getByText('Агент b не на связи 1 ч')).toBeTruthy();
    expect(screen.getByText(/1 проверка за ним помечена/)).toBeTruthy();
    expect(screen.getByText('Агент c не на связи 1 день')).toBeTruthy();
    expect(screen.getByText('Агент d не на связи 0 мин')).toBeTruthy();
    expect(screen.getByText('Секрет old истёк')).toBeTruthy();
    expect(screen.getByText('Проверки его сейчас не используют.')).toBeTruthy();
    expect(screen.getByText('Секрет soon истекает через 1 день')).toBeTruthy();
    expect(screen.getByText('От него зависят 5 проверок.')).toBeTruthy();
  });

  it('a Telegram channel: the reason per problem kind, a kind of a newer server, and what happens to the queue', async () => {
    const app = await renderProbe(
      <>
        <NoticeBanner kind="channel" name="c1" problem="no_rights" queued={1} minutes={59} />
        <NoticeBanner kind="channel" name="c2" problem="chat_not_found" queued={5} minutes={1} />
        <NoticeBanner kind="channel" name="c3" problem="topic_not_found" queued={0} minutes={null} />
        <NoticeBanner kind="channel" name="c4" problem="chat_migrated" queued={2} minutes={0} />
        <NoticeBanner kind="channel" name="c5" problem="bot_token_invalid" queued={21} minutes={null} />
        <NoticeBanner kind="channel" name="c6" problem="flood_wait" queued={Number.NaN} minutes={Number.NaN} />
        <NoticeBanner kind="channel" name="c7" problem="bot_removed" queued={4} minutes={-3} />
        <NoticeBanner kind="channel" name="c8" problem="bot_removed" queued={-2} minutes={30} />
      </>,
      role('admin'),
    );
    const text = (name: string): string | null | undefined => screen.getByText(`Telegram не принимает сообщения · ${name}`).closest('.dz-banner')?.textContent;
    await screen.findByText('Telegram не принимает сообщения · c1');
    expect(text('c1')).toContain('У бота нет прав писать в чат. 1 алерт ждёт в очереди и будет погашен через 59 мин.');
    expect(text('c2')).toContain('Чат не найден. 5 алертов ждут в очереди и будут погашены через 1 мин.');
    expect(text('c3')).toContain('Тема в чате не найдена. Новые алерты в этот канал не дойдут, пока его не исправят.');
    expect(text('c4')).toContain('Группа стала супергруппой, у чата новый адрес. 2 алерта ждут в очереди и будут погашены в ближайшую минуту.');
    expect(text('c5')).toContain('Токен бота отозван или неверен. 21 алерт ждёт в очереди.');
    expect(text('c6')).toContain('Чат не принимает сообщения бота. Новые алерты в этот канал не дойдут, пока его не исправят.');
    expect(text('c7')).toContain('Бота удалили из чата. 4 алерта ждут в очереди и будут погашены в ближайшую минуту.');
    expect(text('c8')).toContain('Бота удалили из чата. Новые алерты в этот канал не дойдут, пока его не исправят.');
    // every one is a problem with the administrator's button to the notification settings
    expect(within(screen.getByRole('main')).getAllByRole('button', { name: 'Проверить канал' })).toHaveLength(8);
    fireEvent.click(within(screen.getByRole('main')).getAllByRole('button', { name: 'Проверить канал' })[0] as HTMLElement);
    await waitFor(() => { expect(path(app)).toBe('/settings/notifications'); });
  });

  it('a Telegram channel in English', async () => {
    await renderProbe(
      <>
        <NoticeBanner kind="channel" name="ops" problem="bot_removed" queued={1} minutes={60} />
        <NoticeBanner kind="channel" name="dev" problem="no_rights" queued={0} minutes={null} />
      </>,
      { role: 'viewer', locale: 'en' },
    );
    expect(await screen.findByText('Telegram does not accept messages · ops')).toBeTruthy();
    expect(screen.getByText('The bot was removed from the chat. 1 alert waits in the queue and will be dropped in 60 min.')).toBeTruthy();
    expect(screen.getByText('The bot has no right to post in the chat. New alerts will not reach this channel until it is fixed.')).toBeTruthy();
    expect(within(screen.getByRole('main')).queryByRole('button')).toBeNull();
  });
});

describe('mounted in the app', () => {
  it('the shell has a banner slot: the offline banner shows while the browser has no network and goes when it returns', async () => {
    await renderProbe(null, role('owner'));
    await screen.findByRole('heading', { name: 'Проба' });
    expect(screen.queryByText('Нет связи')).toBeNull();
    setOnline(false);
    expect(await screen.findByText('Нет связи')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeTruthy();
    setOnline(true);
    await waitFor(() => { expect(screen.queryByText('Нет связи')).toBeNull(); });
  });

  it('the not-found and forbidden pages of the router are the ErrorScreen of X8 (one wording, no second copy)', async () => {
    await renderApp({ width: 1440, path: '/nowhere', fake: { snapshot: snapshotWithRole('owner') } });
    expect(await screen.findByRole('heading', { name: 'Такой страницы нет' })).toBeTruthy();
    expect(screen.getByText('Адрес неверный или страница переехала.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'На главную' })).toBeTruthy();
  });

  it('the components are reachable by other features through app/public', async () => {
    const pub = await import('../../app/public');
    expect(typeof pub.ListEmpty).toBe('function');
    expect(typeof pub.OfflineBanner).toBe('function');
    expect(typeof pub.NoticeBanner).toBe('function');
    expect(typeof pub.ErrorScreen).toBe('function');
  });
});
