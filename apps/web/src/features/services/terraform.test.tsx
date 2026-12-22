// T-402 (Q-124): a service with managed_by = "terraform" says so on S3 and asks before an edit is saved; it never refuses the save.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeServicesSource, FAKE_ENVS, sampleServices, type FakeOptions } from './fake';
import { renderServices, type Member } from './harness.test-utils';
import type { ServiceRow } from './source';
import { isTerraform } from './Terraform';

afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
});

const PROD = FAKE_ENVS[0] ?? { id: '', key: '' };
const OWNER: Member = { role: 'owner' };
const ROWS = sampleServices();
const GATEWAY = ROWS.find((r) => r.name === 'gateway');
if (GATEWAY === undefined) throw new Error('fixture');
const marked = (managedBy: string | null): ServiceRow[] => ROWS.map((r) => (r.id === GATEWAY.id ? { ...r, managed_by: managedBy } : r));
const TF = marked('terraform');

const NOTE = 'Сервис управляется Terraform: изменения из панели могут перезаписаться при следующем применении конфигурации.';
const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };
const question = () => screen.findByRole('alertdialog', { name: 'Сервис управляется Terraform' });

async function openGateway(rows: readonly ServiceRow[], member: Member = OWNER, options: FakeOptions = {}) {
  const source = createFakeServicesSource(rows, options);
  await renderServices(source, member, `/probe/${GATEWAY?.id ?? ''}`);
  await screen.findByRole('heading', { name: /gateway/, level: 1 });
  return source;
}

describe('isTerraform', () => {
  it('only the exact mark of the contract counts', () => {
    expect(isTerraform('terraform')).toBe(true);
    for (const other of [null, undefined, '', 'Terraform', ' terraform', 'terraform ', 'pulumi']) expect(isTerraform(other)).toBe(false);
  });
});

describe('S3: the note', () => {
  it('a Terraform service shows the note under its heading, to a viewer too', async () => {
    await openGateway(TF);
    const note = screen.getByRole('note');
    expect(note.textContent).toBe(NOTE);
    // quiet and grey: the text class of the screen, no banner, no accent
    expect(note.className).toBe('svc-quiet');
    cleanup();
    await openGateway(TF, { role: 'viewer' });
    expect(screen.getByRole('note').textContent).toBe(NOTE);
  });

  it('a service without the mark, or with a mark that is not Terraform, shows no note', async () => {
    await openGateway(marked(null));
    expect(screen.queryByText(/Terraform/)).toBeNull();
    cleanup();
    await openGateway(marked('pulumi'));
    expect(screen.queryByText(/Terraform/)).toBeNull();
  });

  it('in English', async () => {
    await openGateway(TF, { role: 'owner', locale: 'en' });
    expect(screen.getByRole('note').textContent).toBe('The service is managed by Terraform: the next apply of the configuration may overwrite changes made here.');
  });
});

