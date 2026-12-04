import { describe, expect, it } from 'vitest';
import { ApiError, safeNextPath } from '../../app/public';
import {
  fieldErrorFrom,
  isUnknownOutcome,
  formatCountdown,
  mapAuthError,
  mapReadError,
  scorePassword,
  strengthLabelKey,
  validateBackupCode,
  validateConfirmPassword,
  validateEmail,
  validateLoginPassword,
  validateName,
  validateNewPassword,
  validateSixDigitCode,
} from './validation';

const api = (code: ConstructorParameters<typeof ApiError>[0]['code'], status = 400) => new ApiError({ code, status, message: 'x' });

describe('email', () => {
  it('requires a plain address of at most 254 characters', () => {
    expect(validateEmail('')).toBe('errEmailRequired');
    expect(validateEmail('   ')).toBe('errEmailRequired');
    expect(validateEmail('you')).toBe('errEmailInvalid');
    expect(validateEmail('you@company')).toBe('errEmailInvalid');
    expect(validateEmail('a b@c.ru')).toBe('errEmailInvalid');
    expect(validateEmail(`${'a'.repeat(250)}@b.ru`)).toBe('errEmailTooLong');
    expect(validateEmail(' you@company.ru ')).toBeNull();
  });
});

describe('passwords', () => {
  it('a new password is 12..256 characters and not the email', () => {
    expect(validateNewPassword('')).toBe('errPasswordRequired');
    expect(validateNewPassword('a'.repeat(11))).toBe('errPasswordTooShort');
    expect(validateNewPassword('a'.repeat(12))).toBeNull();
    expect(validateNewPassword('a'.repeat(257))).toBe('errPasswordTooLong');
    expect(validateNewPassword('You@Company.ru', ' you@company.ru ')).toBe('errPasswordMatchesEmail');
    expect(validateNewPassword('another-long-pass', 'you@company.ru')).toBeNull();
  });

  it('an existing password is not length-checked (an old account is not locked out by a new rule)', () => {
    expect(validateLoginPassword('')).toBe('errPasswordRequired');
    expect(validateLoginPassword('short')).toBeNull();
    expect(validateLoginPassword('a'.repeat(257))).toBe('errPasswordTooLong');
  });

  it('the confirmation must be filled and equal', () => {
    expect(validateConfirmPassword('abc', '')).toBe('errPasswordRequired');
    expect(validateConfirmPassword('abc', 'abd')).toBe('errPasswordMismatch');
    expect(validateConfirmPassword('abc', 'abc')).toBeNull();
  });

  it('the strength never reaches "fair" while the password is shorter than 12', () => {
    expect(scorePassword('')).toBe(0);
    expect(scorePassword('Aa1!Aa1!Aa1')).toBeLessThanOrEqual(2);
    expect(scorePassword('Correct-Horse-Battery-9')).toBe(4);
    expect(scorePassword('Correct-Horse-Battery-9', 'correct-horse-battery-9')).toBeLessThan(4);
    for (const score of [0, 1, 2, 3, 4]) expect(strengthLabelKey(score)).toMatch(/^strength/);
  });
});

describe('name and codes', () => {
  it('a name is required and at most 120 characters', () => {
    expect(validateName('  ')).toBe('errNameRequired');
    expect(validateName('x'.repeat(121))).toBe('errNameTooLong');
    expect(validateName('Иван Петров')).toBeNull();
  });

  it('the code is exactly six digits', () => {
    expect(validateSixDigitCode('12345')).toBe('errCodeIncomplete');
    expect(validateSixDigitCode('12345a')).toBe('errCodeIncomplete');
    expect(validateSixDigitCode('1234567')).toBe('errCodeIncomplete');
    expect(validateSixDigitCode('123456')).toBeNull();
  });

  it('a backup code is 6..32 characters', () => {
    expect(validateBackupCode(' 12345 ')).toBe('errBackupCodeInvalid');
    expect(validateBackupCode('x'.repeat(33))).toBe('errBackupCodeInvalid');
    expect(validateBackupCode('7KQ2-91XA')).toBeNull();
  });

  it('formats the resend countdown', () => {
    expect(formatCountdown(60)).toBe('1:00');
    expect(formatCountdown(9)).toBe('0:09');
    expect(formatCountdown(-3)).toBe('0:00');
  });
});

