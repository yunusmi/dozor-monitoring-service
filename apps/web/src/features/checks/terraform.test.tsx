// T-402 (Q-124): K1 of a check of a Terraform service says so and asks before the change is saved; a new check is only told.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { CheckFormView, type FormMode } from './CheckFormPage';
import { parseServiceInfo } from './contract';
import { createFakeCheckFormSource, FAKE_CHECKS, FAKE_SERVICE, type FakeOptions } from './fake';

const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };
const CLOCK = (): number => Date.UTC(2026, 11, 4, 12);
const HTTP = FAKE_CHECKS[0]!;
const TF = { ...FAKE_SERVICE, managedBy: 'terraform' };
const EDIT: FormMode = { kind: 'edit', checkId: HTTP.id };

const NOTE_EDIT = 'Сервис управляется Terraform: изменения этой проверки могут перезаписаться при следующем применении конфигурации.';
const NOTE_NEW = 'Сервис управляется Terraform. Проверка, созданная здесь, не попадёт в его конфигурацию.';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

async function mount(options: FakeOptions, mode?: FormMode, role: RoleOptions = OWNER, embedded = false) {
  const fake = createFakeCheckFormSource(options);
  const app = await renderProbe(
    <CheckFormView source={fake} serviceId={FAKE_SERVICE.id} now={CLOCK} embedded={embedded} {...(mode === undefined ? {} : { mode })} />,
    role,
  );
  return { fake, app };
}

const saveEdit = () => screen.getByRole<HTMLButtonElement>('button', { name: /Сохранить изменения|Save changes/ });
const question = () => screen.findByRole('alertdialog', { name: /Сервис управляется Terraform|The service is managed by Terraform/ });

/** A change that needs no new test (how loud): the save opens at once. */
async function changeSeverity(): Promise<void> {
  fireEvent.change(await screen.findByLabelText('Важность при сбое'), { target: { value: 'warning' } });
  await waitFor(() => { expect(saveEdit().disabled).toBe(false); });
}

describe('the service of the form carries its mark', () => {
  it('parseServiceInfo reads managed_by as sent', () => {
    const raw = { id: FAKE_SERVICE.id, name: 'gateway', type: 'http', owner_team: null, managed_by: 'terraform', envs: [], deps: [], created_at: '2026-12-01T00:00:00.000Z' };
    expect(parseServiceInfo(raw)?.managedBy).toBe('terraform');
    expect(parseServiceInfo({ ...raw, managed_by: null })?.managedBy).toBeNull();
    // the client schema is open: a mark of a newer server is kept as it is (and is not called Terraform by the form)
    expect(parseServiceInfo({ ...raw, managed_by: 'pulumi' })?.managedBy).toBe('pulumi');
  });
});

describe('K1: a saved check of a Terraform service', () => {
  it('shows the note, quiet', async () => {
    await mount({ service: TF }, EDIT);
    const note = await screen.findByText(NOTE_EDIT);
    expect(note.getAttribute('role')).toBe('note');
    expect(note.className).toBe('chk-quiet');
  });

  it('Save asks, starting on Cancel; Cancel sends nothing and the form stays', async () => {
    const { fake, app } = await mount({ service: TF }, EDIT);
    await changeSeverity();
    fireEvent.click(saveEdit());
    const ask = await question();
    expect(ask.textContent).toContain('может перезаписать это изменение');
    expect(document.activeElement).toBe(within(ask).getByRole('button', { name: 'Отмена' }));
    fireEvent.click(within(ask).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(fake.calls.updates).toEqual([]);
    expect(screen.getByLabelText<HTMLSelectElement>('Важность при сбое').value).toBe('warning');
    expect(app.app.router.state.location.pathname).not.toBe(`/services/${FAKE_SERVICE.id}`);
    expect(saveEdit().disabled).toBe(false);
  });

  it('"Save anyway" sends the PATCH and goes back to the service', async () => {
    const { fake, app } = await mount({ service: TF }, EDIT);
    await changeSeverity();
    fireEvent.click(saveEdit());
    fireEvent.click(within(await question()).getByRole('button', { name: 'Всё равно сохранить' }));
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(1); });
    expect(fake.calls.updates[0]).toMatchObject({ id: HTTP.id, body: { kind: 'http', severity: 'warning' } });
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe(`/services/${FAKE_SERVICE.id}`); });
  });

  it('once agreed, the repeat after an unknown outcome is not asked again', async () => {
    let calls = 0;
    const { fake } = await mount({ service: TF, fail: (c) => (c === 'update' && ++calls === 1 ? new ApiError({ code: 'unknown_code', status: 503, message: 'down' }) : null) }, EDIT);
    await changeSeverity();
    fireEvent.click(saveEdit());
    fireEvent.click(within(await question()).getByRole('button', { name: 'Всё равно сохранить' }));
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(1); });
    await waitFor(() => { expect(saveEdit().disabled).toBe(false); });
    fireEvent.click(saveEdit());
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(2); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(fake.calls.updates[1]!.body).toEqual(fake.calls.updates[0]!.body);
  });

  it('the delete of the check says the next apply may bring it back', async () => {
    await mount({ service: TF }, EDIT);
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить проверку' }));
    const box = await screen.findByRole('alertdialog', { name: /^Удалить проверку/ });
    expect(box.textContent).toContain('при следующем применении она может появиться снова');
  });

  it('in English', async () => {
    await mount({ service: TF }, EDIT, { ...OWNER, locale: 'en' });
    expect(await screen.findByText('The service is managed by Terraform: the next apply of the configuration may overwrite changes to this check.')).toBeTruthy();
    fireEvent.change(await screen.findByLabelText('Severity on failure'), { target: { value: 'warning' } });
    await waitFor(() => { expect(saveEdit().disabled).toBe(false); });
    fireEvent.click(saveEdit());
    const ask = await question();
    expect(within(ask).getByRole('button', { name: 'Save anyway' })).toBeTruthy();
  });
});

describe('K1: a saved check of a service without the mark', () => {
  it.each([null, 'pulumi'])('managed_by %s: no note, and Save saves at once', async (managedBy) => {
    const { fake } = await mount({ service: { ...FAKE_SERVICE, managedBy } }, EDIT);
    await changeSeverity();
    expect(screen.queryByText(/Terraform/)).toBeNull();
    fireEvent.click(saveEdit());
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(1); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

describe('S4: a new check of a Terraform service', () => {
  it('is told it stays out of the configuration, and is saved without a question', async () => {
    const { fake } = await mount({ service: TF });
    expect(await screen.findByText(NOTE_NEW)).toBeTruthy();
    fireEvent.change(await screen.findByLabelText('Путь от базового URL'), { target: { value: '/push-api/health' } });
    fireEvent.click(screen.getByRole('button', { name: /^(Проверить|Повторить)$/ }));
    await screen.findByText('Проверка прошла');
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Сохранить проверку' });
    await waitFor(() => { expect(save.disabled).toBe(false); });
    fireEvent.click(save);
    await waitFor(() => { expect(fake.calls.creates).toHaveLength(1); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('embedded in /checks/new the note is there too', async () => {
    await mount({ service: TF }, undefined, OWNER, true);
    expect(await screen.findByText(NOTE_NEW)).toBeTruthy();
  });
});