describe('S3: editing a Terraform service asks first', () => {
  async function openEdit(rows: readonly ServiceRow[], options: FakeOptions = {}) {
    const source = await openGateway(rows, OWNER, options);
    fireEvent.click(screen.getByRole('button', { name: 'Изменить' }));
    const box = await screen.findByRole('dialog', { name: 'Изменить сервис' });
    await waitFor(() => { expect(source.calls.list.length).toBeGreaterThan(0); });
    return { source, box, name: within(box).getByRole<HTMLInputElement>('textbox', { name: /Название/ }), save: within(box).getByRole('button', { name: 'Сохранить' }) };
  }

  it('Save asks, starting on Cancel; Cancel sends nothing and keeps the form as typed', async () => {
    const { source, box, name, save } = await openEdit(TF);
    expect(box.textContent).toContain('изменение может перезаписаться');
    type(name, 'edge-gateway');
    save.focus();
    fireEvent.click(save);
    const ask = await question();
    expect(ask.textContent).toContain('Следующее применение конфигурации Terraform может перезаписать это изменение');
    expect(document.activeElement).toBe(within(ask).getByRole('button', { name: 'Отмена' }));
    expect(source.calls.updates).toEqual([]);
    fireEvent.click(within(ask).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(source.calls.updates).toEqual([]);
    expect(name.value).toBe('edge-gateway');
    expect(screen.getByRole('dialog', { name: 'Изменить сервис' })).toBeTruthy();
    expect(document.activeElement).toBe(save);
    // not agreed yet: the next Save asks again
    fireEvent.click(save);
    await question();
  });

  it('Escape is Cancel', async () => {
    const { source, name, save } = await openEdit(TF);
    type(name, 'edge-gateway');
    fireEvent.click(save);
    const ask = await question();
    fireEvent.keyDown(ask, { key: 'Escape' });
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(source.calls.updates).toEqual([]);
    expect(screen.getByRole('dialog', { name: 'Изменить сервис' })).toBeTruthy();
  });

  it('"Save anyway" saves exactly what was typed, and the mark stays', async () => {
    const { source, name, save } = await openEdit(TF);
    type(name, 'edge-gateway');
    fireEvent.click(save);
    fireEvent.click(within(await question()).getByRole('button', { name: 'Всё равно сохранить' }));
    await screen.findByText('Сервис «edge-gateway» сохранён');
    // PATCH carries no managed_by: the panel never takes the mark away
    expect(source.calls.updates).toEqual([{ id: GATEWAY.id, request: { name: 'edge-gateway', owner_team: 'Backend' } }]);
    expect(source.rows().find((r) => r.id === GATEWAY.id)?.managed_by).toBe('terraform');
    expect(screen.getByRole('note').textContent).toBe(NOTE);
  });

  it('once agreed, the repeat after an unknown outcome is not asked again', async () => {
    const errors: Error[] = [new ApiError({ code: 'unavailable', status: 503, message: 'down' })];
    const { source, box, name, save } = await openEdit(TF, { fail: (c) => (c === 'update' ? (errors.shift() ?? null) : null) });
    type(name, 'edge-gateway');
    fireEvent.click(save);
    fireEvent.click(within(await question()).getByRole('button', { name: 'Всё равно сохранить' }));
    expect(await within(box).findByText('Результат неизвестен')).toBeTruthy();
    fireEvent.click(save);
    await screen.findByText('Сервис «edge-gateway» сохранён');
    expect(source.calls.updates).toHaveLength(2);
  });

  it('a form with an error is not asked about: the error comes first, and nothing is sent', async () => {
    const { source, box, name, save } = await openEdit(TF);
    type(name, 'auth');
    fireEvent.click(save);
    expect(await within(box).findByText('Сервис с таким названием уже есть')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(source.calls.updates).toEqual([]);
  });

  it('a service without the mark saves at once, without a question or a note', async () => {
    const { source, box, name, save } = await openEdit(marked(null));
    expect(box.textContent).not.toContain('Terraform');
    type(name, 'edge-gateway');
    fireEvent.click(save);
    await screen.findByText('Сервис «edge-gateway» сохранён');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(source.calls.updates).toHaveLength(1);
  });
});

describe('S3: the address of a Terraform service asks first', () => {
  async function openAddress(rows: readonly ServiceRow[]) {
    const source = await openGateway(rows);
    fireEvent.click(screen.getByRole('button', { name: /^(Изменить адрес|Задать адрес)$/ }));
    const box = await screen.findByRole('dialog', { name: /^Адрес сервиса/ });
    const field = within(box).getByRole<HTMLInputElement>('textbox', { name: `Адрес в окружении ${PROD.key}` });
    return { source, box, field, save: within(box).getByRole('button', { name: 'Сохранить' }) };
  }

  it('Cancel sends nothing; "Save anyway" sends the PUT', async () => {
    const { source, field, save } = await openAddress(TF);
    type(field, 'https://api.padelapp.club');
    fireEvent.click(save);
    fireEvent.click(within(await question()).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(source.calls.setEnvs).toEqual([]);
    expect(field.value).toBe('https://api.padelapp.club');
    fireEvent.click(save);
    fireEvent.click(within(await question()).getByRole('button', { name: 'Всё равно сохранить' }));
    await screen.findByText(`Адрес в окружении ${PROD.key} сохранён`);
    expect(source.calls.setEnvs).toEqual([{ id: GATEWAY.id, envId: PROD.id, request: { base_url: 'https://api.padelapp.club', enabled: true } }]);
  });

  it('an address that is wrong is said at the field first, without a question', async () => {
    const { source, box, field, save } = await openAddress(TF);
    type(field, 'http://gateway.padelapp.club');
    fireEvent.click(save);
    expect(box.textContent).toContain('Нужен https://');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(source.calls.setEnvs).toEqual([]);
  });

  it('a service without the mark saves the address at once', async () => {
    const { source, field, save } = await openAddress(marked(null));
    type(field, 'https://api.padelapp.club');
    fireEvent.click(save);
    await screen.findByText(`Адрес в окружении ${PROD.key} сохранён`);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(source.calls.setEnvs).toHaveLength(1);
  });
});

describe('S3: deleting a check of a Terraform service', () => {
  async function openDelete(rows: readonly ServiceRow[]) {
    await openGateway(rows);
    const table = await screen.findByRole('table', { name: 'Эндпоинты' });
    fireEvent.click(within(table).getByRole('button', { name: 'Действия с проверкой GET /push-api/health' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Удалить' }));
    return screen.findByRole('alertdialog', { name: 'Удалить проверку GET /push-api/health?' });
  }

  it('says the next apply may bring it back; without the mark it does not', async () => {
    expect((await openDelete(TF)).textContent).toContain('если проверка описана в его конфигурации, при следующем применении она может появиться снова');
    cleanup();
    expect((await openDelete(marked(null))).textContent).not.toContain('Terraform');
  });
});
