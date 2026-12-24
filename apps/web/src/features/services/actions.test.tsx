// T-389: S3 deletes a service and a check and changes the address of the service per environment.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeServicesSource, FAKE_ENVS, sampleChecks, sampleServices, type FakeCall, type FakeOptions } from './fake';
import { renderServices, type Member } from './harness.test-utils';
import type { ServiceRow, ServicesSource } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
});

const PROD = FAKE_ENVS[0] ?? { id: '', key: '' };
const STAGE = FAKE_ENVS[1] ?? { id: '', key: '' };
const OWNER: Member = { role: 'owner' };
const ROWS = sampleServices();
const GATEWAY = ROWS.find((r) => r.name === 'gateway');
if (GATEWAY === undefined) throw new Error('fixture');
const GATEWAY_CHECKS = sampleChecks()[GATEWAY.id] ?? [];

const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };
const serverError = (status: number, code: ConstructorParameters<typeof ApiError>[0]['code'], field?: string): ApiError =>
  new ApiError({ code, status, message: 'refused', ...(field === undefined ? {} : { field }) });

/** Fails the named call with the errors given, one per call, then lets it through. */
function failing(call: FakeCall, ...errors: Error[]): Pick<FakeOptions, 'fail'> {
  return { fail: (c) => (c === call ? (errors.shift() ?? null) : null) };
}

async function openGateway(member: Member = OWNER, options: FakeOptions = {}, rows: readonly ServiceRow[] = ROWS) {
  const source = createFakeServicesSource(rows, options);
  const app = await renderServices(source, member, `/probe/${GATEWAY?.id ?? ''}`);
  await screen.findByRole('heading', { name: /gateway/, level: 1 });
  return { source, app };
}

const dialog = (name: string | RegExp) => screen.findByRole('alertdialog', { name });

/**
 * From now on every read of the services (the lists and one service) answers only when let go: the re-read after an unknown outcome
 * hangs. `asked` counts the reads started since.
 */
function holdReads(source: Pick<ServicesSource, 'list' | 'get'>) {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let asked = 0;
  const list = source.list.bind(source);
  const get = source.get.bind(source);
  vi.spyOn(source, 'list').mockImplementation(async (...args) => { asked += 1; const answer = await list(...args); await held; return answer; });
  vi.spyOn(source, 'get').mockImplementation(async (...args) => { asked += 1; const answer = await get(...args); await held; return answer; });
  return { asked: () => asked, release: () => act(async () => { release(); await Promise.resolve(); }) };
}

