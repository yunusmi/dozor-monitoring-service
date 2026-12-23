import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { ChainCard, LastErrorCard } from './Context';
import type { CheckKindValue, IncidentEventRecord, ResultPoint, ServiceGraphData } from './contract';
import { createFakeIncidentsSource, SERVICE, sampleGraph, sampleIncidents, uuid } from './fake';
import { IncidentView } from './IncidentPage';
import { manualClock, mount, T0, type Who } from './harness.test-utils';
import { messages } from './messages';
import { DENIED, type Denied, type Loaded } from './useContextData';

const RU: Who = { role: 'viewer', locale: 'ru' };
const EN: Who = { role: 'viewer', locale: 'en' };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});

const loaded = <T,>(data: T | undefined, isError = false, refetch: () => unknown = () => undefined): Loaded<T> => ({ data, isError, refetch });
let seq = 0;
const groupedEvent = (serviceId: string): IncidentEventRecord => ({ id: uuid(6000 + seq++), at: new Date(T0).toISOString(), type: 'grouped', actor_id: null, data: { checkId: uuid(802), serviceId } });
const point = (msAgo: number, outcome: 'ok' | 'fail' | 'no_data', extra: Partial<ResultPoint> = {}): ResultPoint =>
  ({ time: new Date(T0 - msAgo).toISOString(), env_id: uuid(900), location: 'fra', ok: outcome === 'ok', outcome, status: 503, latency_ms: 182, error: 'HTTP 503: fcm: quota exceeded', ...extra });

async function chain(graph: Loaded<ServiceGraphData | Denied>, events: IncidentEventRecord[] = [], root: string | null = SERVICE.gateway, who: Who = RU) {
  await mount(<ChainCard incident={{ root_service_id: root }} events={events} graph={graph} />, who, manualClock());
  return screen.findByRole('region', { name: who.locale === 'en' ? 'Dependency chain' : 'Цепочка зависимостей' });
}

async function lastError(results: Loaded<readonly ResultPoint[] | Denied>, check: string | null = uuid(801), who: Who = RU, kind: CheckKindValue | null = null) {
  await mount(<LastErrorCard incident={{ root_check_id: check }} results={results} kind={kind} />, who, manualClock());
  return screen.findByRole('region', { name: who.locale === 'en' ? 'Last error' : 'Последняя ошибка' });
}

