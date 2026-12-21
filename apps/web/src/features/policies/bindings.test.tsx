import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { ApiError } from '../../app/public';
import { snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { CREATE_BINDINGS, MAX_BINDINGS } from './contract';
import { createFakePoliciesSource, SAMPLE_DIRECTORY, SAMPLE_POLICIES, type FakeOptions } from './fake';
import { PoliciesView } from './PoliciesPage';
import { PolicyEditor, readServerProblem, refusedBinding } from './PolicyEditor';
import { bindingProblemsOf, draftOf, emptyDraft, isDirty, newBinding, problemsOf, writeOf, type PolicyBinding, type PolicyRow } from './model';
import { createHttpPoliciesSource, parsePolicy, wireBinding, wireBody } from './source';

// T-388: "Где применяется" of R2 is edited on create and on edit; a policy never silently saves with no bindings.

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const clock = (): number => NOW;
const ENGINEER: RoleOptions = { role: 'engineer', unrestrictedScope: true };
const CRITICAL = SAMPLE_POLICIES[0] as PolicyRow;
const UUID_A = '0f1e2d3c-0000-4000-8000-0000000000a1';
const UUID_B = '0f1e2d3c-0000-4000-8000-0000000000b2';

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});

const loaders = { ...probeLoaders, '/src/features/policies/feature.ts': () => import('./feature') };

function source(options: FakeOptions = {}, rows: readonly PolicyRow[] = SAMPLE_POLICIES) {
  return createFakePoliciesSource(rows, SAMPLE_DIRECTORY, options);
}
async function mount(s = source(), role: RoleOptions = ENGINEER) {
  return renderProbe(<PoliciesView source={s} now={clock} />, role, { boot: { loaders } });
}
async function open(name: string, s = source(), role: RoleOptions = ENGINEER) {
  await mount(s, role);
  fireEvent.click(await screen.findByRole('button', { name: `Открыть политику ${name}` }));
  await screen.findByRole('list', { name: 'Уровни политики' });
  return s;
}
/** A new policy with a name and one recipient: valid except for where it applies. */
async function startNew(s = source()) {
  await mount(s);
  fireEvent.click(await screen.findByRole('button', { name: 'Политика' }));
  await screen.findByLabelText('Добавить получателя на уровень 1');
  fireEvent.change(screen.getByLabelText('Название'), { target: { value: 'Новая' } });
  fireEvent.change(screen.getByLabelText('Добавить получателя на уровень 1'), { target: { value: 'channel:ch-tg' } });
  fireEvent.click(screen.getByRole('button', { name: 'Добавить' }));
  return s;
}
const select = (rule: number, field: 'Сервис' | 'Тип проверки' | 'Серьёзность'): HTMLSelectElement => screen.getByRole<HTMLSelectElement>('combobox', { name: `Правило ${String(rule)} ${field}` });
const pick = (rule: number, field: 'Сервис' | 'Тип проверки' | 'Серьёзность', value: string): void => { fireEvent.change(select(rule, field), { target: { value } }); };
const rules = (): HTMLElement[] => within(screen.getByRole('list', { name: 'Правила, по которым инциденты получают эту политику' })).getAllByRole('listitem');
const save = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Сохранить' })); };
const bindingsOfLastWrite = (s: ReturnType<typeof source>): readonly PolicyBinding[] | undefined => s.writes.at(-1)?.bindings;

