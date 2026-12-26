// Helpers of the tests (not imported by the app).
import { fireEvent, render, screen } from '@testing-library/react';
import { App } from './App';
import { AdminApiError, type AdminApi, type AdminApiErrorCode } from './api/types';

export const KEY = `dz_op_${'A'.repeat(43)}`;

/** Renders the panel, signs in with a well-formed key and waits for the shell. */
export async function signIn(api: AdminApi, key = KEY): Promise<void> {
  render(<App api={api} />);
  fireEvent.change(screen.getByLabelText('Ключ оператора'), { target: { value: key } });
  fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
  await screen.findByRole('navigation', { name: 'Разделы оператора' });
}

export function open(section: string): void {
  fireEvent.click(screen.getByRole('button', { name: section }));
}

/** An API whose every call fails with `code`, with some methods replaced. */
export function failing(code: AdminApiErrorCode, extra: Partial<AdminApi> = {}): AdminApi {
  const fail = (): Promise<never> => Promise.reject(new AdminApiError(code));
  return { health: fail, limits: fail, regions: fail, companies: fail, audit: fail, signups: fail, abuseFlags: fail, setFlag: fail, clearFlag: fail, ...extra };
}
