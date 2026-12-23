// O4 "Найдено в сети агента" (T-391): the card over GET /agents/{id}/discoveries and its «добавить», through the real wizard.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError } from '../../app/api/errors';
import { ApiError } from '../../app/public';
import type { SessionCompany, SessionSnapshot } from '../../app/session/types';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import type { DiscoveredEntry } from './contract';
import { DISCOVERY_SHOWN } from './discovery';
import { createFakeOnboardingSource, type FakeOnboarding, type FakeOnboardingOptions } from './fake';
import { apiError, mountWizard, WITH_COMPANY } from './harness.test-utils';
import type { OnboardingSource } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const AGENT = '00000000-0000-4000-8000-0000000000a1';
const first = WITH_COMPANY.companies[0];
if (first === undefined) throw new Error('fixture');
const company: SessionCompany = first;
const PROD = company.environments.find((e) => e.key === 'production')?.id ?? '';
const STAGING = company.environments.find((e) => e.key === 'staging')?.id ?? '';

const MOCKUP: readonly DiscoveredEntry[] = [
  { kind: 'postgres', host: '10.0.4.12', port: 5432 },
  { kind: 'redis', host: '10.0.4.20', port: 6379 },
  { kind: 'rabbitmq', host: '10.0.4.31', port: 15672 },
];

const click = (el: HTMLElement): void => { fireEvent.click(el); };
const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const card = (): HTMLElement => screen.getByText('Найдено в сети агента').parentElement as HTMLElement;
const reads = (source: FakeOnboarding): string[] => source.calls.filter((c) => c.startsWith('discovered'));
const maybe = (): NetworkError => new NetworkError(new Error('down'), true);
/** A definite refusal (4xx): the attempt is over, the next press is a new action. */
const refused = (): ApiError => new ApiError({ code: 'validation_failed', status: 400, message: 'refused' });

function withCompany(extra: Partial<SessionCompany>): SessionSnapshot {
  return { ...WITH_COMPANY, companies: [{ ...company, ...extra }] };
}

/** The wizard at O4 with the agent created (name a1) and not yet online. */
async function agentCreated(source: OnboardingSource & Pick<FakeOnboarding, 'connect'>, snapshot = WITH_COMPANY, maxWaitMs?: number, pick?: () => void): Promise<void> {
  await mountWizard(source, snapshot, undefined, maxWaitMs);
  await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
  click(button('Пропустить'));
  await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
  type(screen.getByLabelText(/Имя агента/), 'a1');
  pick?.();
  click(button('Получить команду'));
  await screen.findByLabelText('Команда установки');
}

async function connected(options: FakeOnboardingOptions = {}, snapshot = WITH_COMPANY): Promise<FakeOnboarding> {
  const source = createFakeOnboardingSource(options);
  await agentCreated(source, snapshot);
  source.connect();
  await screen.findByText('Агент a1 подключился');
  return source;
}

