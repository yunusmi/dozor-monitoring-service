// T-348: S1 rename, archive and restore against the API as it is served (environments.controller.ts and its local descriptors).
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { restoreDeadline } from './ArchiveSection';
import { createFakeEnvironmentsSource, SAMPLE_ARCHIVED, SAMPLE_ENVIRONMENTS, type FakeOptions } from './fake';
import { renderEnvironments, type Member } from './harness.test-utils';
import { createHttpEnvironmentsSource, parseEnvironmentList, type EnvironmentRow } from './source';
import { failureText, readInUse, readServerProblem } from './useEnvironments';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
});

const OWNER: Member = { role: 'owner' };
const [PROD, STAGING, DEV] = SAMPLE_ENVIRONMENTS;
const [SANDBOX] = SAMPLE_ARCHIVED;
if (PROD === undefined || STAGING === undefined || DEV === undefined || SANDBOX === undefined) throw new Error('fixture');

const apiError = (code: ConstructorParameters<typeof ApiError>[0]['code'], status: number, field?: string): ApiError => new ApiError({ code, status, message: 'x', ...(field === undefined ? {} : { field }) });
const failOn = (call: string, error: ApiError): FakeOptions => ({ fail: (c) => (c === call ? error : null) });

async function openWith(source: ReturnType<typeof createFakeEnvironmentsSource>, member: Member = OWNER) {
  const app = await renderEnvironments(source, member);
  await screen.findByRole('list', { name: member.locale === 'en' ? 'Environments of the company' : 'Окружения компании' });
  return app;
}

async function archive(name: string): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: `Отправить в архив окружение ${name}` }));
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Архивировать окружение' }));
  return dialog;
}

describe('the HTTP source speaks the served paths', () => {
  const envJson = { id: PROD.id, name: 'sandbox', key: 'sandbox', oncall_enabled: false, copied_from: null, created_at: '2026-11-01T10:00:00.000Z' };

  it('the archive is GET /environments/archived; restore is POST /environments/{id}/restore with its own key', async () => {
    const calls: Record<string, unknown>[] = [];
    const answers: unknown[] = [[{ ...envJson, archived_at: '2026-11-20T10:00:00.000Z', restorable_until: '2026-12-20T10:00:00.000Z' }], envJson];
    const api = {
      newIdempotencyKey: () => 'restore-key-123456',
      request: (o: { method?: string; path: string; query?: unknown; idempotencyKey?: string; parse: (raw: unknown) => unknown }) => {
        calls.push({ method: o.method ?? 'GET', path: o.path, ...(o.query === undefined ? {} : { query: o.query }), ...(o.idempotencyKey === undefined ? {} : { key: o.idempotencyKey }) });
        return Promise.resolve(o.parse(answers.shift()));
      },
    };
    const http = createHttpEnvironmentsSource(api as never);
    const rows = await http.listArchived(new AbortController().signal);
    expect(rows[0]).toMatchObject({ archivedAt: '2026-11-20T10:00:00.000Z', restorableUntil: '2026-12-20T10:00:00.000Z' });
    await http.restore('a/b');
    expect(calls).toEqual([
      { method: 'GET', path: '/environments/archived' },
      { method: 'POST', path: '/environments/a%2Fb/restore', key: 'restore-key-123456' },
    ]);
  });

  it('an unreadable restorable_until or archived_at is no promise at all', () => {
    const [row] = parseEnvironmentList([{ ...envJson, archived_at: 'yesterday', restorable_until: 42 }]);
    expect(row?.archivedAt).toBeNull();
    expect(row?.restorableUntil).toBeUndefined();
    expect(row === undefined ? 'missing' : restoreDeadline(row)).toBeNull();
  });
});

