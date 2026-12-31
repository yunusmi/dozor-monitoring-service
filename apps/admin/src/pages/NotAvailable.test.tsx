import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeAdminApi } from '../api/fake';
import { signIn } from '../testing';

afterEach(() => {
  cleanup();
});

describe('sections without routes', () => {
  it('does not advertise announcements until the operator API has them', async () => {
    await signIn(createFakeAdminApi());
    await screen.findByText('PadelApp');
    expect(screen.queryByRole('button', { name: 'Объявления' })).toBeNull();
    expect(screen.queryByText('Раздел ещё не подключён')).toBeNull();
  });
});