describe('A2 chain card', () => {
  it('draws the dependents on top and the root cause at the bottom when alerts were grouped', async () => {
    // the one case with the optional node state (the API does not serve it today: source.ts item 13)
    const card = await chain(loaded(sampleGraph(true)), [groupedEvent(SERVICE.push), groupedEvent(SERVICE.web)]);
    const items = within(within(card).getByRole('list', { name: 'Цепочка от зависимых сервисов к первопричине' })).getAllByRole('listitem');
    expect(items.map((li) => li.querySelector('.inc-node-name')?.textContent)).toEqual(['checkout-web', 'push-worker', 'gateway']);
    // the root glows and says so; a failing dependent is accented with its state; the arrows read "depends on"
    expect(items[2]?.querySelector('.inc-node')?.className).toContain('inc-node-root');
    expect(within(items[2] as HTMLElement).getByText('первопричина')).toBeTruthy();
    expect(items[0]?.querySelector('.inc-node')?.className).toContain('inc-node-problem');
    expect(within(items[0] as HTMLElement).getByText('деградация')).toBeTruthy();
    expect(within(items[1] as HTMLElement).getByText('сбой')).toBeTruthy();
    expect(items[0]?.querySelector('.inc-chain-arrow')).toBeNull();
    expect(items[1]?.querySelector('.inc-chain-arrow')).not.toBeNull();
    expect(within(card).getByText('Алерты 2 зависимых сервисов добавлены к этому инциденту')).toBeTruthy();
  });
  it('without grouped alerts the service is shown alone, not called the root cause; healthy stays grey', async () => {
    const graph = sampleGraph(true);
    const healthy: ServiceGraphData = { ...graph, nodes: graph.nodes.map((n) => (n.id === SERVICE.gateway ? { ...n, state: 'ok' } : n)) };
    const card = await chain(loaded(healthy));
    expect(within(card).getByText('gateway')).toBeTruthy();
    expect(within(card).queryByText('первопричина')).toBeNull();
    expect(within(card).getByText('в норме')).toBeTruthy();
    expect(card.querySelector('.inc-node')?.className).toContain('inc-node-quiet');
    expect(within(card).queryByText(/добавлены к этому инциденту/)).toBeNull();
  });
  it('lists apart a grouped service with no link to the root, and a deleted one as unavailable', async () => {
    const card = await chain(loaded(sampleGraph()), [groupedEvent(SERVICE.mailer), groupedEvent(uuid(7999))]);
    const apart = within(card).getByRole('list', { name: 'Тоже сгруппированы, но связи с первопричиной в графе сейчас нет' });
    expect(within(apart).getByText('mailer')).toBeTruthy();
    expect(within(apart).getByText('Неизвестный сервис (удалён или скрыт)')).toBeTruthy();
    expect(within(apart).queryByText('первопричина')).toBeNull();
    const main = within(card).getByRole('list', { name: 'Цепочка от зависимых сервисов к первопричине' });
    expect(within(main).getAllByRole('listitem')).toHaveLength(1);
    expect(within(main).getByText('первопричина')).toBeTruthy();
  });
  it('over 20 grouped services: "и ещё N"', async () => {
    const many = Array.from({ length: 23 }, (_, i) => uuid(7300 + i));
    const graph: ServiceGraphData = {
      nodes: [...sampleGraph().nodes, ...many.map((id, i) => ({ id, name: `svc-${String(i)}`, type: 'http', state: 'warning' }))],
      edges: many.map((id) => ({ from: id, to: SERVICE.gateway, source: 'manual' as const, confirmed: true })),
    };
    const card = await chain(loaded(graph), many.map(groupedEvent));
    expect(within(card).getByText('и ещё 3 сервиса')).toBeTruthy();
    expect(within(card).getAllByRole('listitem')).toHaveLength(21);
    expect(within(card).getByText('Алерты 23 зависимых сервисов добавлены к этому инциденту')).toBeTruthy();
  });
  it('as the API serves it (no node state): no state words, the dependents stay grey, the root still marked', async () => {
    const card = await chain(loaded(sampleGraph()), [groupedEvent(SERVICE.push), groupedEvent(SERVICE.web)]);
    const items = within(within(card).getByRole('list', { name: 'Цепочка от зависимых сервисов к первопричине' })).getAllByRole('listitem');
    expect(items.map((li) => li.querySelector('.inc-node')?.className)).toEqual(['inc-node inc-node-quiet', 'inc-node inc-node-quiet', 'inc-node inc-node-root']);
    for (const word of ['сбой', 'деградация', 'в норме', 'нет данных']) expect(within(card).queryByText(word)).toBeNull();
    expect(within(card).getByText('первопричина')).toBeTruthy();
  });
  it('not for this member (a limited member, or a 403): a placeholder, no retry', async () => {
    const card = await chain(loaded<ServiceGraphData | Denied>(DENIED));
    expect(within(card).getByText('Цепочка зависимостей недоступна при вашем доступе.')).toBeTruthy();
    expect(within(card).queryByRole('button')).toBeNull();
    expect(within(card).queryByRole('status')).toBeNull();
    cleanup();
    expect(takeUnexpectedErrors()).toEqual([]);
    const en = await chain(loaded<ServiceGraphData | Denied>(DENIED), [], SERVICE.gateway, EN);
    expect(within(en).getByText('The dependency chain is not available with your access.')).toBeTruthy();
  });
  it('no service: a placeholder, no retry', async () => {
    const card = await chain(loaded<ServiceGraphData>(undefined), [], null);
    expect(within(card).getByText('Инцидент не привязан к сервису: цепочку не из чего построить.')).toBeTruthy();
    expect(within(card).queryByRole('button')).toBeNull();
  });
  it('loading: a busy status line', async () => {
    const card = await chain(loaded<ServiceGraphData>(undefined));
    const status = within(card).getByRole('status');
    expect(status.textContent).toBe('Загружаем цепочку…');
    expect(status.getAttribute('aria-busy')).toBe('true');
  });
  it('failed: says so and asks again on retry', async () => {
    const refetch = vi.fn();
    const card = await chain(loaded<ServiceGraphData>(undefined, true, refetch));
    expect(within(card).getByText('Не удалось загрузить граф зависимостей.')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'Повторить' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });
  it('a refresh failed after a success: the last graph stays, with a note', async () => {
    const card = await chain(loaded(sampleGraph(), true), [groupedEvent(SERVICE.push)]);
    expect(within(card).getByText('push-worker')).toBeTruthy();
    expect(within(card).getByText('Граф не обновился, показан последний полученный.')).toBeTruthy();
  });
  it('in English', async () => {
    const card = await chain(loaded(sampleGraph(true)), [groupedEvent(SERVICE.push)], SERVICE.gateway, EN);
    expect(within(card).getByText('root cause')).toBeTruthy();
    expect(within(card).getByText('down')).toBeTruthy();
    expect(within(card).getByText('Alerts of 1 dependent service were added to this incident')).toBeTruthy();
  });
});

describe('A2 last error card', () => {
  it('shows the newest failure: its text, location, time, status and latency', async () => {
    const card = await lastError(loaded([point(10_000, 'ok', { error: null, status: 200 }), point(20_000, 'fail', { location: 'hel' }), point(60_000, 'fail', { error: 'older', location: 'msk' })]));
    expect(within(card).getByText('HTTP 503: fcm: quota exceeded')).toBeTruthy();
    expect(within(card).getByText(/точка: hel/)).toBeTruthy();
    expect(within(card).queryByText('older')).toBeNull();
    expect(card.querySelector('time')?.getAttribute('dateTime')).toBe(new Date(T0 - 20_000).toISOString());
    expect(within(card).getByText('код 503 · 182 мс')).toBeTruthy();
  });
  it('no text: "HTTP {status}", and the status is not repeated; neither: "Ошибка без текста"', async () => {
    const card = await lastError(loaded([point(1000, 'fail', { error: '  ', latency_ms: null })]));
    expect(within(card).getByText('HTTP 503')).toBeTruthy();
    expect(within(card).queryByText(/код 503/)).toBeNull();
    cleanup();
    expect(takeUnexpectedErrors()).toEqual([]);
    const other = await lastError(loaded([point(1000, 'fail', { error: null, status: null, latency_ms: -5 })]));
    expect(within(other).getByText('Ошибка без текста')).toBeTruthy();
    expect(within(other).queryByText(/мс/)).toBeNull();
  });
  it('only passes and no data: says there is no error', async () => {
    const card = await lastError(loaded([point(1000, 'no_data', { error: 'agent offline' }), point(2000, 'ok')]));
    expect(within(card).getByText('Среди последних результатов проверки ошибок нет.')).toBeTruthy();
    expect(within(card).queryByText('agent offline')).toBeNull();
  });
  it('no results at all: the same placeholder', async () => {
    const card = await lastError(loaded([]));
    expect(within(card).getByText('Среди последних результатов проверки ошибок нет.')).toBeTruthy();
  });
  it('a 403: a placeholder, no retry', async () => {
    const card = await lastError(loaded<readonly ResultPoint[] | Denied>(DENIED));
    expect(within(card).getByText('Результаты проверки недоступны при вашем доступе.')).toBeTruthy();
    expect(within(card).queryByRole('button')).toBeNull();
  });
  it('no check: a placeholder', async () => {
    const card = await lastError(loaded<readonly ResultPoint[]>(undefined), null);
    expect(within(card).getByText('Инцидент не связан с проверкой.')).toBeTruthy();
    expect(within(card).queryByRole('button')).toBeNull();
  });
  it('loading: a busy status line', async () => {
    const card = await lastError(loaded<readonly ResultPoint[]>(undefined));
    expect(within(card).getByRole('status').textContent).toBe('Загружаем результаты проверки…');
  });
  it('failed: says so and asks again on retry', async () => {
    const refetch = vi.fn();
    const card = await lastError(loaded<readonly ResultPoint[]>(undefined, true, refetch));
    expect(within(card).getByText('Не удалось загрузить результаты проверки.')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'Повторить' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });
  it('a refresh failed after a success: the last error stays, with a note', async () => {
    const card = await lastError(loaded([point(1000, 'fail')], true));
    expect(within(card).getByText('HTTP 503: fcm: quota exceeded')).toBeTruthy();
    expect(within(card).getByText('Результаты не обновились, показаны последние полученные.')).toBeTruthy();
  });
  it('control characters of the error text are not shown', async () => {
    const card = await lastError(loaded([point(1000, 'fail', { error: `bad‮gateway` })]));
    expect(within(card).getByText('badgateway')).toBeTruthy();
  });
  it('in English', async () => {
    const card = await lastError(loaded([point(1000, 'fail', { error: null })]), uuid(801), EN);
    expect(within(card).getByText('HTTP 503')).toBeTruthy();
    expect(within(card).getByText(/location: fra/)).toBeTruthy();
  });
});

describe('T-432: a denial in the last error is put in words by the check kind, as in K1 (Q-59)', () => {
  const denied = (error: string, extra: Partial<ResultPoint> = {}) => loaded([point(1000, 'fail', { error, status: null, ...extra })]);

  it.each([
    ['auth_failed', 'node', 'доступ запрещён (401): проверьте или обновите токен'],
    ['forbidden', 'k8s', 'доступ запрещён (403): у токена нет прав'],
    ['auth_failed', 'postgres', 'доступ запрещён: проверьте или обновите учётные данные'],
    ['forbidden', 'redis', 'доступ запрещён: у учётной записи нет прав'],
  ] as const)('"%s" of a %s check: the words, never the code', async (code, kind, words) => {
    const card = await lastError(denied(code), uuid(801), RU, kind);
    expect(card.querySelector('.inc-error-text')?.textContent).toBe(words);
    expect(within(card).queryByText(code)).toBeNull();
  });
  it('the params of the stored text stay visible as data (control characters dropped)', async () => {
    const card = await lastError(denied('auth_failed (host=db.example.com)'), uuid(801), RU, 'postgres');
    expect(within(card).getByText('доступ запрещён: проверьте или обновите учётные данные (host=db.example.com)')).toBeTruthy();
    cleanup();
    expect(takeUnexpectedErrors()).toEqual([]);
    const other = await lastError(denied('forbidden (ns=prod\u202e)'), uuid(801), RU, 'k8s');
    expect(within(other).getByText('доступ запрещён (403): у токена нет прав (ns=prod)')).toBeTruthy();
  });
  it('in English, both codes', async () => {
    const card = await lastError(denied('auth_failed'), uuid(801), EN, 'node');
    expect(within(card).getByText('access denied (401): check or renew the token')).toBeTruthy();
    cleanup();
    expect(takeUnexpectedErrors()).toEqual([]);
    const other = await lastError(denied('forbidden (vhost=/)'), uuid(801), EN, 'rabbitmq');
    expect(within(other).getByText('access denied: the account has no permission (vhost=/)')).toBeTruthy();
  });
  it('the status and the latency are still shown beside the words', async () => {
    const card = await lastError(denied('auth_failed', { status: 401 }), uuid(801), RU, 'http');
    expect(within(card).getByText('доступ запрещён (401): проверьте или обновите токен')).toBeTruthy();
    expect(within(card).getByText('код 401 · 182 мс')).toBeTruthy();
  });
  it('the kind unknown (not read, a 403, a failure): the raw error, as before', async () => {
    const card = await lastError(denied('auth_failed (host=db.example.com)'));
    expect(within(card).getByText('auth_failed (host=db.example.com)')).toBeTruthy();
    expect(within(card).queryByText(/доступ запрещён/)).toBeNull();
  });
  it.each(['forbidden_by_proxy', 'HTTP 403: forbidden', 'auth_failed: bad password', 'auth_failed ()', `forbidden (${'x'.repeat(1000)})`])(
    'anything else stays the raw text, even with the kind: %s',
    async (error) => {
      const card = await lastError(denied(error), uuid(801), RU, 'k8s');
      expect(card.querySelector('.inc-error-text')?.textContent).toBe(error.slice(0, 1000));
      expect(within(card).queryByText(/доступ запрещён/)).toBeNull();
    },
  );
});

describe('T-432: the check is read for its kind only when the last error is a denial', () => {
  type ReadKind = (checkId: string, signal: AbortSignal) => Promise<CheckKindValue | null>;
  const failure = (error: string): ResultPoint => point(1000, 'fail', { error, status: null });
  const settle = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 0); }));

  async function page(results: readonly ResultPoint[], read: ReadKind | null, who: Who = RU) {
    const fake = createFakeIncidentsSource(sampleIncidents(T0), { now: () => T0, results: { [uuid(801)]: results } });
    const spy = vi.fn(read ?? (() => Promise.resolve(null)));
    const source = read === null ? fake : { ...fake, checkKind: spy };
    await mount(<IncidentView source={source} incidentId={uuid(1)} />, who, manualClock());
    const card = await screen.findByRole('region', { name: who.locale === 'en' ? 'Last error' : 'Последняя ошибка' });
    return { spy, card };
  }

  it('a denial: the check of the incident is read once and its kind words the error', async () => {
    const { spy, card } = await page([failure('auth_failed (host=db.example.com)')], () => Promise.resolve('postgres'));
    expect(await within(card).findByText('доступ запрещён: проверьте или обновите учётные данные (host=db.example.com)')).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toBe(uuid(801));
  });
  it('in English', async () => {
    const { card } = await page([failure('forbidden')], () => Promise.resolve('k8s'), EN);
    expect(await within(card).findByText('access denied (403): the token has no permission')).toBeTruthy();
  });
  it('any other error: no request for the check', async () => {
    const { spy, card } = await page([failure('HTTP 503: fcm: quota exceeded')], () => Promise.resolve('k8s'));
    expect(await within(card).findByText('HTTP 503: fcm: quota exceeded')).toBeTruthy();
    await settle();
    expect(spy).not.toHaveBeenCalled();
  });
  it.each([
    ['a 403', () => Promise.reject(new ApiError({ code: 'forbidden', status: 403, message: 'no' }))],
    ['a failure', () => Promise.reject(new ApiError({ code: 'not_found', status: 404, message: 'gone' }))],
    ['a kind this client does not know', () => Promise.resolve(null)],
  ] as const)('%s: the raw error stays, asked once', async (_case, read: ReadKind) => {
    const { spy, card } = await page([failure('auth_failed')], read);
    await vi.waitFor(() => { expect(spy).toHaveBeenCalledTimes(1); });
    await settle();
    expect(within(card).getByText('auth_failed')).toBeTruthy();
    expect(within(card).queryByText(/доступ запрещён/)).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
  });
  it('a source that cannot read the check (the demo data): the raw error', async () => {
    const { card } = await page([failure('forbidden')], null);
    expect(await within(card).findByText('forbidden')).toBeTruthy();
  });
});

describe('A2 messages', () => {
  it('every Russian key has an English twin and none is empty', () => {
    expect(Object.keys(messages.en).sort()).toEqual(Object.keys(messages.ru).sort());
    const keys = ['chainTitle', 'chainRootCause', 'chainApart', 'chainHidden', 'chainGrouped', 'lastTitle', 'lastNone', 'lastFailed', 'personYou', 'personUnlisted', 'chainDenied', 'lastDenied', 'chainUnknownService', 'evAckedBy', 'evNoteBy', 'leadOwner'] as const;
    for (const key of keys) {
      for (const bundle of [messages.ru, messages.en]) {
        const value: unknown = bundle[key];
        expect(value, key).toBeTruthy();
      }
    }
  });
});