describe('role gating', () => {
  it('an owner may edit, delete and change the address; a viewer sees none of it', async () => {
    await openGateway();
    expect(screen.getByRole('button', { name: 'Удалить сервис' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Изменить адрес' })).toBeTruthy();
    cleanup();
    await openGateway({ role: 'viewer' });
    await screen.findByRole('table', { name: 'Эндпоинты' });
    expect(screen.queryByRole('button', { name: 'Удалить сервис' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Изменить адрес' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Действия с проверкой/ })).toBeNull();
  });

  it('an engineer limited to production cannot change a service that also lives in staging (Q-51 item 6)', async () => {
    await openGateway({ role: 'engineer', unrestrictedScope: false, environments: [{ id: PROD.id, key: PROD.key, name: PROD.key }] });
    await screen.findByRole('table', { name: 'Эндпоинты' });
    expect(screen.queryByRole('button', { name: 'Удалить сервис' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Изменить адрес' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Действия с проверкой/ })).toBeNull();
  });
});

describe('S3: delete the service', () => {
  it('says what goes with it, starts on Cancel, and Cancel deletes nothing', async () => {
    const { source } = await openGateway();
    const opener = screen.getByRole('button', { name: 'Удалить сервис' });
    opener.focus();
    fireEvent.click(opener);
    const box = await dialog('Удалить сервис «gateway»?');
    expect(document.activeElement).toBe(within(box).getByRole('button', { name: 'Отмена' }));
    const text = box.textContent;
    for (const part of ['во всех окружениях', 'все его проверки с результатами', 'зависимости и связи других сервисов', 'история его деплоев', 'привязки политик эскалации', 'Открытые инциденты сами не закроются', 'перестанут его учитывать']) {
      expect(text).toContain(part);
    }
    expect(text).not.toContain('Terraform');
    // no typed name: neither the mockups nor the danger dialogs of the app ask for one
    expect(within(box).queryByRole('textbox')).toBeNull();
    fireEvent.click(within(box).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(document.activeElement).toBe(opener);
    expect(source.calls.removes).toEqual([]);
  });

  it('deletes, goes to the list, which says so, and the service is gone from it', async () => {
    const { source, app } = await openGateway();
    fireEvent.click(screen.getByRole('button', { name: 'Удалить сервис' }));
    fireEvent.click(within(await dialog(/gateway/)).getByRole('button', { name: 'Удалить сервис' }));
    await screen.findByRole('heading', { name: 'Сервисы', level: 1 });
    expect(app.app.router.state.location.pathname).toBe('/probe');
    expect(source.calls.removes).toEqual([GATEWAY?.id]);
    await waitFor(() => { expect(screen.getByText('Сервис «gateway» удалён').getAttribute('role')).toBe('status'); });
    await screen.findByRole('table', { name: 'Сервисы: Приложения' });
    expect(screen.queryByRole('link', { name: 'gateway' })).toBeNull();
    // the router moved the focus to the main region of the new screen
    expect(document.activeElement?.id).toBe('main');
  });

  it('a Terraform service warns that the next apply may bring it back', async () => {
    const rows = ROWS.map((r) => (r.id === GATEWAY?.id ? { ...r, managed_by: 'terraform' } : r));
    await openGateway(OWNER, {}, rows);
    fireEvent.click(screen.getByRole('button', { name: 'Удалить сервис' }));
    expect((await dialog(/gateway/)).textContent).toContain('управляется Terraform');
  });

  it('an unknown outcome says it may be deleted and stays; the repeat finishes the job', async () => {
    const { source, app } = await openGateway(OWNER, failing('remove', serverError(503, 'unavailable'), new TypeError('Failed to fetch')));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить сервис' }));
    const box = await dialog(/gateway/);
    const submit = within(box).getByRole('button', { name: 'Удалить сервис' });
    fireEvent.click(submit);
    const alert = await within(box).findByRole('alert');
    expect(alert.textContent).toContain('Результат неизвестен');
    expect(alert.textContent).toContain('мог уже удалиться');
    expect(app.app.router.state.location.pathname).toBe(`/probe/${GATEWAY?.id ?? ''}`);
    // a lost connection is just as unknown
    fireEvent.click(submit);
    await waitFor(() => { expect(source.calls.removes).toHaveLength(2); });
    expect((await within(box).findByRole('alert')).textContent).toContain('Результат неизвестен');
    fireEvent.click(submit);
    await screen.findByRole('heading', { name: 'Сервисы', level: 1 });
    expect(source.calls.removes).toHaveLength(3);
  });

  it('gone already (404) is done; no right (403) says so and deletes nothing', async () => {
    const gone = await openGateway(OWNER, failing('remove', serverError(404, 'not_found')));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить сервис' }));
    fireEvent.click(within(await dialog(/gateway/)).getByRole('button', { name: 'Удалить сервис' }));
    await screen.findByRole('heading', { name: 'Сервисы', level: 1 });
    expect(gone.app.app.router.state.location.pathname).toBe('/probe');
    cleanup();

    const refused = await openGateway(OWNER, failing('remove', serverError(403, 'env_scope_denied')));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить сервис' }));
    const box = await dialog(/gateway/);
    fireEvent.click(within(box).getByRole('button', { name: 'Удалить сервис' }));
    const alert = await within(box).findByRole('alert');
    expect(alert.textContent).toContain('Не получилось удалить');
    expect(alert.textContent).toContain('нет права');
    expect(refused.source.rows().some((r) => r.id === GATEWAY?.id)).toBe(true);
    expect(refused.app.app.router.state.location.pathname).toBe(`/probe/${GATEWAY?.id ?? ''}`);
  });

  it('a 404 the API did not name (a proxy, an unknown route) is a refusal, never "deleted"', async () => {
    const { source, app } = await openGateway(OWNER, failing('remove', serverError(404, 'unknown_code')));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить сервис' }));
    const box = await dialog(/gateway/);
    fireEvent.click(within(box).getByRole('button', { name: 'Удалить сервис' }));
    expect((await within(box).findByRole('alert')).textContent).toContain('Не получилось удалить');
    expect(app.app.router.state.location.pathname).toBe(`/probe/${GATEWAY?.id ?? ''}`);
    expect(source.rows().some((r) => r.id === GATEWAY?.id)).toBe(true);
  });

  it('an unknown outcome that did delete: the lists are read again, the screen of the service stays under the dialog', async () => {
    const { source, app } = await openGateway();
    const remove = source.remove.bind(source);
    vi.spyOn(source, 'remove').mockImplementationOnce(async (id) => { await remove(id); throw serverError(503, 'unavailable'); });
    fireEvent.click(screen.getByRole('button', { name: 'Удалить сервис' }));
    const box = await dialog(/gateway/);
    const before = source.calls.list.length;
    fireEvent.click(within(box).getByRole('button', { name: 'Удалить сервис' }));
    expect((await within(box).findByRole('alert')).textContent).toContain('мог уже удалиться');
    await waitFor(() => { expect(source.calls.list.length).toBeGreaterThan(before); });
    // not "not found": the service's own screen is not read again under the open dialog
    expect(document.querySelector('h1')?.textContent).toContain('gateway');
    expect(screen.getByRole('alertdialog')).toBe(box);
    expect(app.app.router.state.location.pathname).toBe(`/probe/${GATEWAY?.id ?? ''}`);
    // the repeat finds it gone (404 not_found): done
    fireEvent.click(within(box).getByRole('button', { name: 'Удалить сервис' }));
    await screen.findByRole('heading', { name: 'Сервисы', level: 1 });
    expect(app.app.router.state.location.pathname).toBe('/probe');
  });

  it('T-454: an unknown outcome does not lock the dialog while the lists are read again', async () => {
    const { source } = await openGateway(OWNER, failing('remove', serverError(503, 'unavailable')));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить сервис' }));
    const box = await dialog(/gateway/);
    // the re-read after the failure hangs until let go
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const list = source.list.bind(source);
    const before = source.calls.list.length;
    vi.spyOn(source, 'list').mockImplementation(async (envId, signal) => {
      const answer = await list(envId, signal);
      await held;
      return answer;
    });
    fireEvent.click(within(box).getByRole('button', { name: 'Удалить сервис' }));
    expect((await within(box).findByRole('alert')).textContent).toContain('мог уже удалиться');
    await waitFor(() => { expect(source.calls.list.length).toBeGreaterThan(before); });
    // the read is still under way: Cancel works and the submit is not "Удаляем…"
    const cancel = within(box).getByRole('button', { name: 'Отмена' });
    expect(cancel.hasAttribute('disabled')).toBe(false);
    expect(within(box).queryByRole('button', { name: 'Удаляем…' })).toBeNull();
    expect(within(box).getByRole('button', { name: 'Удалить сервис' })).toBeTruthy();
    fireEvent.click(cancel);
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    await act(async () => { release(); await Promise.resolve(); });
  });

  it('a list seen before never offers the deleted service, not even while it is read again', async () => {
    const source = createFakeServicesSource(ROWS);
    const app = await renderServices(source, OWNER, '/probe');
    expect(await screen.findByRole('link', { name: 'gateway' })).toBeTruthy();
    await act(async () => { await app.app.router.navigate({ to: `/probe/${GATEWAY?.id ?? ''}` }); });
    await screen.findByRole('heading', { name: /gateway/, level: 1 });
    // From now on a read answers with the rows of the moment it was asked, but only when let go. Reads asked before the delete (they
    // still hold gateway) are let go right after it lands; reads asked after it wait, so what the list shows first is the cache.
    let deleted = false;
    let releaseOld: () => void = () => undefined;
    let releaseNew: () => void = () => undefined;
    const oldHeld = new Promise<void>((resolve) => { releaseOld = resolve; });
    const newHeld = new Promise<void>((resolve) => { releaseNew = resolve; });
    const list = source.list.bind(source);
    vi.spyOn(source, 'list').mockImplementation(async (envId, signal) => {
      const asked = deleted;
      const answer = await list(envId, signal);
      await (asked ? newHeld : oldHeld);
      return answer;
    });
    const remove = source.remove.bind(source);
    vi.spyOn(source, 'remove').mockImplementation(async (id) => {
      await remove(id);
      deleted = true;
      setTimeout(releaseOld, 0);
    });
    // a read of the lists already under way when the delete starts (a server event, the window regaining focus)
    void app.app.queryClient.refetchQueries({ predicate: (q) => q.queryKey[3] === 'services' && q.queryKey[4] === 'list', type: 'all' });
    fireEvent.click(screen.getByRole('button', { name: 'Удалить сервис' }));
    fireEvent.click(within(await dialog(/gateway/)).getByRole('button', { name: 'Удалить сервис' }));
    const table = await screen.findByRole('table', { name: 'Сервисы: Приложения' });
    // the old reads have landed by now; cancelled before the drop, they cannot put gateway back
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(within(table).getByRole('link', { name: 'auth' })).toBeTruthy();
    expect(within(table).queryByRole('link', { name: 'gateway' })).toBeNull();
    releaseNew();
    await waitFor(() => { expect(source.calls.list.length).toBeGreaterThan(2); });
    expect(screen.queryByRole('link', { name: 'gateway' })).toBeNull();
  });
});

describe('S3: delete a check from the ⋮ of its row', () => {
  async function openDelete(options: FakeOptions = {}, name = 'GET /push-api/health') {
    const opened = await openGateway(OWNER, options);
    const table = await screen.findByRole('table', { name: 'Эндпоинты' });
    fireEvent.click(within(table).getByRole('button', { name: `Действия с проверкой ${name}` }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Удалить' }));
    const box = await dialog(`Удалить проверку ${name}?`);
    return { ...opened, box, table };
  }

  it('says it goes in every environment with its results, deletes, and the focus lands on "add endpoint"', async () => {
    const { source, box } = await openDelete();
    expect(document.activeElement).toBe(within(box).getByRole('button', { name: 'Отмена' }));
    expect(box.textContent).toContain('во всех окружениях');
    expect(box.textContent).toContain('Её результаты удалятся вместе с ней');
    expect(box.textContent).toContain('Открытые инциденты по ней сами не закроются');
    fireEvent.click(within(box).getByRole('button', { name: 'Удалить проверку' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    const checkId = GATEWAY_CHECKS.find((c) => c.http?.path === '/push-api/health')?.id;
    expect(source.calls.removeChecks).toEqual([checkId]);
    const table = screen.getByRole('table', { name: 'Эндпоинты' });
    await waitFor(() => { expect(table.textContent).not.toContain('/push-api/health'); });
    expect(table.textContent).toContain('GET /api');
    expect(screen.getByText('Проверка GET /push-api/health удалена').getAttribute('role')).toBe('status');
    await waitFor(() => { expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Добавить эндпоинт' })); });
  });

  it('the last endpoint deleted leaves the empty state, and the focus still on "add endpoint"', async () => {
    const one = GATEWAY_CHECKS.filter((c) => c.http?.path === '/api');
    const { box } = await openDelete({ checks: { [GATEWAY?.id ?? '']: one } }, 'GET /api');
    fireEvent.click(within(box).getByRole('button', { name: 'Удалить проверку' }));
    await screen.findByRole('heading', { name: 'Проверок у сервиса пока нет' });
    await waitFor(() => { expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Добавить эндпоинт' })); });
  });

  it('an unknown outcome keeps the row and the dialog; the repeat that finds it gone (404) is done', async () => {
    const { source, box, table } = await openDelete(failing('removeCheck', serverError(500, 'internal')));
    fireEvent.click(within(box).getByRole('button', { name: 'Удалить проверку' }));
    expect((await within(box).findByRole('alert')).textContent).toContain('могла уже удалиться');
    expect(table.textContent).toContain('/push-api/health');
    // the first attempt went through after all: the repeat answers 404
    const checkId = GATEWAY_CHECKS.find((c) => c.http?.path === '/push-api/health')?.id ?? '';
    await source.removeCheck(checkId);
    fireEvent.click(within(box).getByRole('button', { name: 'Удалить проверку' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    await waitFor(() => { expect(screen.getByRole('table', { name: 'Эндпоинты' }).textContent).not.toContain('/push-api/health'); });
  });

  it('an unknown outcome that did delete: the endpoints are read again behind the dialog, which stays and says so', async () => {
    const source = createFakeServicesSource(ROWS);
    const removeCheck = source.removeCheck.bind(source);
    vi.spyOn(source, 'removeCheck').mockImplementationOnce(async (id) => { await removeCheck(id); throw serverError(500, 'internal'); });
    await renderServices(source, OWNER, `/probe/${GATEWAY?.id ?? ''}`);
    const table = await screen.findByRole('table', { name: 'Эндпоинты' });
    fireEvent.click(within(table).getByRole('button', { name: 'Действия с проверкой GET /push-api/health' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Удалить' }));
    const box = await dialog('Удалить проверку GET /push-api/health?');
    fireEvent.click(within(box).getByRole('button', { name: 'Удалить проверку' }));
    expect((await within(box).findByRole('alert')).textContent).toContain('могла уже удалиться');
    await waitFor(() => { expect(screen.getByRole('table', { name: 'Эндпоинты' }).textContent).not.toContain('/push-api/health'); });
    expect(screen.getByRole('alertdialog')).toBe(box);
  });

  it('a refusal is said in the dialog and nothing changes', async () => {
    const { source, box, table } = await openDelete(failing('removeCheck', serverError(409, 'invalid_state')));
    fireEvent.click(within(box).getByRole('button', { name: 'Удалить проверку' }));
    expect((await within(box).findByRole('alert')).textContent).toContain('Сервер не принял удаление');
    expect(table.textContent).toContain('/push-api/health');
    expect((source.rows().find((r) => r.id === GATEWAY?.id) ?? null)).not.toBeNull();
  });
});

describe('S3: the address per environment (PUT /services/{id}/envs/{env})', () => {
  async function openAddress(member: Member = OWNER, options: FakeOptions = {}, rows: readonly ServiceRow[] = ROWS) {
    const opened = await openGateway(member, options, rows);
    const opener = screen.getByRole('button', { name: /^(Изменить адрес|Задать адрес)$/ });
    opener.focus();
    fireEvent.click(opener);
    const box = await screen.findByRole('dialog', { name: /^Адрес сервиса/ });
    return { ...opened, box, opener };
  }
  const field = (box: HTMLElement, env: string) => within(box).getByRole<HTMLInputElement>('textbox', { name: `Адрес в окружении ${env}` });
  const save = (box: HTMLElement) => within(box).getByRole<HTMLButtonElement>('button', { name: 'Сохранить' });

  it('starts on the environment of the screen with what is stored; nothing to save until something changes', async () => {
    const { box } = await openAddress();
    expect(within(box).getByRole<HTMLSelectElement>('combobox', { name: 'Окружение' }).value).toBe(PROD.id);
    expect(field(box, 'production').value).toBe('https://gateway.padelapp.club');
    expect(within(box).getByRole('switch', { name: 'Проверять в этом окружении' }).getAttribute('aria-checked')).toBe('true');
    expect(save(box).disabled).toBe(true);
    expect(box.textContent).toContain('Изменений нет.');
  });

  it('saves a new address, says so, shows it, and the focus goes back to the button', async () => {
    const { source, box, opener } = await openAddress();
    type(field(box, 'production'), '  https://api.padelapp.club  ');
    fireEvent.click(save(box));
    await waitFor(() => { expect(screen.queryByRole('dialog', { name: /^Адрес сервиса/ })).toBeNull(); });
    expect(source.calls.setEnvs).toEqual([{ id: GATEWAY?.id, envId: PROD.id, request: { base_url: 'https://api.padelapp.club', enabled: true } }]);
    expect(screen.getByText('Адрес в окружении production сохранён').getAttribute('role')).toBe('status');
    await screen.findByText('https://api.padelapp.club');
    expect(document.activeElement).toBe(opener);
  });

  it('judges the address as the API does before sending, at the field', async () => {
    const { source, box } = await openAddress();
    const input = field(box, 'production');
    // empty is said only after a try: to stop checking, the service is switched off instead
    type(input, '');
    fireEvent.blur(input);
    expect(box.textContent).not.toContain('Укажите адрес');
    fireEvent.click(save(box));
    expect(box.textContent).toContain('Укажите адрес. Чтобы не проверять сервис в этом окружении, выключите его.');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const cases: [string, string][] = [
      ['http://gateway.padelapp.club', 'Нужен https://'],
      ['https://10.0.0.1', 'IP-адрес в URL не подойдёт'],
      ['https://gateway.padelapp.club/?a=1', 'Без ? и # в адресе.'],
      ['https://user:pw@gateway.padelapp.club', 'host[:port] или http(s)-адрес без логина и пароля'],
      ['not an address', 'host[:port] или http(s)-адрес без логина и пароля'],
    ];
    for (const [value, text] of cases) {
      type(input, value);
      fireEvent.blur(input);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(box.textContent).toContain(text);
      fireEvent.click(save(box));
    }
    // host:port is an address of the contract as it is
    type(input, 'gateway.padelapp.club:8443');
    expect(input.getAttribute('aria-invalid')).toBeNull();
    expect(source.calls.setEnvs).toEqual([]);
  });

  it('the refusal of the server on body.base_url is shown at the field and goes with the next edit', async () => {
    const { box } = await openAddress(OWNER, failing('setEnv', serverError(400, 'validation_failed', 'body.base_url')));
    const input = field(box, 'production');
    type(input, 'https://api.padelapp.club');
    fireEvent.click(save(box));
    await waitFor(() => { expect(box.textContent).toContain('Сервер не принял этот адрес'); });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(within(box).queryByRole('alert')).toBeNull();
    type(input, 'https://api2.padelapp.club');
    expect(box.textContent).not.toContain('Сервер не принял этот адрес');
  });

  it('the other refusals are said above the form', async () => {
    const cases: [ApiError, string][] = [
      [serverError(409, 'domain_not_verified', 'body.interval_s'), 'Домен не подтверждён'],
      [serverError(409, 'limit_reached'), 'Достигнут лимит'],
      [serverError(404, 'not_found'), 'Сервиса или окружения больше нет'],
      [serverError(403, 'forbidden'), 'нет права'],
      [serverError(400, 'validation_failed', 'body.enabled'), 'Сервер не принял изменение'],
    ];
    for (const [error, text] of cases) {
      const { box } = await openAddress(OWNER, failing('setEnv', error));
      type(field(box, 'production'), 'https://api.padelapp.club');
      fireEvent.click(save(box));
      expect((await within(box).findByRole('alert')).textContent).toContain(text);
      expect(screen.getByRole('dialog', { name: /^Адрес сервиса/ })).toBeTruthy();
      cleanup();
    }
  });

  it('an unknown outcome says it may be saved, reads the data again, and saving again goes through', async () => {
    const seen: FakeCall[] = [];
    const errors: Error[] = [serverError(504, 'unavailable')];
    const { source, box } = await openAddress(OWNER, { fail: (c) => { seen.push(c); return c === 'setEnv' ? (errors.shift() ?? null) : null; } });
    type(field(box, 'production'), 'https://api.padelapp.club');
    const reads = seen.filter((c) => c === 'get').length;
    fireEvent.click(save(box));
    expect((await within(box).findByRole('alert')).textContent).toContain('адрес мог уже сохраниться');
    await waitFor(() => { expect(seen.filter((c) => c === 'get').length).toBeGreaterThan(reads); });
    // the form keeps what was typed
    expect(field(box, 'production').value).toBe('https://api.padelapp.club');
    fireEvent.click(save(box));
    await waitFor(() => { expect(screen.queryByRole('dialog', { name: /^Адрес сервиса/ })).toBeNull(); });
    expect(source.calls.setEnvs).toHaveLength(2);
  });

  // CHANGED (T-457, was T-456: the dialog stayed open with a "saved" banner, and an edit brought the stale "unknown outcome" text back):
  // a re-read that proves the save ends the dialog as a normal save does
  it('an unknown outcome whose save did land: the re-read closes the dialog as a save does and the status line says it is saved', async () => {
    const fake = createFakeServicesSource(ROWS, {});
    // the PUT is applied and its answer is lost
    const source = { ...fake, setEnv: async (...args: Parameters<typeof fake.setEnv>) => { await fake.setEnv(...args); throw serverError(504, 'unavailable'); } };
    await renderServices(source, OWNER, `/probe/${GATEWAY.id}`);
    await screen.findByRole('heading', { name: /gateway/, level: 1 });
    const opener = screen.getByRole('button', { name: /^(Изменить адрес|Задать адрес)$/ });
    opener.focus();
    fireEvent.click(opener);
    const box = await screen.findByRole('dialog', { name: /^Адрес сервиса/ });
    type(field(box, 'production'), 'https://api.padelapp.club');
    fireEvent.click(save(box));
    await waitFor(() => { expect(screen.queryByRole('dialog', { name: /^Адрес сервиса/ })).toBeNull(); });
    expect(screen.getByText('Адрес в окружении production сохранён').getAttribute('role')).toBe('status');
    expect(screen.queryByText(/сохранить ещё раз безопасно/)).toBeNull();
    await screen.findByText('https://api.padelapp.club');
    expect(document.activeElement).toBe(opener);
    expect(fake.calls.setEnvs).toHaveLength(1);
  });

  it('T-460: the re-read after an unknown outcome does not lock the dialog; when it lands with what was sent, the dialog ends as a save', async () => {
    const fake = createFakeServicesSource(ROWS, {});
    // the PUT is applied and its answer is lost
    const source = { ...fake, setEnv: async (...args: Parameters<typeof fake.setEnv>) => { await fake.setEnv(...args); throw serverError(504, 'unavailable'); } };
    await renderServices(source, OWNER, `/probe/${GATEWAY.id}`);
    await screen.findByRole('heading', { name: /gateway/, level: 1 });
    fireEvent.click(screen.getByRole('button', { name: /^(Изменить адрес|Задать адрес)$/ }));
    const box = await screen.findByRole('dialog', { name: /^Адрес сервиса/ });
    type(field(box, 'production'), 'https://api.padelapp.club');
    const reads = holdReads(source);
    fireEvent.click(save(box));
    expect((await within(box).findByRole('alert')).textContent).toContain('адрес мог уже сохраниться');
    await waitFor(() => { expect(reads.asked()).toBeGreaterThan(0); });
    // the read is still under way: nothing in the dialog is busy or disabled
    expect(within(box).getByRole('button', { name: 'Отмена' }).hasAttribute('disabled')).toBe(false);
    expect(within(box).queryByRole('button', { name: 'Сохраняем…' })).toBeNull();
    expect(within(box).getByRole<HTMLSelectElement>('combobox', { name: 'Окружение' }).disabled).toBe(false);
    expect(screen.getByRole('dialog', { name: /^Адрес сервиса/ })).toBe(box);
    await reads.release();
    await waitFor(() => { expect(screen.queryByRole('dialog', { name: /^Адрес сервиса/ })).toBeNull(); });
    expect(screen.getByText('Адрес в окружении production сохранён').getAttribute('role')).toBe('status');
  });

  it('T-457: an unknown outcome that did NOT land is judged by what was sent, not by the form: typing the stored address back is not "saved"', async () => {
    const { box } = await openAddress(OWNER, failing('setEnv', serverError(504, 'unavailable')));
    const input = field(box, 'production');
    type(input, 'https://api.padelapp.club');
    fireEvent.click(save(box));
    const alert = await within(box).findByRole('alert');
    await waitFor(() => { expect(alert.textContent).toContain('адрес мог уже сохраниться'); });
    // back to what the server holds: nothing to save, but the save that failed is still unknown, never "saved"
    type(input, 'https://gateway.padelapp.club');
    expect(within(box).getByRole('alert').textContent).toContain('адрес мог уже сохраниться');
    expect(screen.queryByText('Адрес в окружении production сохранён')).toBeNull();
    expect(screen.getByRole('dialog', { name: /^Адрес сервиса/ })).toBeTruthy();
  });

  it('T-457 review: the first request lands late, after the member went on typing: a background read never closes the dialog under the input', async () => {
    // the PUT times out without being applied (yet)
    let timesOut = true;
    const fake = createFakeServicesSource(ROWS, { fail: (c) => (c === 'setEnv' && timesOut ? serverError(504, 'unavailable') : null) });
    const app = await renderServices(fake, OWNER, `/probe/${GATEWAY.id}`);
    await screen.findByRole('heading', { name: /gateway/, level: 1 });
    fireEvent.click(screen.getByRole('button', { name: /^(Изменить адрес|Задать адрес)$/ }));
    const box = await screen.findByRole('dialog', { name: /^Адрес сервиса/ });
    type(field(box, 'production'), 'https://api.padelapp.club');
    fireEvent.click(save(box));
    const alert = await within(box).findByRole('alert');
    await waitFor(() => { expect(alert.textContent).toContain('адрес мог уже сохраниться'); });
    await waitFor(() => { expect(save(box).disabled).toBe(false); });
    // the member types another address; then the backend finishes the first request and a background read brings its value
    type(field(box, 'production'), 'https://other.padelapp.club');
    timesOut = false;
    await fake.setEnv(GATEWAY.id, PROD.id, { base_url: 'https://api.padelapp.club', enabled: true });
    await act(async () => { await app.app.queryClient.refetchQueries({ type: 'all' }); });
    await screen.findByText('https://api.padelapp.club');
    expect(screen.getByRole('dialog', { name: /^Адрес сервиса/ })).toBe(box);
    expect(field(box, 'production').value).toBe('https://other.padelapp.club');
    expect(screen.queryByText('Адрес в окружении production сохранён')).toBeNull();
  });

  it('another environment: its own address and switch; switching off keeps the address', async () => {
    const { source, box } = await openAddress();
    fireEvent.change(within(box).getByRole('combobox', { name: 'Окружение' }), { target: { value: STAGE.id } });
    expect(field(box, 'staging').value).toBe('https://stage.gateway.padelapp.club');
    fireEvent.click(within(box).getByRole('switch', { name: 'Проверять в этом окружении' }));
    fireEvent.click(save(box));
    await waitFor(() => { expect(source.calls.setEnvs).toHaveLength(1); });
    expect(source.calls.setEnvs[0]).toEqual({ id: GATEWAY?.id, envId: STAGE.id, request: { base_url: 'https://stage.gateway.padelapp.club', enabled: false } });
    await screen.findByText('Адрес в окружении staging сохранён');
  });

  it('an environment the service is not in yet: empty, the address is needed, and the entry is created', async () => {
    const rows = ROWS.map((r) => (r.id === GATEWAY?.id ? { ...r, envs: r.envs.filter((e) => e.env_id === PROD.id) } : r));
    const { source, box } = await openAddress(OWNER, {}, rows);
    fireEvent.change(within(box).getByRole('combobox', { name: 'Окружение' }), { target: { value: STAGE.id } });
    expect(field(box, 'staging').value).toBe('');
    expect(save(box).disabled).toBe(false);
    fireEvent.click(save(box));
    expect(box.textContent).toContain('Укажите адрес');
    type(field(box, 'staging'), 'https://stage.gateway.padelapp.club');
    fireEvent.click(save(box));
    await waitFor(() => { expect(source.calls.setEnvs).toHaveLength(1); });
    expect(source.rows().find((r) => r.id === GATEWAY?.id)?.envs.map((e) => e.env_id)).toEqual([PROD.id, STAGE.id]);
  });

  const asCron = (baseUrl: string | null): ServiceRow[] =>
    ROWS.map((r) => (r.id === GATEWAY?.id ? { ...r, type: 'cron', envs: r.envs.map((e) => ({ ...e, base_url: baseUrl })) } : r));

  it('a type without an address (cron) only switches, and keeps what is stored', async () => {
    const { source, box } = await openAddress(OWNER, {}, asCron(null));
    expect(within(box).queryByRole('textbox')).toBeNull();
    expect(box.textContent).toContain('У этого типа сервиса нет адреса');
    expect(box.textContent).not.toContain('SSL-проверка');
    fireEvent.click(within(box).getByRole('switch', { name: 'Проверять в этом окружении' }));
    fireEvent.click(save(box));
    await waitFor(() => { expect(source.calls.setEnvs).toHaveLength(1); });
    expect(source.calls.setEnvs[0]?.request).toEqual({ base_url: null, enabled: false });
  });

  it('a request the contract would refuse is never sent (a stored address it does not accept)', async () => {
    const { source, box } = await openAddress(OWNER, {}, asCron('not an address'));
    fireEvent.click(within(box).getByRole('switch', { name: 'Проверять в этом окружении' }));
    fireEvent.click(save(box));
    expect((await within(box).findByRole('alert')).textContent).toContain('Сервер не принял изменение');
    expect(source.calls.setEnvs).toEqual([]);
  });

  it('a Terraform service warns that the next apply may overwrite the change', async () => {
    const { box } = await openAddress(OWNER, {}, ROWS.map((r) => (r.id === GATEWAY?.id ? { ...r, managed_by: 'terraform' } : r)));
    expect(box.textContent).toContain('управляется Terraform');
  });
});

describe('T-460: the re-read after an unknown outcome never keeps a form busy', () => {
  it('the edit dialog: Cancel works and the submit is not busy while the data is read again', async () => {
    const { source } = await openGateway(OWNER, failing('update', new TypeError('Failed to fetch')));
    fireEvent.click(screen.getByRole('button', { name: 'Изменить' }));
    const box = await screen.findByRole('dialog', { name: 'Изменить сервис' });
    type(within(box).getByRole('textbox', { name: /Название/ }), 'edge-gateway');
    const reads = holdReads(source);
    fireEvent.click(within(box).getByRole('button', { name: 'Сохранить' }));
    expect(await within(box).findByText('Результат неизвестен')).toBeTruthy();
    await waitFor(() => { expect(reads.asked()).toBeGreaterThan(0); });
    const cancel = within(box).getByRole('button', { name: 'Отмена' });
    expect(cancel.hasAttribute('disabled')).toBe(false);
    expect(within(box).getByRole('button', { name: 'Сохранить' }).hasAttribute('disabled')).toBe(false);
    fireEvent.click(cancel);
    await waitFor(() => { expect(screen.queryByRole('dialog', { name: 'Изменить сервис' })).toBeNull(); });
    await reads.release();
    expect(source.calls.updates).toHaveLength(1);
  });

  it('the new service: the submit is not busy while the list is read again, and the retry goes out', async () => {
    let fail = true;
    const source = createFakeServicesSource(ROWS, { fail: (c) => (c === 'create' && fail ? serverError(503, 'internal') : null) });
    await renderServices(source, OWNER, '/probe/new');
    await screen.findByRole('heading', { name: 'Что это за сервис?', level: 1 });
    type(screen.getByRole('textbox', { name: /Название/ }), 'push');
    type(screen.getByRole('textbox', { name: 'Адрес в окружении production' }), 'push.example');
    const reads = holdReads(source);
    fireEvent.click(screen.getByRole('button', { name: 'Дальше: эндпоинты' }));
    expect(await screen.findByText('Результат неизвестен')).toBeTruthy();
    await waitFor(() => { expect(reads.asked()).toBeGreaterThan(0); });
    const submit = screen.getByRole('button', { name: 'Дальше: эндпоинты' });
    expect(submit.hasAttribute('disabled')).toBe(false);
    fail = false;
    fireEvent.click(submit);
    await waitFor(() => { expect(source.calls.creates).toHaveLength(2); });
    expect(source.calls.creates[1]?.key).toBe(source.calls.creates[0]?.key);
    await reads.release();
  });
});
