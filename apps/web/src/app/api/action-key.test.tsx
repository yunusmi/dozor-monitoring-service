import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ReactNode } from 'react';
import { createFakeBootstrap } from '../session/fake';
import { createApp } from '../boot';
import { AppServicesContext } from '../services';
import { fixtureLoaders } from '../test/helpers';
import { useActionKey } from './action-key';
import { ApiError, NetworkError, TimeoutError } from './errors';
import { keyIsSettled as keyIsSettledOfPublic } from '../public';

afterEach(cleanup);

async function wrapper() {
  const app = await createApp({
    loaders: fixtureLoaders, strict: true, apiBase: '/api/v1', csrf: { strategy: 'none' }, timeZonePolicy: 'profile-first',
    companiesPath: '/x', bootstrap: createFakeBootstrap(), wsUrl: null, createChannel: undefined,
  });
  return ({ children }: { children: ReactNode }) => <AppServicesContext value={app.services}>{children}</AppServicesContext>;
}

// I11: one user ACTION keeps one key across retries; only a finished action gets a new one.
describe('useActionKey', () => {
  it('the same key for every attempt until the action is settled, then a new one', async () => {
    const { result } = renderHook(() => useActionKey(), { wrapper: await wrapper() });
    const first = result.current.key();
    expect(result.current.key()).toBe(first);
    // the user presses the button again after a timeout: the outcome of the first attempt is unknown, the key stays
    result.current.settle(new NetworkError(new Error('lost'), true));
    expect(result.current.key()).toBe(first);
    result.current.settle(new ApiError({ code: 'internal', status: 500, message: 'm' }));
    expect(result.current.key()).toBe(first);
    result.current.settle(new ApiError({ code: 'invalid_response', status: 201, message: 'unreadable', mayHaveBeenApplied: true }));
    expect(result.current.key()).toBe(first);
    result.current.settle(new ApiError({ code: 'idempotency_in_progress', status: 409, message: 'm' }));
    expect(result.current.key()).toBe(first);
    // the action finished: success or a definite refusal
    result.current.settle();
    const second = result.current.key();
    expect(second).not.toBe(first);
    result.current.settle(new ApiError({ code: 'validation_failed', status: 422, message: 'm' }));
    expect(result.current.key()).not.toBe(second);
  });

  it('two actions on one page do not share a key', async () => {
    const w = await wrapper();
    const a = renderHook(() => useActionKey(), { wrapper: w });
    const b = renderHook(() => useActionKey(), { wrapper: w });
    expect(a.result.current.key()).not.toBe(b.result.current.key());
  });

  it('the generated key is one the contract accepts', async () => {
    const { result } = renderHook(() => useActionKey(), { wrapper: await wrapper() });
    const { isValidIdempotencyKey } = await import('./contracts');
    expect(isValidIdempotencyKey(result.current.key())).toBe(true);
  });
});

// Features decide "unknown outcome" by the same rule as the key (T-142): app/public exports it.
describe('keyIsSettled through app/public', () => {
  it('is settled only after success or a definite 4xx refusal; unknown outcomes keep the key', () => {
    const settled = keyIsSettledOfPublic;
    expect(settled()).toBe(true);
    expect(settled(new ApiError({ code: 'validation_failed', status: 422, message: 'm' }))).toBe(true);
    expect(settled(new ApiError({ code: 'conflict', status: 409, message: 'm' }))).toBe(true);
    expect(settled(new ApiError({ code: 'idempotency_in_progress', status: 409, message: 'm' }))).toBe(false);
    expect(settled(new ApiError({ code: 'internal', status: 500, message: 'm' }))).toBe(false);
    expect(settled(new ApiError({ code: 'unknown_code', status: 408, message: 'm' }))).toBe(false);
    expect(settled(new ApiError({ code: 'invalid_response', status: 201, message: 'unreadable', mayHaveBeenApplied: true }))).toBe(false);
    expect(settled(new NetworkError(new Error('lost'), true))).toBe(false);
    expect(settled(new TimeoutError(1000, true))).toBe(false);
  });
});
