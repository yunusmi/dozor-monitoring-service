import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeAdminApi } from '../api/fake';
import { open, signIn } from '../testing';

afterEach(() => {
  cleanup();
});

// T-198 has no routes for these sections: each shows its title and a quiet "not connected yet", and asks the server nothing.
const SECTIONS: readonly [string, RegExp][] = [
  ['Регионы и пробы', /не отдаёт регионы и пробы/],
  ['Объявления', /не отдаёт объявления/],
  ['Аудит админов', /не отдаёт этот журнал/],
];

describe('sections without routes', () => {
  for (const [section, text] of SECTIONS) {
    it(`${section}: "not connected yet", no request, no invented data`, async () => {
      const api = createFakeAdminApi();
      const spies = [vi.spyOn(api, 'health'), vi.spyOn(api, 'companies'), vi.spyOn(api, 'signups'), vi.spyOn(api, 'abuseFlags'), vi.spyOn(api, 'setFlag'), vi.spyOn(api, 'clearFlag')];
      await signIn(api);
      await screen.findByText('PadelApp');
      for (const spy of spies) spy.mockClear();
      open(section);
      expect(screen.getByRole('heading', { name: section, level: 1 })).toBeTruthy();
      expect(screen.getByRole('heading', { name: 'Раздел ещё не подключён' })).toBeTruthy();
      expect(screen.getByText(text)).toBeTruthy();
      expect(screen.queryByRole('table')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    });
  }
});
