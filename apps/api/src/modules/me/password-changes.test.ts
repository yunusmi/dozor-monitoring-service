// The limit of successful /me password changes (T-448): the windows themselves and their settings. The route (refusal before the work,
// nothing written and no password try taken when a window is spent at the count, the letter of every change) is me.integration.ts.
// The settings (AUTH_PASSWORD_CHANGES_* of auth/settings.ts) are tested here on purpose: this route is their only reader, and the
// tests of a limit and of the variables that set it stay together (T-450 kept them here).
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/errors.ts';
import type { AddressedRequest } from '../../app/rate-limit.ts';
import { HOUR_MS } from '../auth/mail-gate.ts';
import { authSettingsFromEnv, AuthSettingsError, PASSWORD_CHANGE_LIMITS, PASSWORD_CHANGE_LIMITS_DEVELOPMENT } from '../auth/settings.ts';
import { PASSWORD_CHANGE_OVERFLOW_FACTOR, PasswordChangeWindows } from './me.controller.ts';

/** A request as Express hands it over: `ip` (the client behind TRUSTED_PROXIES) beside the socket address of the proxy. */
const client = (ip: string): AddressedRequest => {
  const request = { ip, socket: { remoteAddress: '10.0.0.1' } };
  return request;
};
const A = '0190a000-0000-7000-8000-00000000000a';
const B = '0190a000-0000-7000-8000-00000000000b';

/** The refusal of a call, or null when it went through. */
function refusal(fn: () => void): ApiError | null {
  try {
    fn();
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  return null;
}

describe('PasswordChangeWindows (T-448)', () => {
  it('counts successful changes per account: the next one beyond the window is refused before any work, with Retry-After', () => {
    const windows = new PasswordChangeWindows({ perAccountPerHour: 2, perClientPerHour: 100 });
    for (let i = 0; i < 2; i += 1) {
      expect(refusal(() => windows.assertOpen(A, client('192.0.2.1'), 0))).toBeNull();
      expect(refusal(() => windows.count(A, client('192.0.2.1'), 0))).toBeNull();
    }
    const refused = refusal(() => windows.assertOpen(A, client('192.0.2.1'), 1_000));
    expect(refused?.code).toBe('rate_limited');
    expect(refused?.status).toBe(429);
    expect(refused?.headers).toEqual({ 'retry-after': String(HOUR_MS / 1000 - 1) });
    // Another client does not reopen the window of the account; another account is not touched.
    expect(refusal(() => windows.assertOpen(A, client('198.51.100.1'), 1_000))?.code).toBe('rate_limited');
    expect(refusal(() => windows.assertOpen(B, client('192.0.2.1'), 1_000))).toBeNull();
  });

  it('assertOpen counts nothing: any number of looks (wrong passwords included) leaves the whole window', () => {
    const windows = new PasswordChangeWindows({ perAccountPerHour: 2, perClientPerHour: 2 });
    for (let i = 0; i < 50; i += 1) windows.assertOpen(A, client('192.0.2.1'), 0);
    expect(refusal(() => windows.count(A, client('192.0.2.1'), 0))).toBeNull();
    expect(refusal(() => windows.count(A, client('192.0.2.1'), 0))).toBeNull();
    expect(refusal(() => windows.count(A, client('192.0.2.1'), 0))?.code).toBe('rate_limited');
  });

  it('counts per client address across accounts, IPv6 by its /64', () => {
    const windows = new PasswordChangeWindows({ perAccountPerHour: 100, perClientPerHour: 3 });
    windows.count(A, client('2001:db8:1:1::1'), 0);
    windows.count(B, client('2001:db8:1:1::2'), 0);
    windows.count('0190a000-0000-7000-8000-00000000000c', client('2001:db8:1:1:ffff::9'), 0);
    // A fourth account from the same /64 is refused before its work; a neighbouring /64 is a client of its own.
    expect(refusal(() => windows.assertOpen('0190a000-0000-7000-8000-00000000000d', client('2001:db8:1:1::77'), 0))?.code).toBe('rate_limited');
    expect(refusal(() => windows.assertOpen('0190a000-0000-7000-8000-00000000000d', client('2001:db8:1:2::1'), 0))).toBeNull();
  });

  it('a change refused at the end by the client window counts nothing for the account', () => {
    const windows = new PasswordChangeWindows({ perAccountPerHour: 2, perClientPerHour: 1 });
    windows.count(B, client('192.0.2.1'), 0);
    expect(refusal(() => windows.count(A, client('192.0.2.1'), 0))?.code).toBe('rate_limited');
    // A still has both of its changes from another client.
    expect(refusal(() => windows.count(A, client('192.0.2.2'), 0))).toBeNull();
    expect(refusal(() => windows.count(A, client('192.0.2.3'), 0))).toBeNull();
    expect(refusal(() => windows.count(A, client('192.0.2.4'), 0))?.code).toBe('rate_limited');
  });

  it('requests that all passed assertOpen cannot together go past the window: count refuses the extra ones', () => {
    const windows = new PasswordChangeWindows({ perAccountPerHour: 2, perClientPerHour: 100 });
    const racing = Array.from({ length: 6 }, (_, i) => client(`192.0.2.${i + 1}`));
    for (const request of racing) windows.assertOpen(A, request, 0);
    const outcomes = racing.map((request) => refusal(() => windows.count(A, request, 0)) === null);
    expect(outcomes).toEqual([true, true, false, false, false, false]);
  });

  it('the window ends after an hour, exactly at the boundary', () => {
    const windows = new PasswordChangeWindows({ perAccountPerHour: 1, perClientPerHour: 100 });
    windows.count(A, client('192.0.2.1'), 5_000);
    expect(refusal(() => windows.assertOpen(A, client('192.0.2.1'), 5_000 + HOUR_MS - 1))?.headers).toEqual({ 'retry-after': '1' });
    expect(refusal(() => windows.assertOpen(A, client('192.0.2.1'), 5_000 + HOUR_MS))).toBeNull();
    expect(refusal(() => windows.count(A, client('192.0.2.1'), 5_000 + HOUR_MS))).toBeNull();
  });

  it('a full client table never resets a live window: new clients share an overflow window instead', () => {
    const windows = new PasswordChangeWindows({ perAccountPerHour: 100, perClientPerHour: 1 }, 3);
    windows.count(A, client('192.0.2.1'), 0);
    for (const ip of ['192.0.2.2', '192.0.2.3']) windows.count(B, client(ip), 0);
    // The table (3 keys) is full; flooding it with new clients does not evict 192.0.2.1.
    const newcomers = Array.from({ length: PASSWORD_CHANGE_OVERFLOW_FACTOR + 5 }, (_, i) => refusal(() => windows.count(`acc-${i}`, client(`198.51.100.${i + 1}`), 1)) === null);
    expect(newcomers.filter(Boolean)).toHaveLength(PASSWORD_CHANGE_OVERFLOW_FACTOR);
    expect(refusal(() => windows.assertOpen('acc-x', client('192.0.2.1'), 2))?.code).toBe('rate_limited');
  });

  it('refuses limits that are not positive whole numbers (NaN, zero, fractions) instead of failing open', () => {
    for (const bad of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => new PasswordChangeWindows({ perAccountPerHour: bad, perClientPerHour: 5 })).toThrow(RangeError);
      expect(() => new PasswordChangeWindows({ perAccountPerHour: 5, perClientPerHour: bad })).toThrow(RangeError);
    }
  });
});