describe('O4 found in the agent network: reading', () => {
  it('asks nothing before the agent is online, then lists what it found as the mockup', async () => {
    const source = createFakeOnboardingSource({ discovered: MOCKUP });
    await agentCreated(source);
    expect(within(card()).getByText('Агент просканирует стандартные порты в указанной подсети — если разрешите')).toBeTruthy();
    expect(within(card()).getByText('Список появится, когда агент подключится.')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 60));
    expect(reads(source)).toEqual([]);
    source.connect();
    const list = await within(card()).findByRole('list', { name: 'Найдено в сети агента' });
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'PostgreSQL · 10.0.4.12:5432добавить',
      'Redis · 10.0.4.20:6379добавить',
      'RabbitMQ · 10.0.4.31:15672добавить',
    ]);
    expect(reads(source)).toEqual([`discovered ${AGENT}`]);
  });

  it('a11y: one named «добавить» per row whose name starts with its visible text, the icons are hidden', async () => {
    await connected({ discovered: MOCKUP });
    const add = await within(card()).findByRole('button', { name: 'Добавить PostgreSQL · 10.0.4.12:5432' });
    expect(add.textContent).toBe('добавить');
    expect(within(card()).getAllByRole('button', { name: /^Добавить / })).toHaveLength(3);
    for (const svg of card().querySelectorAll('svg')) expect(svg.getAttribute('aria-hidden')).toBe('true');
  });

  it('loading: says it is looking while the answer is on its way', async () => {
    const fake = createFakeOnboardingSource({ discovered: MOCKUP });
    const source = { ...fake, discovered: () => new Promise<never>(() => undefined) };
    await agentCreated(source);
    fake.connect();
    expect((await within(card()).findByText('Смотрим, что нашёл агент…')).getAttribute('role')).toBe('status');
  });

  it('empty: the agent scanned and found nothing', async () => {
    await connected({ discovered: [] });
    expect(await within(card()).findByText('Агент просканировал сеть и ничего не нашёл.')).toBeTruthy();
    expect(within(card()).queryByRole('list')).toBeNull();
  });

  it('an API error is said with a retry that asks again', async () => {
    let n = 0;
    const source = await connected({ discovered: MOCKUP, fail: (call) => (call.startsWith('discovered') && (n += 1) === 1 ? apiError(500, 'internal') : null) });
    expect(await within(card()).findByText('Не удалось получить список найденного.')).toBeTruthy();
    click(within(card()).getByRole('button', { name: 'Повторить' }));
    expect(await within(card()).findByText('PostgreSQL · 10.0.4.12:5432')).toBeTruthy();
    expect(reads(source)).toHaveLength(2);
  });

  it('a network failure is the same failure, never an endless wait', async () => {
    const source = await connected({ fail: (call) => (call.startsWith('discovered') ? new NetworkError(new Error('down')) : null) });
    expect(await within(card()).findByText('Не удалось получить список найденного.')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 100));
    expect(reads(source)).toHaveLength(1);
  });

  it('403: says who may see it, offers no retry and asks nothing more', async () => {
    const source = await connected({ fail: (call) => (call.startsWith('discovered') ? apiError(403, 'forbidden') : null) });
    expect(await within(card()).findByText(/видят участники с доступом ко всей компании/)).toBeTruthy();
    expect(within(card()).queryByRole('button')).toBeNull();
    await new Promise((r) => setTimeout(r, 100));
    expect(reads(source)).toHaveLength(1);
  });

  it('not reporting yet: says so and asks again until the list comes', async () => {
    const source = await connected({ discovered: MOCKUP, reportedAfter: 2 });
    expect(await within(card()).findByText(/ещё не прислал результаты сканирования/)).toBeTruthy();
    expect(await within(card()).findByText('Redis · 10.0.4.20:6379')).toBeTruthy();
    expect(reads(source)).toHaveLength(3);
    await new Promise((r) => setTimeout(r, 80));
    // the list came: no more asking
    expect(reads(source)).toHaveLength(3);
  });

  it('never reporting: stops after the limit, says why, and "check again" asks again', async () => {
    const source = await connected({ discovered: MOCKUP, reportedAfter: Infinity });
    expect(await within(card()).findByText(/Агент не прислал результаты сканирования/)).toBeTruthy();
    const stopped = reads(source).length;
    // asked more than once, and fewer times than one look per 20 ms for 200 ms plus a margin
    expect(stopped).toBeGreaterThan(1);
    expect(stopped).toBeLessThan(15);
    await new Promise((r) => setTimeout(r, 80));
    expect(reads(source)).toHaveLength(stopped);
    click(within(card()).getByRole('button', { name: 'Проверить снова' }));
    await waitFor(() => { expect(reads(source).length).toBeGreaterThan(stopped); });
  });

  it('agent offline: when the wait for the agent gives up the card says the agent is not connected', async () => {
    const source = createFakeOnboardingSource({ discovered: MOCKUP });
    await agentCreated(source, WITH_COMPANY, 60);
    expect(await screen.findByText(/так и не подключился/)).toBeTruthy();
    expect(within(card()).getByText('Агент не подключён: список появится после подключения.')).toBeTruthy();
    expect(reads(source)).toEqual([]);
  });

  it(`shows the first ${String(DISCOVERY_SHOWN)} rows and "show all" opens the rest`, async () => {
    const many = Array.from({ length: DISCOVERY_SHOWN + 2 }, (_, i) => ({ kind: 'redis', host: `10.0.5.${String(i + 1)}`, port: 6379 }));
    await connected({ discovered: many });
    const list = await within(card()).findByRole('list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(DISCOVERY_SHOWN);
    click(within(card()).getByRole('button', { name: `Показать все (${String(many.length)})` }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(many.length);
    expect(within(card()).queryByRole('button', { name: /Показать все/ })).toBeNull();
  });

  it('a kind this client does not know, or a host the contract refuses, is listed and left to the services section', async () => {
    await connected({ discovered: [{ kind: 'mongodb', host: '10.0.4.40', port: 27017 }, { kind: 'redis', host: 'fe80::1%eth0', port: 6379 }, ...MOCKUP.slice(0, 1)] });
    const list = await within(card()).findByRole('list');
    const [mongo, zoned, pg] = within(list).getAllByRole('listitem');
    expect(mongo?.textContent).toBe('mongodb · 10.0.4.40:27017вручную');
    expect(zoned?.textContent).toBe('Redis · [fe80::1%eth0]:6379вручную');
    expect(within(pg as HTMLElement).getByRole('button', { name: /^Добавить/ })).toBeTruthy();
    expect(within(card()).getByText('Такой сервис добавляется вручную в разделе «Сервисы».')).toBeTruthy();
  });
});

describe('O4 found in the agent network: who', () => {
  it('a viewer sees the list without «добавить» and reads who may add', async () => {
    const source = await connected({ discovered: MOCKUP }, withCompany({ role: 'viewer' }));
    await within(card()).findByText('PostgreSQL · 10.0.4.12:5432');
    expect(within(card()).queryByRole('button')).toBeNull();
    expect(within(card()).getByText('Добавлять сервисы может инженер или администратор.')).toBeTruthy();
    expect(source.calls.filter((c) => c.startsWith('createService'))).toEqual([]);
  });

  it('an engineer of the whole company may add', async () => {
    await connected({ discovered: MOCKUP }, withCompany({ role: 'engineer' }));
    expect(await within(card()).findAllByRole('button', { name: /^Добавить / })).toHaveLength(3);
  });

  it('a member limited to some environments is not shown the list and nothing is asked', async () => {
    const source = await connected({ discovered: MOCKUP }, withCompany({ role: 'admin', unrestrictedScope: false }));
    expect(within(card()).getByText(/видят участники с доступом ко всей компании/)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 60));
    expect(reads(source)).toEqual([]);
  });
});