describe('restoreDeadline prefers the server and never promises more than 30 days', () => {
  const at = '2026-11-20T10:00:00.000Z';
  const row = (archivedAt: string | null, restorableUntil?: string | null): EnvironmentRow => ({ ...SANDBOX, archivedAt, ...(restorableUntil === undefined ? {} : { restorableUntil }) });

  it('the server\'s earlier moment wins; a later one is capped at 30 days after the archive', () => {
    expect(restoreDeadline(row(at, '2026-12-19T10:00:00.000Z'))?.toISOString()).toBe('2026-12-19T10:00:00.000Z');
    expect(restoreDeadline(row(at, '2027-03-01T00:00:00.000Z'))?.toISOString()).toBe('2026-12-20T10:00:00.000Z');
    // exactly at the 30 days: the same moment
    expect(restoreDeadline(row(at, '2026-12-20T10:00:00.000Z'))?.toISOString()).toBe('2026-12-20T10:00:00.000Z');
  });

  it('only the server\'s moment is known: it is shown; nothing readable: no date', () => {
    expect(restoreDeadline(row(null, '2026-12-19T10:00:00.000Z'))?.toISOString()).toBe('2026-12-19T10:00:00.000Z');
    expect(restoreDeadline(row(null, 'soon'))).toBeNull();
    expect(restoreDeadline(row(null, null))).toBeNull();
  });
});

describe('the answers of the API', () => {
  it('a taken key is named by the dotted field body.key; body.name and no field are the name', () => {
    expect(readServerProblem(apiError('conflict', 409, 'body.key'))).toEqual({ kind: 'conflict', field: 'key' });
    expect(readServerProblem(apiError('conflict', 409, 'body.name'))).toEqual({ kind: 'conflict', field: 'name' });
    expect(readServerProblem(apiError('conflict', 409))).toEqual({ kind: 'conflict', field: 'name' });
  });

  it('invalid_state, limit_reached and env_scope_denied each keep their meaning; a 5xx with them is still unknown', () => {
    expect(readServerProblem(apiError('invalid_state', 409, 'key'))).toEqual({ kind: 'state' });
    expect(readServerProblem(apiError('limit_reached', 409))).toEqual({ kind: 'limit' });
    expect(readServerProblem(apiError('env_scope_denied', 403))).toEqual({ kind: 'forbidden', scopeDenied: true });
    expect(readServerProblem(apiError('forbidden', 403))).toEqual({ kind: 'forbidden', scopeDenied: false });
    expect(readServerProblem(apiError('invalid_state', 503))).toEqual({ kind: 'unknown' });
    expect(readServerProblem(apiError('limit_reached', 500))).toEqual({ kind: 'unknown' });
  });

  it('readInUse: `env_scope` (what the API sends) blames the scopes only, `agents` the agents only; another 409 code blames nothing', () => {
    expect(readInUse(apiError('conflict', 409, 'env_scope'))).toEqual({ agents: false, scopes: true });
    expect(readInUse(apiError('conflict', 409, 'agents'))).toEqual({ agents: true, scopes: false });
    expect(readInUse(apiError('conflict', 409, 'agents, env_scope'))).toEqual({ agents: true, scopes: true });
    expect(readInUse(apiError('invalid_state', 409, 'key'))).toBeNull();
    // an unknown or overlong field list blames both, the safe reading
    expect(readInUse(apiError('conflict', 409, `${'x,'.repeat(50)}agents`))).toEqual({ agents: true, scopes: true });
  });

  it('failureText words a limit and a scope refusal', () => {
    const t = (k: string): string => k;
    expect(failureText({ kind: 'limit' }, t).text).toBe('limitText');
    expect(failureText({ kind: 'forbidden', scopeDenied: true }, t).text).toBe('scopeDeniedText');
    expect(failureText({ kind: 'forbidden', scopeDenied: false }, t).text).toBe('forbiddenText');
  });
});

describe('S1 archive', () => {
  it('the API\'s 409 env_scope names the members, invites and tokens, not the agents; the dialog stays', async () => {
    await openWith(createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, failOn('remove', apiError('conflict', 409, 'env_scope'))));
    const dialog = await archive('staging');
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('Архивировать пока нельзя');
    expect(alert.textContent).toContain('участники, приглашения или токены, у которых доступно только оно');
    expect(alert.textContent).not.toContain('агенты');
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  });

  it('409 invalid_state (production, the environment a company always keeps) is said in words; nothing is archived', async () => {
    const source = createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, failOn('remove', apiError('invalid_state', 409, 'key')));
    await openWith(source);
    const dialog = await archive('staging');
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('Это окружение нельзя архивировать: production обязателен');
    expect(source.rows().map((r) => r.name)).toContain('staging');
  });

  it('env_scope_denied says the access is limited, not just "no right"', async () => {
    await openWith(createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, failOn('remove', apiError('env_scope_denied', 403))));
    const dialog = await archive('staging');
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Ваш доступ ограничен частью окружений');
  });

  it('the key `prod` is production too (core): it is never offered for the archive', async () => {
    const rows = [{ ...PROD, key: 'prod', name: 'Боевое' }, STAGING];
    await openWith(createFakeEnvironmentsSource(rows));
    expect(screen.queryByRole('button', { name: 'Отправить в архив окружение Боевое' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Переименовать окружение Боевое' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Отправить в архив окружение staging' })).toBeTruthy();
  });

  it('the fake refuses production like the API does', async () => {
    const source = createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS);
    await expect(source.remove(PROD.id)).rejects.toMatchObject({ code: 'invalid_state', status: 409 });
    await source.remove(DEV.id);
    const [archived] = await source.listArchived(new AbortController().signal);
    expect(archived?.id).toBe(DEV.id);
    expect(archived === undefined ? null : restoreDeadline(archived)).not.toBeNull();
  });
});