describe('settings of the password change limit (T-448)', () => {
  it('strict defaults outside development and test; larger ones only for NODE_ENV exactly development or test', () => {
    expect(PASSWORD_CHANGE_LIMITS).toEqual({ perAccountPerHour: 5, perClientPerHour: 20 });
    expect(authSettingsFromEnv({}).passwordChanges).toEqual(PASSWORD_CHANGE_LIMITS);
    expect(authSettingsFromEnv({ NODE_ENV: 'production' }).passwordChanges).toEqual(PASSWORD_CHANGE_LIMITS);
    expect(authSettingsFromEnv({ NODE_ENV: 'Development' }).passwordChanges).toEqual(PASSWORD_CHANGE_LIMITS);
    expect(authSettingsFromEnv({ NODE_ENV: 'testing' }).passwordChanges).toEqual(PASSWORD_CHANGE_LIMITS);
    expect(authSettingsFromEnv({ NODE_ENV: 'development' }).passwordChanges).toEqual(PASSWORD_CHANGE_LIMITS_DEVELOPMENT);
    expect(authSettingsFromEnv({ NODE_ENV: 'test' }).passwordChanges).toEqual(PASSWORD_CHANGE_LIMITS_DEVELOPMENT);
  });

  it('the variables win in every mode; an empty one is the default', () => {
    const env = { AUTH_PASSWORD_CHANGES_PER_ACCOUNT_PER_HOUR: ' 3 ', AUTH_PASSWORD_CHANGES_PER_CLIENT_PER_HOUR: '7' };
    expect(authSettingsFromEnv({ ...env, NODE_ENV: 'production' }).passwordChanges).toEqual({ perAccountPerHour: 3, perClientPerHour: 7 });
    expect(authSettingsFromEnv({ ...env, NODE_ENV: 'development' }).passwordChanges).toEqual({ perAccountPerHour: 3, perClientPerHour: 7 });
    expect(authSettingsFromEnv({ AUTH_PASSWORD_CHANGES_PER_ACCOUNT_PER_HOUR: '' }).passwordChanges.perAccountPerHour).toBe(5);
  });

  it('malformed values stop the start naming the variable, never the value', () => {
    for (const name of ['AUTH_PASSWORD_CHANGES_PER_ACCOUNT_PER_HOUR', 'AUTH_PASSWORD_CHANGES_PER_CLIENT_PER_HOUR']) {
      for (const value of ['0', '-1', '1.5', 'NaN', 'abc', '1e3', '1000001', '99999999999']) {
        let thrown: unknown = null;
        try {
          authSettingsFromEnv({ [name]: value });
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(AuthSettingsError);
        expect(thrown instanceof Error ? thrown.message : null).toBe(`${name}: not a whole number from 1 to 1000000`);
      }
    }
  });
});