describe('O4 found in the agent network: «добавить»', () => {
  const pgAdd = (): HTMLElement => within(card()).getByRole('button', { name: 'Добавить PostgreSQL · 10.0.4.12:5432' });
  const pgRow = (): HTMLElement => within(card()).getByText('PostgreSQL · 10.0.4.12:5432').parentElement as HTMLElement;

  it('creates the service in production and a tcp check through this agent; the row says it is added', async () => {
    const source = await connected({ discovered: MOCKUP });
    await within(card()).findByText('PostgreSQL · 10.0.4.12:5432');
    click(pgAdd());
    expect((await within(pgRow()).findByText('добавлен')).getAttribute('role')).toBe('status');
    expect(within(pgRow()).queryByRole('button')).toBeNull();
    expect(source.calls.filter((c) => c.startsWith('create') && !c.startsWith('createAgent'))).toEqual([
      'createService 10.0.4.12:5432',
      `createCheck 00000000-0000-4000-8000-000000001001 tcp 10.0.4.12:5432 agent:${AGENT}`,
    ]);
    expect(source.bodies.slice(1)).toEqual([
      { name: '10.0.4.12:5432', type: 'postgres', envs: [{ env_id: PROD, base_url: null, enabled: true }] },
      { kind: 'tcp', config: { host: '10.0.4.12', port: 5432 }, run_from: [`agent:${AGENT}`], min_locations: 1 },
    ]);
    // the other rows are untouched
    expect(within(card()).getAllByRole('button', { name: /^Добавить / })).toHaveLength(2);
  });

  it('an agent of staging only: the service goes to staging', async () => {
    const source = createFakeOnboardingSource({ discovered: MOCKUP });
    await agentCreated(source, WITH_COMPANY, undefined, () => {
      click(screen.getByRole('checkbox', { name: 'production' }));
      click(screen.getByRole('checkbox', { name: 'staging' }));
    });
    source.connect();
    await within(card()).findByText('PostgreSQL · 10.0.4.12:5432');
    click(pgAdd());
    await within(pgRow()).findByText('добавлен');
    expect(source.bodies[1]).toEqual({ name: '10.0.4.12:5432', type: 'postgres', envs: [{ env_id: STAGING, base_url: null, enabled: true }] });
  });

  it('a refused service is said in the row; the retry is a new action with a new key', async () => {
    let n = 0;
    const source = await connected({ discovered: MOCKUP, fail: (call) => (call.startsWith('createService') && (n += 1) === 1 ? refused() : null) });
    await within(card()).findByText('PostgreSQL · 10.0.4.12:5432');
    click(pgAdd());
    expect(await within(pgRow()).findByText('не добавлен')).toBeTruthy();
    click(within(pgRow()).getByRole('button', { name: 'Повторить добавление PostgreSQL · 10.0.4.12:5432' }));
    await within(pgRow()).findByText('добавлен');
    const [, first, second] = source.keys;
    expect(first).not.toBe(second);
  });

  it('an unknown outcome is retried with the SAME key', async () => {
    let n = 0;
    const source = await connected({ discovered: MOCKUP, fail: (call) => (call.startsWith('createService') && (n += 1) === 1 ? maybe() : null) });
    await within(card()).findByText('PostgreSQL · 10.0.4.12:5432');
    click(pgAdd());
    expect(await within(pgRow()).findByText(/неизвестно, добавлен ли/)).toBeTruthy();
    click(within(pgRow()).getByRole('button', { name: /^Повторить добавление/ }));
    await within(pgRow()).findByText('добавлен');
    const [, first, second] = source.keys;
    expect(first).toBe(second);
  });

  it('a refusal of one row never renews the kept key of another row (ports 6379 and 63790)', async () => {
    const items = [{ kind: 'redis', host: '10.0.4.20', port: 6379 }, { kind: 'redis', host: '10.0.4.20', port: 63790 }];
    const tries = new Map<string, number>();
    const source = await connected({
      discovered: items,
      fail: (call) => {
        const n = (tries.get(call) ?? 0) + 1;
        tries.set(call, n);
        if (call === 'createService 10.0.4.20:63790' && n === 1) return maybe();
        if (call === 'createService 10.0.4.20:6379') return refused();
        return null;
      },
    });
    click(await within(card()).findByRole('button', { name: 'Добавить Redis · 10.0.4.20:63790' }));
    await within(card()).findByText(/неизвестно, добавлен ли/);
    click(within(card()).getByRole('button', { name: 'Добавить Redis · 10.0.4.20:6379' }));
    await within(card()).findByText('не добавлен');
    click(within(card()).getByRole('button', { name: 'Повторить добавление Redis · 10.0.4.20:63790' }));
    await within(card()).findByText('добавлен');
    const [, longFirst, , longRetry] = source.keys;
    expect(longRetry).toBe(longFirst);
  });

  it('a taken name is said and not offered again', async () => {
    const source = await connected({ discovered: MOCKUP, fail: (call) => (call.startsWith('createService') ? apiError(409, 'conflict') : null) });
    await within(card()).findByText('PostgreSQL · 10.0.4.12:5432');
    click(pgAdd());
    expect(await within(pgRow()).findByText('сервис с таким названием уже есть')).toBeTruthy();
    expect(within(pgRow()).queryByRole('button')).toBeNull();
    expect(source.calls.filter((c) => c.startsWith('createCheck'))).toEqual([]);
  });

  it('no right to add: said in the row, no retry', async () => {
    await connected({ discovered: MOCKUP, fail: (call) => (call.startsWith('createService') ? apiError(403, 'forbidden') : null) });
    await within(card()).findByText('PostgreSQL · 10.0.4.12:5432');
    click(pgAdd());
    expect(await within(pgRow()).findByText('нет права добавлять сервисы')).toBeTruthy();
    expect(within(pgRow()).queryByRole('button')).toBeNull();
  });

  it('a 403 on the check after the service was saved: the row stays and says the service is added but the check needs a right (T-391)', async () => {
    const source = await connected({ discovered: MOCKUP, fail: (call) => (call.startsWith('createCheck') ? apiError(403, 'forbidden') : null) });
    await within(card()).findByText('PostgreSQL · 10.0.4.12:5432');
    click(pgAdd());
    expect(await within(pgRow()).findByText('сервис добавлен; нет права добавить проверку')).toBeTruthy();
    expect(within(card()).queryByText('нет права добавлять сервисы')).toBeNull();
    // the found item (now a saved service) is still listed; asking again would be refused again
    expect(within(pgRow()).getByText('PostgreSQL · 10.0.4.12:5432')).toBeTruthy();
    expect(within(pgRow()).queryByRole('button')).toBeNull();
    expect(source.calls.filter((c) => c.startsWith('createService'))).toEqual(['createService 10.0.4.12:5432']);
    expect(source.calls.filter((c) => c.startsWith('createCheck'))).toHaveLength(1);
  });

  it('the service is saved but its check fails: the retry attaches the check to the SAME service', async () => {
    let n = 0;
    const source = await connected({ discovered: MOCKUP, fail: (call) => (call.startsWith('createCheck') && (n += 1) === 1 ? refused() : null) });
    await within(card()).findByText('PostgreSQL · 10.0.4.12:5432');
    click(pgAdd());
    expect(await within(pgRow()).findByText('сервис добавлен, проверка нет')).toBeTruthy();
    click(within(pgRow()).getByRole('button', { name: /^Повторить добавление/ }));
    await within(pgRow()).findByText('добавлен');
    expect(source.calls.filter((c) => c.startsWith('createService'))).toEqual(['createService 10.0.4.12:5432']);
    const checks = source.calls.filter((c) => c.startsWith('createCheck'));
    expect(checks).toHaveLength(2);
    expect(checks[0]).toBe(checks[1]);
    // a definite refusal: the retry of the check is a new action
    const [, , checkFirst, checkSecond] = source.keys;
    expect(checkFirst).not.toBe(checkSecond);
  });

  it('the check ends unknown (5xx): said as such, the retry repeats the SAME check request on the same service', async () => {
    let n = 0;
    const source = await connected({ discovered: MOCKUP, fail: (call) => (call.startsWith('createCheck') && (n += 1) === 1 ? apiError(500, 'internal') : null) });
    await within(card()).findByText('PostgreSQL · 10.0.4.12:5432');
    click(pgAdd());
    expect(await within(pgRow()).findByText(/неизвестно, добавлена ли проверка/)).toBeTruthy();
    click(within(pgRow()).getByRole('button', { name: /^Повторить добавление/ }));
    await within(pgRow()).findByText('добавлен');
    expect(source.calls.filter((c) => c.startsWith('createService'))).toHaveLength(1);
    const [, , checkFirst, checkSecond] = source.keys;
    expect(checkFirst).toBe(checkSecond);
  });

  it('a double press creates one service', async () => {
    const fake = createFakeOnboardingSource({ discovered: MOCKUP });
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => { release = r; });
    const source: OnboardingSource & Pick<FakeOnboarding, 'connect'> = { ...fake, createService: async (body, key) => { await held; return fake.createService(body, key); } };
    await agentCreated(source);
    fake.connect();
    await within(card()).findByText('PostgreSQL · 10.0.4.12:5432');
    const add = pgAdd();
    click(add);
    click(add);
    await within(pgRow()).findByText('добавляем…');
    release();
    await within(pgRow()).findByText('добавлен');
    expect(fake.calls.filter((c) => c.startsWith('createService'))).toHaveLength(1);
  });
});
