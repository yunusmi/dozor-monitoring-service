import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { CheckFormView, backPath } from './CheckFormPage';
import { isForbidden } from '../services/useServices';
import { parseStoredCheck, parseStoredChecks, type CheckKind, type StoredCheck } from './contract';
import { createFakeCheckFormSource, FAKE_CHECKS, FAKE_SERVICE, type FakeOptions } from './fake';
import { build, draftFromCheck, draftSignature, fieldFromApi, newDraft, probeSignature, updateBody, type Draft, type UpdatePlan } from './model';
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
    const reads: string[] = [];
    const { fake } = await edit({ fail: (c) => { reads.push(c); return null; } }, HTTP.id, { role: 'viewer', unrestrictedScope: true });
    expect(await screen.findByRole('heading', { name: /доступ/i })).toBeTruthy();
    expect(reads).not.toContain('check');
    expect(reads).toEqual([]);
    expect(fake.calls.updates).toHaveLength(0);
  });

  it.each([
    ['env_scope_denied', 'service'],
    ['insufficient_scope', 'service'],
    ['env_scope_denied', 'check'],
    ['insufficient_scope', 'check'],
  ] as const)('a refusal of scope (%s) on the read of the %s is the forbidden screen', async (code, call) => {
    await edit({ fail: (c) => (c === call ? new ApiError({ code, status: 403, message: 'no' }) : null) });
    expect(await screen.findByRole('heading', { name: /доступ/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
  });

  it('a saved location the client does not know (an agent missing from the list) survives a change of environments', async () => {
    const stranger = 'agent:00000000-0000-4000-8000-000000000b99';
    const { fake } = await edit({ checks: [{ ...HTTP, runFrom: ['fra', stranger] }] });
    const unlisted = await screen.findByRole<HTMLInputElement>('checkbox', { name: /агент 00000000-0000-4000-8000-000000000b99/ });
    expect(unlisted.checked).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'staging' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'staging' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'staging' }));
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /агент 00000000-0000-4000-8000-000000000b99/ }).checked).toBe(true);
    fireEvent.click(testButton());
    await screen.findByText('Проверка прошла');
    await waitFor(() => { expect(saveButton().disabled).toBe(false); });
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(1); });
    expect(fake.calls.updates[0]!.body).toMatchObject({ run_from: ['fra', stranger], env_ids: [FAKE_SERVICE.envs[0]!.envId] });
  });

  it('only an explicit untick removes a location the client does not know', async () => {
    const stranger = 'agent:00000000-0000-4000-8000-000000000b99';
    await edit({ checks: [{ ...HTTP, runFrom: ['fra', stranger] }] });
    fireEvent.click(await screen.findByRole('checkbox', { name: /агент 00000000-0000-4000-8000-000000000b99/ }));
    await waitFor(() => { expect(screen.queryByRole('checkbox', { name: /агент 00000000-0000-4000-8000-000000000b99/ })).toBeNull(); });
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
    // what did not change is not sent: the config (it would replace the whole saved one) and the environments stay as saved;
    // min_locations (2 of 3) stays as saved, the flapping window is never sent
    expect(sent.body).toEqual({ kind: 'http', severity: 'warning', interval_s: 30, timeout_ms: 5000, run_from: ['fra', 'hel', 'msk'] });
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
    // the API names a field of the body as `body.<path>` (apps/api/src/app/errors.ts)
    await edit({ fail: (c) => (c === 'update' ? new ApiError({ code: 'validation_failed', status: 422, message: 'bad', field: 'body.config.path' }) : null) });
    await severityWarning();
    fireEvent.click(saveButton());
    expect(await screen.findByText('Сервер не принял изменения. Исправьте параметры и повторите.')).toBeTruthy();
    expect(screen.getByText('Сервер не принял это значение.')).toBeTruthy();
    expect(screen.getByLabelText('Путь от базового URL').getAttribute('aria-invalid')).toBe('true');
  });

  it.each(['forbidden', 'env_scope_denied', 'insufficient_scope'] as const)('a refusal of rights (%s) on save is said in place', async (code) => {
    await edit({ fail: (c) => (c === 'update' ? new ApiError({ code, status: 403, message: 'no' }) : null) });
    await severityWarning();
    fireEvent.click(saveButton());
    expect(await screen.findByText('У вас нет прав изменять проверки этого сервиса.')).toBeTruthy();
    expect(screen.queryByText('Сервер не принял изменения. Исправьте параметры и повторите.')).toBeNull();
  });

  it('a saved list of environments that is every environment of the service stays a list after an edit of severity only', async () => {
    const both = FAKE_SERVICE.envs.map((e) => e.envId);
    const { fake } = await edit({ checks: [{ ...HTTP, envIds: both }] });
    await severityWarning();
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(1); });
    expect(fake.calls.updates[0]!.body).not.toHaveProperty('env_ids');
  });

  it('a saved config with settings this client does not know: the probe cannot change, severity can', async () => {
    const { fake } = await edit({ checks: [{ ...HTTP, foreignConfig: true }] });
    type(await field('Путь от базового URL'), '/other');
    fireEvent.click(testButton());
    await screen.findByText('Проверка прошла');
    expect(await screen.findByText(/которых эта версия приложения не знает/)).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
    type(screen.getByLabelText('Путь от базового URL'), '/push-api/health');
    await severityWarning();
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(1); });
    expect(fake.calls.updates[0]!.body).not.toHaveProperty('config');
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

  it('T-455: an unknown outcome does not lock the form while the lists are read again', async () => {
    let updates = 0;
    let reads = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const fake = createFakeCheckFormSource({ fail: (c) => (c === 'update' && ++updates === 1 ? new ApiError({ code: 'unknown_code', status: 503, message: 'down' }) : null) });
    // the first read shows the form; the re-read after the unknown outcome hangs until released
    const slow = { ...fake, service: async (...args: Parameters<typeof fake.service>) => { if (++reads > 1) await held; return fake.service(...args); } };
    await renderProbe(<CheckFormView source={slow} serviceId={FAKE_SERVICE.id} mode={{ kind: 'edit', checkId: HTTP.id }} now={CLOCK} />, OWNER);
    await severityWarning();
    fireEvent.click(saveButton());
    expect(await screen.findByText(/Не знаем, сохранились ли изменения/)).toBeTruthy();
    await waitFor(() => { expect(reads).toBe(2); });
    await waitFor(() => { expect(saveButton().disabled).toBe(false); });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Удалить проверку' }).disabled).toBe(false);
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(2); });
    release();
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
    ['http', HTTP.config],
    ['http', { method: 'POST', path: '/v1/ping?x=1', headers: [{ k: 'X-Trace', v: 'dozor' }], expect: { status: [200, 204], json_path: '$.ok', equals: true, max_ms: 1500 } }],
    ['http', { method: 'HEAD', path: '/', expect: { status: '2xx' } }],
    ['tcp', { host: 'smtp.padelapp.club', port: 587, banner: '220' }],
    ['tcp', { host: '10.0.0.7', port: 22 }],
    ['postgres', PG.config],
    ['postgres', { host: 'pg.internal', port: 5432, db: 'padel', user: 'monitor_ro', password: { secret: 'pg-monitor-password' }, ssl: false, reject_unauthorized: false }],
    ['rabbitmq', { mgmt_url: 'https://rabbit.internal:15671', auth: { secret: 'rabbitmq-admin' }, ca: { secret: 'yc-root-ca' }, reject_unauthorized: true, vhost: 'prod', queues: 'orders-*', max_ready: 500, no_consumers_s: 60 }],
    ['k8s', { api_url: 'https://k8s.internal:6443', token: { secret: 'k8s-token' }, ca: { secret: 'yc-root-ca' }, namespace: 'prod', selector: 'app.kubernetes.io/part-of=padel', min_ready_pct: 100, max_restarts_10m: 3 }],
    ['k8s', { api_url: 'https://k8s.internal', token: { secret: 'k8s-token' }, namespace: 'default', selector: 'app=x', min_ready_pct: 50, max_restarts_10m: 0 }],
    ['ssl', { host: 'gateway.padelapp.club', port: 443, warn_days: 14, crit_days: 3 }],
    ['kafka', { brokers: ['k1:9092', 'k2:9092'], tls: false, min_brokers: 1, sasl: 'scram-sha-512', auth: { secret: 'kafka-mon' }, groups: 'events-*', max_lag: 5000, crit_lag: 50000 }],
    ['node', { url: 'http://10.0.0.5:9100', disk: [80, 95], mem: [85, 95], cpu: [90, null] }],
    ['dns', { name: 'padelapp.club', type: 'A', expect_cidr: '84.201.0.0/16', max_ms: 300 }],
    ['redis', { host: 'redis.internal', port: 6379, tls: true, reject_unauthorized: true, password: { secret: 'redis-password' }, min_hit_rate: 80 }],
  ])('%s: the saved config comes back unchanged, and an edit of severity only does not send it', (kind, config) => {
    const check = stored(kind, config);
    const built = roundTrip(check);
    expect(built.errors).toEqual({});
    expect(built.body?.config).toEqual(config);
    const draft = draftFromCheck(check, kind as CheckKind, svc, ctx);
    const body = build({ ...draft, values: { ...draft.values, severity: 'warning' } }, svc, ctx).body!;
    const p = updateBody(body, check, draft.envIds);
    expect(p.kind).toBe('send');
    expect(p.kind === 'send' ? p.body : null).not.toHaveProperty('config');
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

  it('T-454: the signatures do not depend on the order of the environments, only on the set', () => {
    const a = '00000000-0000-4000-8000-0000000000a1';
    const b = '00000000-0000-4000-8000-0000000000b2';
    const draft = draftFromCheck({ ...HTTP, envIds: [b, a] }, 'http', svc, ctx);
    // unticking and ticking the first one again puts it at the end
    const reordered = { ...draft, envIds: [a, b] };
    expect(probeSignature(reordered)).toBe(probeSignature(draft));
    expect(draftSignature(reordered)).toBe(draftSignature(draft));
    expect(probeSignature({ ...draft, envIds: [a] })).not.toBe(probeSignature(draft));
  });

  it('updateBody keeps min_locations unless it cannot be met, and refuses what the contract would', () => {
    const draft = draftFromCheck(HTTP, 'http', svc, ctx);
    const body = build(draft, svc, ctx).body!;
    const sent = (plan: UpdatePlan) => (plan.kind === 'send' ? plan.body : null);
    expect(sent(updateBody(body, { ...HTTP, minLocations: 2 }, draft.envIds))).not.toHaveProperty('min_locations');
    expect(sent(updateBody({ ...body, run_from: ['fra'] }, { ...HTTP, minLocations: 3 }, draft.envIds))).toMatchObject({ min_locations: 1 });
    expect(updateBody({ ...body, interval_s: 5 }, HTTP, draft.envIds)).toEqual({ kind: 'invalid' });
  });

  describe('environments of a saved check after an edit (never widened to "every environment" silently)', () => {
    const [prod, stage] = svc.envs.map((e) => e.envId) as [string, string];
    const qa = '00000000-0000-4000-8000-0000000000e3';
    const withQa: typeof svc = { ...svc, envs: [...svc.envs, { envId: qa, baseUrl: 'https://gateway.qa.padelapp.club', enabled: true, label: 'qa' }] };
    const plan = (check: StoredCheck, service: typeof svc, edit: (d: Draft) => Draft = (d) => d) => {
      const draft = edit({ ...draftFromCheck(check, 'http', service, ctx), values: { ...draftFromCheck(check, 'http', service, ctx).values, severity: 'warning' } });
      const built = build(draft, service, ctx);
      expect(built.errors).toEqual({});
      const p = updateBody(built.body!, check, draft.envIds);
      if (p.kind !== 'send') throw new Error(`not sent: ${p.kind}`);
      return p.body;
    };

    it('a saved list equal to every enabled environment: a severity edit does not send env_ids, so the list stays', () => {
      const check = { ...HTTP, envIds: [prod, stage] };
      expect(build(draftFromCheck(check, 'http', svc, ctx), svc, ctx).body?.['env_ids']).toBeNull();
      expect(plan(check, svc)).not.toHaveProperty('env_ids');
      // the same set in another order is no change either
      expect(plan(check, svc, (d) => ({ ...d, envIds: [stage, prod] }))).not.toHaveProperty('env_ids');
    });

    it('an environment added to the service later: the saved list stays, and ticking it too sends a list, never null', () => {
      const check = { ...HTTP, envIds: [prod, stage] };
      const draft = draftFromCheck(check, 'http', withQa, ctx);
      expect(draft.envIds).toEqual([prod, stage]);
      expect(plan(check, withQa)).not.toHaveProperty('env_ids');
      expect(plan(check, withQa, (d) => ({ ...d, envIds: [prod, stage, qa] }))).toMatchObject({ env_ids: [prod, stage, qa] });
    });

    it('a saved list that is part of the environments: ticking every one sends the list (interim rule), unticking sends the smaller list', () => {
      const check = { ...HTTP, envIds: [prod] };
      expect(plan(check, svc, (d) => ({ ...d, envIds: [prod, stage] }))).toMatchObject({ env_ids: [prod, stage] });
      const narrow = { ...HTTP, envIds: [prod, stage] };
      expect(plan(narrow, svc, (d) => ({ ...d, envIds: [stage] }))).toMatchObject({ env_ids: [stage] });
    });

    it('saved "every environment" (null): unchanged is not sent, a part is a list', () => {
      expect(plan(HTTP, svc)).not.toHaveProperty('env_ids');
      expect(plan(HTTP, withQa)).not.toHaveProperty('env_ids');
      expect(plan(HTTP, svc, (d) => ({ ...d, envIds: [prod] }))).toMatchObject({ env_ids: [prod] });
    });
  });

  describe('fields the form hides keep their saved values', () => {
    it.each([
      ['postgres without SSL keeps its CA and verification', 'postgres', { host: 'pg.internal', port: 5432, db: 'padel', user: 'monitor_ro', password: { secret: 'pg-monitor-password' }, ssl: false, reject_unauthorized: true, ca: { secret: 'yc-root-ca' } }],
      ['redis without TLS keeps verification off', 'redis', { host: 'redis.internal', port: 6379, tls: false, reject_unauthorized: false }],
      ['rabbitmq over http keeps verification off', 'rabbitmq', { mgmt_url: 'http://rabbit.internal:15672', auth: { secret: 'rabbitmq-admin' }, reject_unauthorized: false, vhost: '/', queues: '*', max_ready: 1000, no_consumers_s: 120 }],
    ])('%s', (_name, kind, config) => {
      const check = stored(kind, config, { runFrom: ['fra'], minLocations: 1 });
      const draft = draftFromCheck(check, kind as CheckKind, svc, ctx);
      const built = build(draft, svc, ctx);
      expect(built.errors).toEqual({});
      expect(built.body?.config).toEqual(config);
      // a change outside the config does not send the config at all; a change of the config sends all of it, the hidden values in it
      const moved = build({ ...draft, values: { ...draft.values, timeout: '6000' } }, svc, ctx).body!;
      const p = updateBody(moved, check, draft.envIds);
      expect(p.kind === 'send' ? p.body['config'] : null).toBeUndefined();
      const edited = build({ ...draft, values: { ...draft.values, [kind === 'rabbitmq' ? 'vhost' : 'host']: kind === 'rabbitmq' ? 'prod' : 'other.internal' } }, svc, ctx).body!;
      const q = updateBody(edited, check, draft.envIds);
      expect(q.kind === 'send' ? q.body['config'] : null).toMatchObject(Object.fromEntries(Object.entries(config).filter(([k]) => k === 'ca' || k === 'reject_unauthorized')));
    });

    it('a new check still sends verification off without SSL and no CA (nothing saved to keep)', () => {
      const draft = newDraft('postgres', svc, ctx, ['fra']);
      const body = build({ ...draft, values: { ...draft.values, host: 'h', db: 'd', user: 'u', password: 'pg-monitor-password', ssl: '', ca: 'yc-root-ca' } }, svc, ctx).body!;
      expect(body.config).toMatchObject({ ssl: false, reject_unauthorized: false });
      expect(body.config).not.toHaveProperty('ca');
    });
  });

  it('a saved config with keys this client does not know is "foreign": unchanged it is not sent, changed it is never replaced', () => {
    const raw = { id: HTTP.id, service_id: svc.id, kind: 'tcp', config: { host: 'h', port: 1, proxy: 'socks5://x' }, interval_s: 30, timeout_ms: 5000, severity: 'critical', run_from: ['fra'], env_ids: null, flap_n: 2, flap_m: 3, min_locations: 1, created_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-01T10:00:00Z' };
    const check = parseStoredCheck(raw);
    expect(check.foreignConfig).toBe(true);
    expect(check.config).toEqual({ host: 'h', port: 1 });
    expect(parseStoredCheck({ ...raw, config: { host: 'h', port: 1 } }).foreignConfig).toBe(false);
    expect(parseStoredChecks([raw])[0]!.foreignConfig).toBe(true);
    const draft = draftFromCheck(check, 'tcp', svc, ctx);
    const same = build({ ...draft, values: { ...draft.values, severity: 'warning' } }, svc, ctx).body!;
    const p = updateBody(same, check, draft.envIds);
    expect(p.kind === 'send' ? p.body : null).toEqual({ kind: 'tcp', severity: 'warning', interval_s: 30, timeout_ms: 5000, run_from: ['fra'] });
    const changed = build({ ...draft, values: { ...draft.values, port: '2' } }, svc, ctx).body!;
    expect(updateBody(changed, check, draft.envIds)).toEqual({ kind: 'foreign' });
  });

  it('a heartbeat: the token the server sent is not a change of the config', () => {
    const check = stored('heartbeat', { token: 'secret-token-value', cron: '0 3 * * *', tz: 'Europe/Moscow', grace_min: 15 }, { intervalS: null, timeoutMs: null, runFrom: [], minLocations: null });
    const draft = draftFromCheck(check, 'heartbeat', svc, ctx);
    const body = build({ ...draft, values: { ...draft.values, severity: 'warning' } }, svc, ctx).body!;
    const p = updateBody(body, check, draft.envIds);
    expect(p.kind === 'send' ? p.body : null).toEqual({ kind: 'heartbeat', severity: 'warning' });
  });

  it('a saved literal header with an empty value does not block an edit; a new one still needs a value', () => {
    const check = stored('http', { method: 'GET', path: '/', headers: [{ k: 'X-Empty', v: '' }], expect: { status: 200 } });
    const draft = draftFromCheck(check, 'http', svc, ctx);
    const built = build({ ...draft, values: { ...draft.values, severity: 'warning' } }, svc, ctx);
    expect(built.errors).toEqual({});
    expect(built.body?.config['headers']).toEqual([{ k: 'X-Empty', v: '' }]);
    const added = { ...draft, headers: [...draft.headers, { id: 'h1', name: 'X-New', mode: 'literal' as const, value: '', secret: '', prefix: '' }] };
    expect(Object.keys(build(added, svc, ctx).errors)).toEqual(['header:h1']);
  });

  it('the server names a field of the body as body.<path>: it is the field of the screen', () => {
    const draft = draftFromCheck(HTTP, 'http', svc, ctx);
    expect(fieldFromApi(draft, 'body.config.path')).toBe('path');
    expect(fieldFromApi(draft, 'body.run_from.0')).toBe('runFrom');
    expect(fieldFromApi(draft, 'body.config.expect.status')).toBe('status');
    expect(fieldFromApi(draft, 'body.config.headers.1.k')).toBe('header:s1:name');
    expect(fieldFromApi(draft, 'body.interval_s')).toBe('interval');
    expect(fieldFromApi(draft, 'config.path')).toBe('path');
    expect(fieldFromApi(draft, 'query.env')).toBeNull();
    expect(fieldFromApi(draft, 'header.idempotency-key')).toBeNull();
    expect(fieldFromApi(draft, 'body')).toBeNull();
  });

  it('a refusal of scope is a refusal of rights, whatever its status', () => {
    for (const code of ['forbidden', 'env_scope_denied', 'insufficient_scope'] as const) expect(isForbidden(new ApiError({ code, status: 400, message: 'x' }))).toBe(true);
    expect(isForbidden(new ApiError({ code: 'validation_failed', status: 422, message: 'x' }))).toBe(false);
    expect(isForbidden(new ApiError({ code: 'unknown_code', status: 403, message: 'x' }))).toBe(true);
    expect(isForbidden(new Error('x'))).toBe(false);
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
