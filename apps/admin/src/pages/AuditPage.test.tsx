import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeAdminApi, FAKE_ORG } from '../api/fake';
import { open, signIn } from '../testing';

afterEach(() => {
  cleanup();
});

it('reads operator activity by cursor, shows company names and ignores snapshots', async () => {
  const api = createFakeAdminApi();
  const entry = {
    id: FAKE_ORG.scanner, operator_name: 'Support', action: 'admin.flags.set', at: '2026-12-24T09:00:00Z',
    org_id: FAKE_ORG.company, name: 'Example Workspace', object_type: 'abuse_flag', object_id: 'check_burst', diff: 'hidden snapshot',
  };
  const spy = vi.spyOn(api, 'audit')
    .mockResolvedValueOnce({ items: [entry], next_cursor: entry.id })
    .mockResolvedValueOnce({ items: [{ ...entry, id: FAKE_ORG.company, action: 'admin.flags.clear' }], next_cursor: null });
  await signIn(api);
  open('Аудит админов');
  expect(await screen.findByText('Support')).toBeTruthy();
  expect(screen.getByText('Example Workspace')).toBeTruthy();
  expect(screen.queryByText('hidden snapshot')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Показать ещё' }));
  expect(await screen.findByText('admin.flags.clear')).toBeTruthy();
  expect(screen.getByText('admin.flags.set')).toBeTruthy();
  expect(spy.mock.calls[1]?.[1].cursor).toBe(entry.id);
  expect(screen.queryByRole('button', { name: 'Показать ещё' })).toBeNull();
});