describe('server errors', () => {
  it('map to messages and never say whether an email exists', () => {
    expect(mapAuthError(api('invalid_credentials', 401), 'login')).toBe('errInvalidCredentials');
    expect(mapAuthError(api('unauthenticated', 401), 'login')).toBe('errInvalidCredentials');
    expect(mapAuthError(api('invalid_code'), 'mfa')).toBe('errInvalidCode');
    expect(mapAuthError(api('code_expired'), 'verify')).toBe('errCodeExpired');
    expect(mapAuthError(api('account_locked', 423), 'mfa')).toBe('errAccountLocked');
    expect(mapAuthError(api('rate_limited', 429), 'login')).toBe('errRateLimited');
    expect(mapAuthError(api('token_invalid'), 'reset')).toBe('errTokenInvalid');
    expect(mapAuthError(api('token_expired'), 'reset')).toBe('errTokenExpired');
    // an existing address on sign-up and an unknown one on "forgot" give the neutral answers
    expect(mapAuthError(api('email_taken', 409), 'signup')).toBe('errSignupUnavailable');
    expect(mapAuthError(api('not_found', 404), 'forgot')).toBe('errGeneric');
    expect(mapAuthError(api('email_taken', 409), 'login')).toBe('errGeneric');
  });

  it('an OAuth failure is never "wrong password"', () => {
    expect(mapAuthError(api('invalid_credentials', 401), 'oauth')).toBe('errOAuthFailed');
    expect(mapAuthError(api('token_invalid'), 'oauth')).toBe('errOAuthState');
    expect(mapAuthError(api('forbidden', 403), 'oauth')).toBe('errOAuthFailed');
    expect(mapAuthError(new TypeError('x'), 'oauth')).toBe('errUnknownOutcome');
  });

  it('validation_failed with a field maps to that form field', () => {
    const named = (field?: string) => new ApiError({ code: 'validation_failed', status: 400, message: 'x', field });
    expect(fieldErrorFrom(named('email'))).toEqual({ field: 'email', key: 'errEmailInvalid' });
    expect(fieldErrorFrom(named('body.password'))?.field).toBe('password');
    expect(fieldErrorFrom(named('name'))?.field).toBe('name');
    expect(fieldErrorFrom(named())).toBeNull();
    expect(fieldErrorFrom(named('unknown_thing'))).toBeNull();
    expect(fieldErrorFrom(api('internal', 500))).toBeNull();
  });

  it('network, timeout and unknown failures have their own messages', () => {
    const net = new Error('x');
    net.name = 'NetworkError';
    const slow = new Error('x');
    slow.name = 'TimeoutError';
    // an error that is not an ApiError leaves the Idempotency-Key unsettled, so it is an unknown outcome
    expect(mapAuthError(net, 'login')).toBe('errUnknownOutcome');
    expect(mapAuthError(slow, 'login')).toBe('errUnknownOutcome');
    expect(mapAuthError(new TypeError('boom'), 'login')).toBe('errUnknownOutcome');
    expect(mapAuthError(api('internal', 500), 'login')).toBe('errUnknownOutcome');
    expect(mapAuthError(api('forbidden', 403), 'login')).toBe('errGeneric');
  });

  it('a failed read has its own texts: network, timeout, server; a refusal is read by its code (T-160)', () => {
    const net = new Error('x');
    net.name = 'NetworkError';
    const slow = new Error('x');
    slow.name = 'TimeoutError';
    expect(mapReadError(net, 'invite')).toBe('errNetwork');
    expect(mapReadError(slow, 'invite')).toBe('errTimeout');
    expect(mapReadError(api('internal', 500), 'invite')).toBe('errServer');
    expect(mapReadError(api('unavailable', 503), 'invite')).toBe('errServer');
    expect(mapReadError(api('internal', 408), 'invite')).toBe('errServer');
    expect(mapReadError(api('invalid_response', 200), 'invite')).toBe('errServer');
    expect(mapReadError(api('token_invalid', 404), 'invite')).toBe('errTokenInvalid');
    expect(mapReadError(api('token_expired', 410), 'invite')).toBe('errTokenExpired');
    expect(mapReadError(api('rate_limited', 429), 'invite')).toBe('errRateLimited');
    expect(mapReadError(new TypeError('bug'), 'invite')).toBe('errGeneric');
    for (const error of [net, slow, api('internal', 500), new TypeError('bug')]) expect(mapReadError(error, 'invite')).not.toBe('errUnknownOutcome');
  });
});

