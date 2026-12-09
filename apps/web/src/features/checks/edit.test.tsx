import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { CheckFormView, backPath } from './CheckFormPage';
import type { StoredCheck } from './contract';
import { createFakeCheckFormSource, FAKE_CHECKS, FAKE_SERVICE, type FakeOptions } from './fake';
import { build, draftFromCheck, probeSignature, updateBody } from './model';
import { createHttpCheckFormSource } from './source';

const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };
const CLOCK = (): number => Date.UTC(2026, 11, 4, 12);
const HTTP = FAKE_CHECKS[0]!;
const PG = FAKE_CHECKS[1]!;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

async function edit(options: FakeOptions = {}, checkId = HTTP.id, role: RoleOptions = OWNER) {
  const fake = createFakeCheckFormSource(options);
  const app = await renderProbe(<CheckFormView source={fake} serviceId={FAKE_SERVICE.id} mode={{ kind: 'edit', checkId }} now={CLOCK} />, role);
  return { fake, app };
}

const field = (name: RegExp | string) => screen.findByLabelText(name);
const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };
const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /Сохранить изменения|Save changes/ });
const testButton = () => screen.getByRole('button', { name: /^(Проверить|Повторить)$/ });

async function severityWarning(): Promise<void> {
  type(await field('Важность при сбое'), 'warning');
  await waitFor(() => { expect(saveButton().disabled).toBe(false); });
}

describe('K1 for a saved check: prefill', () => {
  it('opens the saved HTTP check with its values, its kind fixed, and nothing to save yet', async () => {
    await edit();
    expect(await screen.findByRole('heading', { level: 1, name: 'Изменить проверку' })).toBeTruthy();
    expect((await field('Путь от базового URL') as HTMLInputElement).value).toBe('/push-api/health');
    expect(screen.getByLabelText<HTMLInputElement>(/^Код ответа/).value).toBe('200');
    expect(screen.getByLabelText<HTMLInputElement>(/^Поле JSON/).value).toBe('$.status');
    expect(screen.getAllByLabelText<HTMLInputElement>('Имя заголовка').map((h) => h.value)).toEqual(['Authorization', 'X-Trace']);
    expect(screen.getByDisplayValue('gateway-health-token')).toBeTruthy();
    expect(screen.getByDisplayValue('dozor')).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Москва' }).checked).toBe(true);
    // the kind is read-only: no radio group of kinds
    expect(screen.queryByRole('group', { name: 'Тип проверки' })).toBeNull();
    expect(screen.getByText(/Тип сохранённой проверки не меняется/)).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
    expect(screen.getByText('Изменений пока нет.')).toBeTruthy();
  });

  it('opens a Postgres check with its secrets, SSL switch, agent and environment', async () => {
    await edit({}, PG.id);
    expect((await field('Хост') as HTMLInputElement).value).toBe('rc1a-pg.mdb.yandexcloud.net');
    expect(screen.getByLabelText<HTMLInputElement>('Порт').value).toBe('6432');
    expect(screen.getByLabelText<HTMLSelectElement>(/^Пароль/).value).toBe('pg-monitor-password');
    expect(screen.getByLabelText<HTMLSelectElement>('CA-сертификат').value).toBe('yc-root-ca');
    const sslSwitch = screen.getByRole<HTMLInputElement>('switch', { name: 'Подключаться по SSL' });
    expect(sslSwitch.checked || sslSwitch.getAttribute('aria-checked') === 'true').toBe(true);
    expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: 'агент acme-dc-1' })).checked).toBe(true);
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'staging' }).checked).toBe(false);
    expect(screen.getByLabelText<HTMLSelectElement>('Важность при сбое').value).toBe('warning');
  });

  it('a check that is gone (404), or of another service, is a "no such check" screen', async () => {
    await edit({ checks: [] });
    expect(await screen.findByRole('heading', { name: 'Такой проверки нет' })).toBeTruthy();
    cleanup();
    await edit({ checks: [{ ...HTTP, serviceId: '00000000-0000-4000-8000-000000000a99' }] });
    expect(await screen.findByRole('heading', { name: 'Такой проверки нет' })).toBeTruthy();
    expect(screen.queryByLabelText('Путь от базового URL')).toBeNull();
  });

  it('a kind this client does not know is not offered for editing', async () => {
    await edit({ checks: [{ ...HTTP, kind: 'smtp' }] });
    expect(await screen.findByRole('heading', { name: 'Эту проверку здесь не изменить' })).toBeTruthy();
  });

  it('a viewer gets the forbidden screen and the check is not read', async () => {
    const { fake } = await edit({}, HTTP.id, { role: 'viewer', unrestrictedScope: true });
    expect(await screen.findByRole('heading', { name: /доступ/i })).toBeTruthy();
    expect(fake.calls.updates).toHaveLength(0);
  });
});