describe('create: where a new policy applies', () => {
  it('saves the rules picked for it, in the contract shape and order', async () => {
    const s = await startNew();
    fireEvent.click(screen.getByRole('button', { name: 'Правило' }));
    pick(1, 'Сервис', 'svc-gateway');
    pick(1, 'Тип проверки', 'http');
    fireEvent.click(screen.getByRole('button', { name: 'Правило' }));
    pick(2, 'Серьёзность', 'critical');
    // every option of the contract is offered, "any" first
    expect([...select(2, 'Тип проверки').options].map((o) => o.value)).toEqual(['', 'http', 'ssl', 'dns', 'tcp', 'postgres', 'redis', 'rabbitmq', 'kafka', 'k8s', 'node', 'heartbeat']);
    expect([...select(2, 'Серьёзность').options].map((o) => o.value)).toEqual(['', 'warning', 'critical']);
    expect([...select(2, 'Сервис').options].map((o) => o.textContent)).toEqual(['Любой сервис', 'auth', 'gateway', 'postgresql', 'rabbitmq']);
    save();
    await waitFor(() => { expect(s.calls).toContain('create'); });
    expect(bindingsOfLastWrite(s)).toEqual([
      { serviceId: 'svc-gateway', checkKind: 'http', severity: null },
      { serviceId: null, checkKind: null, severity: 'critical' },
    ]);
    // back in the list the policy says it is bound
    fireEvent.click(screen.getByRole('button', { name: 'Политики эскалации' }));
    const list = await screen.findByRole('list', { name: 'Политики эскалации компании' });
    await waitFor(() => { expect(within(list).getAllByRole('listitem').at(-1)?.textContent).toContain('2 привязки'); });
  });

  it('without rules nothing is sent until the person says "apply nowhere"; then the policy is saved with an empty list', async () => {
    const s = await startNew();
    expect(screen.getByText(/Без правил политика не получит ни одного инцидента/)).toBeTruthy();
    save();
    expect(await screen.findByText('Исправьте 1 ошибку')).toBeTruthy();
    const box = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Пока нигде не применять' });
    expect(box.checked).toBe(false);
    expect(box.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('Добавьте правило, где применяется политика, или отметьте «Пока нигде не применять».')).toBeTruthy();
    expect(s.calls).not.toContain('create');
    fireEvent.click(box);
    save();
    await waitFor(() => { expect(s.calls).toContain('create'); });
    expect(bindingsOfLastWrite(s)).toEqual([]);
  });

  it('a rule added takes back "apply nowhere": deleting it asks for the choice again', async () => {
    const s = await startNew();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Пока нигде не применять' }));
    fireEvent.click(screen.getByRole('button', { name: 'Правило' }));
    expect(screen.queryByRole('checkbox', { name: 'Пока нигде не применять' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Удалить правило 1' }));
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Пока нигде не применять' }).checked).toBe(false);
    save();
    expect(await screen.findByText('Исправьте 1 ошибку')).toBeTruthy();
    expect(s.calls).not.toContain('create');
  });

  it('keyboard: a new rule takes the focus to its service; a deleted one leaves it on the add button; both are announced', async () => {
    await startNew();
    const add = screen.getByRole('button', { name: 'Правило' });
    fireEvent.click(add);
    await waitFor(() => { expect(document.activeElement).toBe(select(1, 'Сервис')); });
    expect(screen.getByText('Добавлено правило 1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Удалить правило 1' }));
    await waitFor(() => { expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Правило' })); });
    expect(screen.getByText('Правило 1 удалено')).toBeTruthy();
  });
});

describe('edit: the rules of a saved policy', () => {
  it('shows the stored rules in the pickers and sends the whole changed list', async () => {
    const s = await open('Backend · критичные');
    expect(rules()).toHaveLength(2);
    expect(select(1, 'Серьёзность').value).toBe('critical');
    expect(select(1, 'Сервис').value).toBe('');
    expect(select(2, 'Сервис').value).toBe('svc-gateway');
    expect(select(2, 'Тип проверки').value).toBe('http');
    pick(2, 'Серьёзность', 'warning');
    fireEvent.click(screen.getByRole('button', { name: 'Удалить правило 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Правило' }));
    pick(2, 'Сервис', 'svc-postgres');
    pick(2, 'Тип проверки', 'postgres');
    save();
    await waitFor(() => { expect(s.calls).toContain('update'); });
    expect(bindingsOfLastWrite(s)).toEqual([
      { serviceId: 'svc-gateway', checkKind: 'http', severity: 'warning' },
      { serviceId: 'svc-postgres', checkKind: 'postgres', severity: null },
    ]);
    // the levels went along unchanged
    expect(s.writes.at(-1)?.levels).toEqual(CRITICAL.levels);
  });

  it('a rule change is an unsaved edit: leaving asks first', async () => {
    await open('Backend · критичные');
    pick(1, 'Серьёзность', 'warning');
    fireEvent.click(screen.getByRole('button', { name: 'Политики эскалации' }));
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
    const draft = draftOf(CRITICAL);
    const first = draft.bindings[0];
    if (first === undefined) throw new Error('no binding');
    expect(isDirty({ ...draft, bindings: [{ ...first, severity: 'warning' }, ...draft.bindings.slice(1)] }, draft)).toBe(true);
    // the explicit choice alone is no edit of the policy
    expect(isDirty({ ...draft, appliesNowhere: true }, draft)).toBe(false);
  });

  it('a saved policy without rules does not save again until the choice is made (it starts unticked on every open)', async () => {
    const bare: PolicyRow = { ...CRITICAL, id: 'pol-bare', name: 'Без правил', bindings: [] };
    const s = await open('Без правил', source({}, [bare]));
    fireEvent.change(screen.getByLabelText('Название'), { target: { value: 'Без правил 2' } });
    save();
    expect(await screen.findByText('Исправьте 1 ошибку')).toBeTruthy();
    expect(s.calls).not.toContain('update');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Пока нигде не применять' }));
    save();
    await waitFor(() => { expect(s.calls).toContain('update'); });
    expect(bindingsOfLastWrite(s)).toEqual([]);
  });
});

describe('validation: what the server would refuse never leaves the browser', () => {
  it('the same rule twice is an error at the second one', async () => {
    const s = await open('Backend · критичные');
    fireEvent.click(screen.getByRole('button', { name: 'Правило' }));
    pick(3, 'Серьёзность', 'critical');
    save();
    expect(await screen.findByText('Исправьте 1 ошибку')).toBeTruthy();
    const third = rules()[2];
    if (third === undefined) throw new Error('no rule 3');
    expect(within(third).getByText('Такое правило уже есть.')).toBeTruthy();
    expect(within(rules()[0] ?? document.body).queryByText('Такое правило уже есть.')).toBeNull();
    expect(select(3, 'Сервис').getAttribute('aria-describedby')).toBeTruthy();
    // the whole rule is wrong: every picker of it says so, the other rules do not
    for (const f of ['Сервис', 'Тип проверки', 'Серьёзность'] as const) expect(select(3, f).getAttribute('aria-invalid')).toBe('true');
    expect(select(1, 'Тип проверки').getAttribute('aria-invalid')).toBeNull();
    expect(s.calls).not.toContain('update');
  });

  it('a rule naming a service that is gone shows it as unknown (never as "any") and must be changed', async () => {
    const gone: PolicyRow = { ...CRITICAL, id: 'pol-gone', name: 'Старая', bindings: [{ serviceId: 'svc-gone', checkKind: null, severity: null }] };
    const s = await open('Старая', source({}, [gone]));
    const service = select(1, 'Сервис');
    expect(service.value).toBe('svc-gone');
    expect(service.selectedOptions[0]?.textContent).toBe('Неизвестный сервис');
    save();
    expect(await screen.findByText('Такого сервиса больше нет: выберите другой или удалите правило.')).toBeTruthy();
    expect(s.calls).not.toContain('update');
    pick(1, 'Сервис', 'svc-auth');
    save();
    await waitFor(() => { expect(s.calls).toContain('update'); });
    expect(bindingsOfLastWrite(s)).toEqual([{ serviceId: 'svc-auth', checkKind: null, severity: null }]);
  });

  it('the limit is the contract\'s: 100 rules, the add button stops there, 101 is an error', async () => {
    expect(MAX_BINDINGS).toBe(100);
    const wire = (n: number) => Array.from({ length: n }, (_, i) => wireBinding({ serviceId: `0f1e2d3c-0000-4000-8000-${String(i).padStart(12, '0')}`, checkKind: null, severity: null }));
    expect(CREATE_BINDINGS.safeParse(wire(MAX_BINDINGS)).success).toBe(true);
    expect(CREATE_BINDINGS.safeParse(wire(MAX_BINDINGS + 1)).success).toBe(false);
    const dir = { ...SAMPLE_DIRECTORY, services: Array.from({ length: MAX_BINDINGS + 1 }, (_, i) => ({ id: `s${String(i)}`, name: `s${String(i)}` })) };
    const many = (n: number) => ({ ...emptyDraft(), bindings: Array.from({ length: n }, (_, i) => ({ ...newBinding(), serviceId: `s${String(i)}` })) });
    expect(bindingProblemsOf(many(MAX_BINDINGS), dir)).toEqual([]);
    expect(bindingProblemsOf(many(MAX_BINDINGS + 1), dir).map((p) => p.code)).toEqual(['bindings_too_many']);
    // 100 different valid rules: every service (and "any") times every kind (and "any") times every severity (and "any"), the first 100
    const combos: PolicyBinding[] = [];
    for (const serviceId of [null, ...SAMPLE_DIRECTORY.services.map((x) => x.id)]) {
      for (const checkKind of [null, 'http', 'ssl', 'dns', 'tcp', 'postgres', 'redis', 'rabbitmq', 'kafka', 'k8s', 'node', 'heartbeat']) {
        for (const severity of [null, 'warning', 'critical']) combos.push({ serviceId, checkKind, severity });
      }
    }
    const full: PolicyRow = { ...CRITICAL, id: 'pol-full', name: 'Полная', bindings: combos.slice(0, MAX_BINDINGS) };
    expect(bindingProblemsOf(draftOf(full), SAMPLE_DIRECTORY)).toEqual([]);
    await open('Полная', source({}, [full]));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Правило' }).disabled).toBe(true);
    expect(screen.getByText('Не больше 100 правил')).toBeTruthy();
  });

  it('bindingProblemsOf: one problem per cause, with the path of the rule; the simulation does not care', () => {
    const dir = SAMPLE_DIRECTORY;
    const draft = { ...draftOf(CRITICAL), bindings: [
      { ...newBinding(), serviceId: 'svc-auth' },
      { ...newBinding(), serviceId: 'svc-auth' },
      { ...newBinding(), checkKind: 'smtp' },
      { ...newBinding(), severity: 'fatal' },
      { ...newBinding(), serviceId: 'svc-x' },
    ] };
    expect(bindingProblemsOf(draft, dir)).toEqual([
      { path: 'bindings[1]', code: 'binding_duplicate' },
      { path: 'bindings[2]', code: 'binding_bad_value' },
      { path: 'bindings[3]', code: 'binding_bad_value' },
      { path: 'bindings[4]', code: 'binding_unknown_service' },
    ]);
    expect(bindingProblemsOf({ ...draft, bindings: [] }, dir)).toEqual([{ path: 'bindings', code: 'bindings_none' }]);
    expect(bindingProblemsOf({ ...draft, bindings: [], appliesNowhere: true }, dir)).toEqual([]);
    // where it applies is not a problem of the policy itself (the simulation runs without rules)
    expect(problemsOf({ ...draft, bindings: [] }, dir)).toEqual([]);
  });
});

describe('the API: what is sent and what a refusal means', () => {
  it('wireBody sends the bindings in the contract words, and the contract accepts them', () => {
    const draft = { ...draftOf(CRITICAL), bindings: [{ ...newBinding(), serviceId: UUID_A, checkKind: 'ssl', severity: 'critical' }, { ...newBinding(), serviceId: UUID_B }] };
    const body = wireBody(writeOf(draft));
    expect(body.bindings).toEqual([
      { service_id: UUID_A, check_kind: 'ssl', severity: 'critical' },
      { service_id: UUID_B, check_kind: null, severity: null },
    ]);
    expect(CREATE_BINDINGS.safeParse(body.bindings).success).toBe(true);
    expect(wireBody(writeOf({ ...draft, bindings: [], appliesNowhere: true })).bindings).toEqual([]);
  });

  it('a value outside the contract is never sent (fails closed)', () => {
    expect(() => wireBinding({ serviceId: null, checkKind: 'smtp', severity: null })).toThrow(TypeError);
    expect(() => wireBinding({ serviceId: null, checkKind: null, severity: 'fatal' })).toThrow(TypeError);
  });

  it('reads bindings tolerantly: an unknown kind or severity, or a malformed entry, makes the policy read-only', () => {
    const wire = (bindings: unknown) => ({
      id: '0f1e2d3c-0000-4000-8000-0000000000aa',
      version: 2,
      name: 'P',
      repeat_times: 0,
      repeat_pause_min: 15,
      steps: [{ position: 0, delay_min: 0, targets: [{ type: 'user', id: '0f1e2d3c-0000-4000-8000-000000000001' }] }],
      bindings,
    });
    const ok = parsePolicy(wire([{ service_id: UUID_A, check_kind: 'http', severity: 'warning' }, { service_id: null, check_kind: null, severity: null }]));
    expect(ok?.editable).toBe(true);
    expect(ok?.bindings).toEqual([{ serviceId: UUID_A, checkKind: 'http', severity: 'warning' }, { serviceId: null, checkKind: null, severity: null }]);
    const newer = parsePolicy(wire([{ service_id: null, check_kind: 'smtp', severity: null }]));
    expect(newer?.editable).toBe(false);
    expect(newer?.bindings).toEqual([{ serviceId: null, checkKind: 'smtp', severity: null }]);
    expect(parsePolicy(wire([{ service_id: null, check_kind: null, severity: 'fatal' }]))?.editable).toBe(false);
    expect(parsePolicy(wire([{ service_id: null, check_kind: null, severity: 1 }]))?.editable ?? false).toBe(false);
    expect(parsePolicy(wire([]))?.editable).toBe(true);
  });

  it('a binding the server refuses is named in the banner; other refusals stay generic', async () => {
    let failure: Error = new ApiError({ code: 'validation_failed', status: 422, message: 'x', field: 'body.bindings[1].service_id' });
    const s = await open('Backend · критичные', source({ fail: (a) => (a === 'update' ? failure : null) }));
    pick(1, 'Серьёзность', 'warning');
    save();
    expect(await screen.findByText('Сервер не знает сервис правила 2. Обновите страницу и выберите сервис заново.')).toBeTruthy();
    expect(screen.getByText('Политика не сохранена')).toBeTruthy();
    failure = new ApiError({ code: 'validation_failed', status: 422, message: 'x', field: 'body.bindings[0]' });
    save();
    expect(await screen.findByText('Сервер не принял правило 1: проверьте его.')).toBeTruthy();
    failure = new ApiError({ code: 'validation_failed', status: 422, message: 'x', field: 'body.name' });
    save();
    expect(await screen.findByText('Сервер отклонил изменения. Проверьте поля и попробуйте ещё раз.')).toBeTruthy();
    expect(s.writes).toEqual([]);
  });

  it('refusedBinding and readServerProblem read the code and the field, never the text', () => {
    const err = (code: 'validation_failed' | 'conflict', field?: string, extra: { status?: number; mayHaveBeenApplied?: boolean } = {}) =>
      new ApiError({ code, status: extra.status ?? 422, message: 'bindings[0]', field, mayHaveBeenApplied: extra.mayHaveBeenApplied ?? false });
    expect(refusedBinding(err('validation_failed', 'body.bindings[3].service_id'))).toEqual({ n: 4, service: true });
    expect(refusedBinding(err('validation_failed', 'bindings[0]'))).toEqual({ n: 1, service: false });
    expect(refusedBinding(err('validation_failed', 'body.steps[0]'))).toBeNull();
    expect(refusedBinding(err('validation_failed'))).toBeNull();
    expect(refusedBinding(err('conflict', 'body.bindings[0]'))).toBeNull();
    expect(refusedBinding(new Error('bindings[0]'))).toBeNull();
    expect(readServerProblem(err('validation_failed', 'body.bindings[0]'))).toBe('binding');
    // an unknown outcome stays unknown, whatever the field says
    expect(readServerProblem(err('validation_failed', 'body.bindings[0]', { mayHaveBeenApplied: true }))).toBe('unknown');
    expect(readServerProblem(err('validation_failed', 'body.bindings[0]', { status: 503 }))).toBe('unknown');
    expect(readServerProblem(err('validation_failed', 'body.name'))).toBe('other');
  });
});

describe('the HTTP source', () => {
  interface Call { method?: string; path: string; query?: Record<string, unknown>; body?: unknown; idempotencyKey?: string }
  const stored = {
    id: UUID_A, version: 2, name: 'P', repeat_times: 0, repeat_pause_min: 15,
    steps: [{ position: 0, delay_min: 0, targets: [{ type: 'channel', id: UUID_B }] }],
    bindings: [{ service_id: UUID_B, check_kind: 'ssl', severity: 'critical' }],
  };
  const service = (id: string, name: string) => ({ id, name, type: 'http', owner_team: null, managed_by: null, envs: [], deps: [], created_at: '2026-12-01T00:00:00.000Z' });
  /** A stand-in of the ApiClient: records the request and runs the source's parser over a canned answer per path. */
  function stubApi() {
    const calls: Call[] = [];
    const answer = (o: Call): unknown => {
      if (o.path === '/escalation-policies' || o.path.startsWith('/escalation-policies/')) return stored;
      if (o.path === '/services') return o.query?.['cursor'] === undefined ? { items: [service(UUID_B, 'zeta')], next_cursor: 'c2' } : { items: [service(UUID_A, 'alpha')], next_cursor: null };
      return [];
    };
    const api = {
      newIdempotencyKey: () => 'k',
      request: vi.fn((o: Call & { parse: (raw: unknown) => unknown }) => {
        calls.push(o);
        try { return Promise.resolve(o.parse(answer(o))); } catch (error) { return Promise.reject(error instanceof Error ? error : new Error('parse failed')); }
      }),
    };
    return { calls, source: createHttpPoliciesSource(api as unknown as Parameters<typeof createHttpPoliciesSource>[0], 'org-1') };
  }
  const input = { name: 'P', repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 0, targets: [{ type: 'channel' as const, channelId: UUID_B }] }], bindings: [{ serviceId: UUID_B, checkKind: 'ssl', severity: 'critical' }] };

  it('create and update send the bindings picked, never a fixed empty list', async () => {
    const { calls, source: http } = stubApi();
    const created = await http.create(input, 'key-1');
    await http.update(UUID_A, { ...input, bindings: [] });
    expect(calls.map((c) => [c.method, c.path, (c.body as { bindings?: unknown }).bindings])).toEqual([
      ['POST', '/escalation-policies', [{ service_id: UUID_B, check_kind: 'ssl', severity: 'critical' }]],
      ['PATCH', `/escalation-policies/${UUID_A}`, []],
    ]);
    expect(created.bindings).toEqual([{ serviceId: UUID_B, checkKind: 'ssl', severity: 'critical' }]);
  });

  it('the directory reads every page of the services, by name', async () => {
    const { calls, source: http } = stubApi();
    const dir = await http.directory(new AbortController().signal);
    expect(dir.services).toEqual([{ id: UUID_A, name: 'alpha' }, { id: UUID_B, name: 'zeta' }]);
    expect(calls.filter((c) => c.path === '/services').map((c) => c.query?.['cursor'])).toEqual([undefined, 'c2']);
  });
});

describe('reading where a policy applies', () => {
  it('a viewer sees the rules with service names, as text, without pickers', async () => {
    await open('Backend · критичные', source(), { role: 'viewer', unrestrictedScope: true });
    const items = rules();
    expect(items.map((li) => li.textContent)).toEqual(['Любой сервис · любая проверкаcritical', 'gateway · HTTPлюбая']);
    expect(screen.queryByRole('combobox', { name: /^Правило / })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Правило' })).toBeNull();
  });

  // review B1: a limited member got only the bindings of the services they see; that partial list must never be written back
  const partial: PolicyRow = { ...CRITICAL, bindings: CRITICAL.bindings.filter((b) => b.serviceId === null) };
  /** The server of a member whose scope is limited (`scoped`), then widened: the list then carries every binding. */
  function scopedSource() {
    const full = source();
    const state = { scoped: true };
    const s: ReturnType<typeof source> = { ...full, list: (signal) => (state.scoped ? Promise.resolve([partial]) : full.list(signal)) };
    return { s, state };
  }

  it('rights widened in the app: the open editor of the partial policy goes, the full one is read again, nothing is sent (B1)', async () => {
    const { s, state } = scopedSource();
    const test = await mount(s, { role: 'engineer', unrestrictedScope: false });
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть политику Backend · критичные' }));
    await screen.findByRole('list', { name: 'Уровни политики' });
    expect(rules()).toHaveLength(1);
    state.scoped = false;
    test.fake.state.snapshot = snapshotWithRole('engineer', { unrestrictedScope: true });
    await act(async () => { await test.app.services.session.load(); });
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть политику Backend · критичные' }, { timeout: 4000 }));
    expect(await screen.findByRole('combobox', { name: 'Правило 2 Сервис' })).toBeTruthy();
    expect(rules()).toHaveLength(2);
    expect(s.calls.filter((c) => c === 'update' || c === 'create')).toEqual([]);
  });

  it('rights widened while the editor stays open: the partial rules stay read-only, nothing can be saved, it says to reopen (B1)', async () => {
    const { s } = scopedSource();
    const widen: { now: (() => void) | null } = { now: null };
    function Harness() {
      const [wide, setWide] = useState(false);
      widen.now = () => { setWide(true); };
      return <PolicyEditor source={s} row={partial} canEdit={wide} companyData={wide} now={clock} onBack={() => undefined} />;
    }
    await renderProbe(<Harness />, { role: 'engineer', unrestrictedScope: true }, { boot: { loaders } });
    await screen.findByRole('list', { name: 'Уровни политики' });
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    act(() => { widen.now?.(); });
    expect(await screen.findByText('Ваши права изменились. Чтобы править политику, вернитесь к списку и откройте её снова.')).toBeTruthy();
    // the directory loads now, and still: the partial draft is shown, not edited, and there is no save
    await waitFor(() => { expect(s.calls).toContain('directory'); });
    await waitFor(() => { expect(screen.queryByText('Загружаем людей, расписания, каналы и сервисы…')).toBeNull(); });
    expect(rules()).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Правило' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: /^Правило / })).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>('Название').readOnly).toBe(true);
    expect(s.calls.filter((c) => c === 'update' || c === 'create')).toEqual([]);
  });

  it('a member limited to some environments sees no service names (placeholders), and nothing to edit', async () => {
    await open('Backend · критичные', source(), { role: 'engineer', unrestrictedScope: false });
    expect(rules().map((li) => li.textContent)).toEqual(['Любой сервис · любая проверкаcritical', 'Выбранный сервис · HTTPлюбая']);
    expect(screen.queryByText('gateway · HTTP')).toBeNull();
  });

  it('a policy of a newer server (unknown kind) is shown with its own word and not edited', async () => {
    const newer: PolicyRow = { ...CRITICAL, id: 'pol-new', name: 'Новее', bindings: [{ serviceId: null, checkKind: 'smtp', severity: null }], editable: false };
    await open('Новее', source({}, [newer]));
    expect(rules().map((li) => li.textContent)).toEqual(['Любой сервис · smtpлюбая']);
    expect(screen.queryByRole('button', { name: 'Сохранить' })).toBeNull();
  });

  it('while the lists load the rules are shown, not edited; a policy without rules says so', async () => {
    const bare: PolicyRow = { ...CRITICAL, id: 'pol-bare', name: 'Без правил', bindings: [] };
    await mount(source({ delayMs: 200 }, [bare, CRITICAL]));
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть политику Без правил' }));
    expect(await screen.findByText('Пока не привязана ни к одному правилу')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Правило' })).toBeNull();
    expect(await screen.findByRole('button', { name: 'Правило' }, { timeout: 3000 })).toBeTruthy();
  });

  it('the same in English', async () => {
    await mount(source(), { ...ENGINEER, locale: 'en' });
    fireEvent.click(await screen.findByRole('button', { name: 'Open policy Backend · критичные' }));
    expect(await screen.findByRole('heading', { name: 'Where it applies' })).toBeTruthy();
    expect((await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Rule 2 Service' })).value).toBe('svc-gateway');
    expect(screen.getByRole('button', { name: 'Rule' })).toBeTruthy();
  });
});