describe('S1 restore', () => {
  const restoreButton = (): Promise<HTMLElement> => screen.findByRole('button', { name: 'Восстановить окружение sandbox' });

  it('409 invalid_state (the 30 days are over) says so and reloads the archive', async () => {
    const source = createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, failOn('restore', apiError('invalid_state', 409)), SAMPLE_ARCHIVED);
    const listArchived = vi.spyOn(source, 'listArchived');
    await openWith(source);
    fireEvent.click(await restoreButton());
    expect((await screen.findByRole('alert')).textContent).toContain('Прошло больше 30 дней с архивации');
    await waitFor(() => { expect(listArchived.mock.calls.length).toBeGreaterThan(1); });
  });

  it('409 limit_reached says the company is full; the row stays for a later try', async () => {
    await openWith(createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, failOn('restore', apiError('limit_reached', 409)), SAMPLE_ARCHIVED));
    fireEvent.click(await restoreButton());
    expect((await screen.findByRole('alert')).textContent).toContain('В компании уже максимум окружений');
    expect(await restoreButton()).toBeTruthy();
  });

  it('403 env_scope_denied is the limited access text (en too)', async () => {
    await openWith(createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, failOn('restore', apiError('env_scope_denied', 403)), SAMPLE_ARCHIVED), { ...OWNER, locale: 'en' });
    fireEvent.click(await screen.findByRole('button', { name: 'Restore environment sandbox' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Your access is limited to some environments');
  });

  it('the server\'s restorable_until is the date shown', async () => {
    const row = { ...SANDBOX, archivedAt: '2026-11-20T10:00:00.000Z', restorableUntil: '2026-12-05T10:00:00.000Z' };
    await openWith(createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, {}, [row]));
    const list = await screen.findByRole('list', { name: 'Архивные окружения' });
    expect(list.textContent).toMatch(/5\s+дек/);
    expect(list.textContent).not.toMatch(/20\s+дек/);
  });
});

describe('S1 rename', () => {
  it('a taken name (409 conflict, field body.name) is shown at the name field; the dialog stays', async () => {
    await openWith(createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, failOn('rename', apiError('conflict', 409, 'body.name'))));
    fireEvent.click(screen.getByRole('button', { name: 'Переименовать окружение staging' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Название' }), { target: { value: 'Stage 2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить имя' }));
    expect(await within(dialog).findByText('Окружение с таким названием уже есть')).toBeTruthy();
  });

  it('env_scope_denied on rename shows the limited access text', async () => {
    await openWith(createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS, failOn('rename', apiError('env_scope_denied', 403))));
    fireEvent.click(screen.getByRole('button', { name: 'Переименовать окружение staging' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Название' }), { target: { value: 'Stage 2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить имя' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Ваш доступ ограничен частью окружений');
  });

  it('a successful rename announces the new name and the list shows it', async () => {
    const source = createFakeEnvironmentsSource(SAMPLE_ENVIRONMENTS);
    await openWith(source);
    fireEvent.click(screen.getByRole('button', { name: 'Переименовать окружение staging' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Название' }), { target: { value: 'Stage 2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить имя' }));
    expect(await screen.findByText('Окружение переименовано в «Stage 2»')).toBeTruthy();
    expect(source.calls.renames).toEqual([{ id: STAGING.id, name: 'Stage 2' }]);
    expect(within(screen.getByRole('list', { name: 'Окружения компании' })).getByText('Stage 2')).toBeTruthy();
  });
});