describe('K1 for a saved check: saving', () => {
  it('a change of severity only is saved without a test, as a PATCH body of the contract, then back to the service', async () => {
    const { fake, app } = await edit();
    await severityWarning();
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(1); });
    const sent = fake.calls.updates[0]!;
    expect(sent.id).toBe(HTTP.id);
    expect(sent.body).toMatchObject({ kind: 'http', severity: 'warning', interval_s: 30, timeout_ms: 5000, run_from: ['fra', 'hel', 'msk'], env_ids: null });
    expect(sent.body['config']).toEqual(HTTP.config);
    // min_locations (2 of 3) stays as saved, the flapping window is never sent
    expect('min_locations' in sent.body).toBe(false);
    expect('flap_n' in sent.body).toBe(false);
    expect(fake.calls.tests).toHaveLength(0);
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe(`/services/${FAKE_SERVICE.id}`); });
  });

  it('a change of the probe needs a passed test before saving', async () => {
    const { fake } = await edit();
    type(await field('Путь от базового URL'), '/other');
    await waitFor(() => { expect(screen.getByText(/Параметры проверки изменены/)).toBeTruthy(); });
    expect(saveButton().disabled).toBe(true);
    fireEvent.click(testButton());
    await screen.findByText('Проверка прошла');
    await waitFor(() => { expect(saveButton().disabled).toBe(false); });
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(1); });
    expect(fake.calls.updates[0]!.body).toMatchObject({ config: { path: '/other' } });
  });

  it('fewer locations than min_locations asks for: it follows the number of locations', async () => {
    const { fake } = await edit();
    await field('Путь от базового URL');
    for (const name of ['Хельсинки', 'Москва']) fireEvent.click(screen.getByRole('checkbox', { name }));
    fireEvent.click(testButton());
    await screen.findByText('Проверка прошла');
    await waitFor(() => { expect(saveButton().disabled).toBe(false); });
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(1); });
    expect(fake.calls.updates[0]!.body).toMatchObject({ run_from: ['fra'], min_locations: 1 });
  });

  it('a check deleted meanwhile (404 on save) says so and nothing can be saved', async () => {
    await edit({ fail: (c) => (c === 'update' ? new ApiError({ code: 'not_found', status: 404, message: 'gone' }) : null) });
    await severityWarning();
    fireEvent.click(saveButton());
    expect(await screen.findByText(/Проверку удалили, пока форма была открыта/)).toBeTruthy();
    await waitFor(() => { expect(saveButton().disabled).toBe(true); });
  });

  it('a conflict (409) is said with a way to load the check again, which drops the edit', async () => {
    let reads = 0;
    await edit({ fail: (c) => { if (c === 'check') reads += 1; return c === 'update' ? new ApiError({ code: 'conflict', status: 409, message: 'changed' }) : null; } });
    await severityWarning();
    fireEvent.click(saveButton());
    expect(await screen.findByText(/из-за конфликта/)).toBeTruthy();
    const before = reads;
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить заново' }));
    await waitFor(() => { expect(reads).toBe(before + 1); });
    await waitFor(() => { expect(screen.getByLabelText<HTMLSelectElement>('Важность при сбое').value).toBe('critical'); });
    expect(screen.queryByText(/из-за конфликта/)).toBeNull();
  });

  it('a validation error (422) is shown at the field the server names', async () => {
    await edit({ fail: (c) => (c === 'update' ? new ApiError({ code: 'validation_failed', status: 422, message: 'bad', field: 'config.path' }) : null) });
    await severityWarning();
    fireEvent.click(saveButton());
    expect(await screen.findByText('Сервер не принял изменения. Исправьте параметры и повторите.')).toBeTruthy();
    expect(screen.getByText('Сервер не принял это значение.')).toBeTruthy();
    expect(screen.getByLabelText('Путь от базового URL').getAttribute('aria-invalid')).toBe('true');
  });

  it('a 403 on save is said in place', async () => {
    await edit({ fail: (c) => (c === 'update' ? new ApiError({ code: 'forbidden', status: 403, message: 'no' }) : null) });
    await severityWarning();
    fireEvent.click(saveButton());
    expect(await screen.findByText('У вас нет прав изменять проверки этого сервиса.')).toBeTruthy();
  });

  it('an unknown outcome (503) says "may be saved" and saving again sends the same body', async () => {
    let calls = 0;
    const { fake } = await edit({ fail: (c) => (c === 'update' && ++calls === 1 ? new ApiError({ code: 'unknown_code', status: 503, message: 'down' }) : null) });
    await severityWarning();
    fireEvent.click(saveButton());
    expect(await screen.findByText(/Не знаем, сохранились ли изменения/)).toBeTruthy();
    await waitFor(() => { expect(saveButton().disabled).toBe(false); });
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(2); });
    expect(fake.calls.updates[1]!.body).toEqual(fake.calls.updates[0]!.body);
  });

  it('English', async () => {
    await edit({}, HTTP.id, { ...OWNER, locale: 'en' });
    expect(await screen.findByRole('heading', { level: 1, name: 'Edit check' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeTruthy();
  });
});

describe('the model of a saved check', () => {
  const ctx = { nowMs: CLOCK(), timezone: 'Europe/Moscow' };
  const svc = FAKE_SERVICE;
  const stored = (kind: string, config: Record<string, unknown>, extra: Partial<StoredCheck> = {}): StoredCheck => ({ ...HTTP, kind, config, ...extra });
  const roundTrip = (check: StoredCheck) => {
    if (check.kind === 'smtp') throw new Error('unknown');
    const draft = draftFromCheck(check, check.kind as 'http', svc, ctx);
    return build(draft, svc, ctx);
  };

  it.each([
    ['ssl', { host: 'gateway.padelapp.club', port: 443, warn_days: 14, crit_days: 3 }],
    ['kafka', { brokers: ['k1:9092', 'k2:9092'], tls: false, min_brokers: 1, sasl: 'scram-sha-512', auth: { secret: 'kafka-mon' }, groups: 'events-*', max_lag: 5000, crit_lag: 50000 }],
    ['node', { url: 'http://10.0.0.5:9100', disk: [80, 95], mem: [85, 95], cpu: [90, null] }],
    ['dns', { name: 'padelapp.club', type: 'A', expect_cidr: '84.201.0.0/16', max_ms: 300 }],
    ['redis', { host: 'redis.internal', port: 6379, tls: true, reject_unauthorized: true, password: { secret: 'redis-password' }, min_hit_rate: 80 }],
  ])('%s: the saved config comes back unchanged', (kind, config) => {
    const built = roundTrip(stored(kind, config));
    expect(built.errors).toEqual({});
    expect(built.body?.config).toEqual(config);
  });

  it('a heartbeat: the token is never written back, there is no interval or location', () => {
    const built = roundTrip(stored('heartbeat', { token: 'secret-token-value', cron: '0 3 * * *', tz: 'Europe/Moscow', grace_min: 15 }, { intervalS: null, timeoutMs: null, runFrom: [] }));
    expect(built.body).toEqual({ kind: 'heartbeat', config: { cron: '0 3 * * *', tz: 'Europe/Moscow', grace_min: 15 }, severity: 'critical', env_ids: null });
  });

  it('a JSON value that is a number keeps its type until its text changes', () => {
    const check = stored('http', { method: 'GET', path: '/', expect: { status: 200, json_path: '$.count', equals: 5 } });
    const draft = draftFromCheck(check, 'http', svc, ctx);
    expect(build(draft, svc, ctx).body?.config).toMatchObject({ expect: { equals: 5 } });
    const edited = { ...draft, values: { ...draft.values, jsonEquals: '6' } };
    expect(build(edited, svc, ctx).body?.config).toMatchObject({ expect: { equals: '6' } });
  });

  it('a saved list of environments is kept, also one the service switched off', () => {
    const off = '00000000-0000-4000-8000-0000000000e9';
    const draft = draftFromCheck({ ...HTTP, envIds: [svc.envs[0]!.envId, off] }, 'http', svc, ctx);
    expect(build(draft, svc, ctx).body?.['env_ids']).toEqual([svc.envs[0]!.envId, off]);
  });

  it('the probe signature ignores severity and interval only', () => {
    const draft = draftFromCheck(HTTP, 'http', svc, ctx);
    expect(probeSignature({ ...draft, values: { ...draft.values, severity: 'warning', interval: '60' } })).toBe(probeSignature(draft));
    expect(probeSignature({ ...draft, values: { ...draft.values, timeout: '9000' } })).not.toBe(probeSignature(draft));
  });

  it('updateBody keeps min_locations unless it cannot be met, and refuses what the contract would', () => {
    const body = build(draftFromCheck(HTTP, 'http', svc, ctx), svc, ctx).body!;
    expect(updateBody(body, { ...HTTP, minLocations: 3 })).not.toHaveProperty('min_locations');
    expect(updateBody({ ...body, run_from: ['fra'] }, HTTP)).toMatchObject({ min_locations: 1 });
    expect(updateBody({ ...body, interval_s: 5 }, HTTP)).toBeNull();
  });

  it('back path: ?from=all returns to G1, anything else to the service', () => {
    expect(backPath('s 1', '?from=all')).toBe('/settings/checks');
    expect(backPath('s 1', '')).toBe('/services/s%201');
    expect(backPath('s 1', '?from=elsewhere')).toBe('/services/s%201');
  });

  it('the HTTP source: GET and PATCH of /checks/{id}; an answer off the contract is an error', async () => {
    const seen: { path: string; method: string | undefined }[] = [];
    const raw = { id: HTTP.id, service_id: svc.id, kind: 'tcp', config: { host: 'h', port: 1 }, interval_s: 30, timeout_ms: 5000, severity: 'critical', run_from: ['fra'], env_ids: null, flap_n: 2, flap_m: 3, min_locations: 1, created_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-01T10:00:00Z' };
    const api = (answer: unknown) => ({
      newIdempotencyKey: () => 'k',
      request: ({ path, method, parse }: { path: string; method?: string; parse: (r: unknown) => unknown }) => { seen.push({ path, method }); return Promise.resolve().then(() => parse(answer)); },
    }) as unknown as Parameters<typeof createHttpCheckFormSource>[0];
    const source = createHttpCheckFormSource(api(raw));
    expect((await source.check('c 1', new AbortController().signal)).serviceId).toBe(svc.id);
    await source.update('c 1', { kind: 'tcp' });
    expect(seen).toEqual([{ path: '/checks/c%201', method: undefined }, { path: '/checks/c%201', method: 'PATCH' }]);
    await expect(createHttpCheckFormSource(api({ ...raw, env_ids: 'all' })).check('x', new AbortController().signal)).rejects.toThrow(TypeError);
  });
});