describe('unknown outcomes', () => {
  it('are a 5xx, a 408, a busy key, an unreadable 2xx and anything marked mayHaveBeenApplied', () => {
    expect(isUnknownOutcome(api('internal', 500))).toBe(true);
    expect(isUnknownOutcome(api('unavailable', 503))).toBe(true);
    expect(isUnknownOutcome(api('internal', 408))).toBe(true);
    expect(isUnknownOutcome(api('idempotency_in_progress', 409))).toBe(true);
    expect(isUnknownOutcome(api('invalid_response', 502))).toBe(true);
    // a 4xx that is not an API answer (a proxy or WAF page) is settled, not "maybe applied"
    expect(isUnknownOutcome(api('invalid_response', 403))).toBe(false);
    expect(isUnknownOutcome(new ApiError({ code: 'invalid_code', status: 400, message: 'x', mayHaveBeenApplied: true }))).toBe(true);
    expect(isUnknownOutcome(Object.assign(new Error('x'), { mayHaveBeenApplied: true }))).toBe(true);
    expect(isUnknownOutcome(api('invalid_code'))).toBe(false);
    expect(isUnknownOutcome(api('conflict', 409))).toBe(false);
    expect(isUnknownOutcome(new Error('x'))).toBe(true);
    expect(isUnknownOutcome(undefined)).toBe(false);
  });

  it('are mapped first, before the 409 and the network branches, with a text that fits the action', () => {
    const lostConflict = new ApiError({ code: 'conflict', status: 409, message: 'x', mayHaveBeenApplied: true });
    expect(mapAuthError(lostConflict, 'signup')).toBe('errUnknownOutcome');
    expect(mapAuthError(api('idempotency_in_progress', 409), 'login')).toBe('errUnknownOutcome');
    expect(mapAuthError(api('internal', 500), 'reset')).toBe('errResetUnknown');
    expect(mapAuthError(api('internal', 500), 'enable')).toBe('errEnableUnknown');
    expect(mapAuthError(api('internal', 500), 'oauth')).toBe('errUnknownOutcome');
    const net = Object.assign(new Error('x'), { name: 'NetworkError', mayHaveBeenApplied: true });
    expect(mapAuthError(net, 'login')).toBe('errUnknownOutcome');
  });
});

describe('safeNextPath (the return address after sign-in)', () => {
  const origin = 'https://app.dozor.test';
  it('keeps a same-origin path with its query and hash', () => {
    expect(safeNextPath('/incidents?env=prod#top', origin)).toBe('/incidents?env=prod#top');
  });
  it('refuses everything that leaves the app', () => {
    for (const bad of ['//evil.test', '/\\evil.test', 'https://evil.test/x', 'javascript:alert(1)', '/.//evil.test', 'incidents', '', null, undefined, 42, '/a\nb']) {
      expect(safeNextPath(bad, origin)).toBeNull();
    }
  });
});
