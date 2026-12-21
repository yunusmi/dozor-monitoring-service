// T-389: K1 deletes a saved check; the screen it goes back to (the service S3, or G1) says so.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { DEMO_COMPANY_ID } from '../../app/session/fake';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { leaveNotice, takeNotice } from '../services/notice';
import { ALL_CHECKS_PATH, CheckFormView } from './CheckFormPage';
import { AllChecksView } from './ChecksPage';
import { createFakeCheckFormSource, FAKE_CHECKS, FAKE_SERVICE, type FakeOptions } from './fake';
import { createFakeAllChecksSource, sampleListedChecks } from './fakeList';

const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };
const CLOCK = (): number => Date.UTC(2026, 11, 4, 12);
const HTTP = FAKE_CHECKS[0]!;
const PG = FAKE_CHECKS[1]!;
const SERVICE_PATH = `/services/${FAKE_SERVICE.id}`;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  takeNotice(DEMO_COMPANY_ID, { kind: 'service', id: FAKE_SERVICE.id });
  takeNotice(DEMO_COMPANY_ID, { kind: 'checks' });
});
afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

async function edit(options: FakeOptions = {}, checkId = HTTP.id, backTo?: string, role: RoleOptions = OWNER) {
  const fake = createFakeCheckFormSource(options);
  const app = await renderProbe(<CheckFormView source={fake} serviceId={FAKE_SERVICE.id} mode={{ kind: 'edit', checkId }} now={CLOCK} {...(backTo === undefined ? {} : { backTo })} />, role);
  await screen.findByRole('heading', { level: 1, name: 'Изменить проверку' });
  return { fake, app };
}

async function confirm(name: string): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: 'Удалить проверку' }));
  const box = await screen.findByRole('alertdialog', { name: `Удалить проверку ${name}?` });
  expect(document.activeElement).toBe(within(box).getByRole('button', { name: 'Отмена' }));
  fireEvent.click(within(box).getByRole('button', { name: 'Удалить проверку' }));
  return box;
}

describe('K1: delete a saved check', () => {
  it('a new check has nothing to delete', async () => {
    const fake = createFakeCheckFormSource();
    await renderProbe(<CheckFormView source={fake} serviceId={FAKE_SERVICE.id} now={CLOCK} />, OWNER);
    await screen.findByRole('heading', { level: 1, name: 'Новая проверка' });
    expect(screen.queryByRole('button', { name: 'Удалить проверку' })).toBeNull();
  });

  it('deletes after the confirmation and goes back to the service, which gets the notice', async () => {
    const { fake, app } = await edit();
    const box = await confirm('GET /push-api/health');
    expect(box.textContent).toContain('во всех окружениях');
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe(SERVICE_PATH); });
    expect(fake.calls.removes).toEqual([HTTP.id]);
    expect(takeNotice(DEMO_COMPANY_ID, { kind: 'service', id: FAKE_SERVICE.id })).toBe('Проверка GET /push-api/health удалена');
  });

  it('opened from G1 it goes back there, with the notice for G1; a check of another kind is named by its kind', async () => {
    const { app } = await edit({}, PG.id, ALL_CHECKS_PATH);
    await confirm('Postgres');
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe(ALL_CHECKS_PATH); });
    expect(takeNotice(DEMO_COMPANY_ID, { kind: 'checks' })).toBe('Проверка Postgres удалена');
    expect(takeNotice(DEMO_COMPANY_ID, { kind: 'service', id: FAKE_SERVICE.id })).toBeNull();
  });

  it('an unknown outcome stays on the form and says it may be deleted; deleted already (404) is done', async () => {
    const errors = [new ApiError({ code: 'internal', status: 500, message: 'x' })];
    const { fake, app } = await edit({ fail: (c) => (c === 'remove' ? (errors.shift() ?? null) : null) });
    const box = await confirm('GET /push-api/health');
    expect((await within(box).findByRole('alert')).textContent).toContain('могла уже удалиться');
    expect(app.app.router.state.location.pathname).toBe('/probe');
    // the first attempt went through: the repeat finds nothing
    await fake.remove(HTTP.id);
    fireEvent.click(within(box).getByRole('button', { name: 'Удалить проверку' }));
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe(SERVICE_PATH); });
    expect(fake.calls.removes).toEqual([HTTP.id, HTTP.id, HTTP.id]);
  });

  it('no right: said in the dialog, the form stays', async () => {
    const { app } = await edit({ fail: (c) => (c === 'remove' ? new ApiError({ code: 'env_scope_denied', status: 403, message: 'x' }) : null) });
    const box = await confirm('GET /push-api/health');
    expect((await within(box).findByRole('alert')).textContent).toContain('нет права');
    expect(app.app.router.state.location.pathname).toBe('/probe');
  });

  it('a viewer gets no form at all, so no delete', async () => {
    const fake = createFakeCheckFormSource();
    await renderProbe(<CheckFormView source={fake} serviceId={FAKE_SERVICE.id} mode={{ kind: 'edit', checkId: HTTP.id }} now={CLOCK} />, { role: 'viewer' });
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByRole('button', { name: 'Удалить проверку' })).toBeNull();
    expect(fake.calls.removes).toEqual([]);
  });
});

describe('G1 says what K1 deleted', () => {
  it('the notice left for G1 shows in its status line once', async () => {
    leaveNotice(DEMO_COMPANY_ID, { kind: 'checks' }, 'Проверка GET /health удалена');
    await renderProbe(<AllChecksView source={createFakeAllChecksSource({ checks: sampleListedChecks() })} />, OWNER);
    await screen.findByRole('table');
    expect(screen.getByText('Проверка GET /health удалена').getAttribute('role')).toBe('status');
    expect(takeNotice(DEMO_COMPANY_ID, { kind: 'checks' })).toBeNull();
  });
});
