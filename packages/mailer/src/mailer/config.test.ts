import { describe, expect, it } from 'vitest';
import { testConfig } from '../testing/config.ts';
import { makeTlsMaterial } from '../testing/tls-material.ts';
import { isLoopbackIp, validateConfig, type MailerConfig } from './config.ts';
import { MailerError } from './errors.ts';
import { Secret, secret } from './secret.ts';

function refusedField(config: unknown): string | undefined {
  try {
    validateConfig(config);
  } catch (error) {
    if (error instanceof MailerError) {
      expect(error).toMatchObject({ code: 'invalid_config', outcome: 'permanent', stage: 'config' });
      return error.field;
    }
    throw error;
  }
  return undefined;
}

const base = testConfig(2525);
const withTimeouts = (patch: Record<string, unknown>): unknown => ({ ...base, timeouts: { ...base.timeouts, ...patch } });
const withLimits = (patch: Record<string, unknown>): unknown => ({ ...base, limits: { ...base.limits, ...patch } });

describe('validateConfig', () => {
  it('accepts a complete config and returns a frozen deep copy', () => {
    const input: MailerConfig = testConfig(2525, { auth: { user: 'u', password: secret('p') } });
    const config = validateConfig(input);
    expect(config).toEqual(input);
    expect(config).not.toBe(input);
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.timeouts)).toBe(true);
    expect(Object.isFrozen(config.limits)).toBe(true);
    expect(Object.isFrozen(config.auth)).toBe(true);
  });

  it('is not affected by later changes of the caller object', () => {
    const timeouts = { ...base.timeouts };
    const input = { ...base, timeouts };
    const config = validateConfig(input);
    timeouts.totalTimeoutMs = 1;
    expect(config.timeouts.totalTimeoutMs).toBe(base.timeouts.totalTimeoutMs);
  });

  it.each([
    ['not an object', null, 'config'],
    ['host missing', { ...base, host: undefined }, 'host'],
    ['host with a space', { ...base, host: 'mail host' }, 'host'],
    ['host with a newline', { ...base, host: 'mail.example.test\n' }, 'host'],
    ['host with a url', { ...base, host: 'smtp://mail.example.test' }, 'host'],
    ['host unicode', { ...base, host: 'почта.пример' }, 'host'],
    ['port 0', { ...base, port: 0 }, 'port'],
    ['port 65536', { ...base, port: 65536 }, 'port'],
    ['port fractional', { ...base, port: 25.5 }, 'port'],
    ['port NaN', { ...base, port: Number.NaN }, 'port'],
    ['port string', { ...base, port: '25' }, 'port'],
    ['tls mode missing', { ...base, tlsMode: undefined }, 'tlsMode'],
    ['tls mode none', { ...base, tlsMode: 'none' }, 'tlsMode'],
    ['plain mode on a non-loopback ip', { ...base, host: '10.0.0.5' }, 'tlsMode'],
    ['plain mode on a name', { ...base, host: 'localhost' }, 'tlsMode'],
    ['plain mode on a public name', { ...base, host: 'mail.example.test' }, 'tlsMode'],
    ['plain mode on 128.0.0.1', { ...base, host: '128.0.0.1' }, 'tlsMode'],
    ['plain mode with a CA', { ...base, tlsCa: makeTlsMaterial({ altNames: [{ dns: 'a.test' }] }).cert }, 'tlsCa'],
    ['from with a display name', { ...base, from: 'Dozor <dozor@example.test>' }, 'from'],
    ['from missing', { ...base, from: undefined }, 'from'],
    ['client name with a space', { ...base, clientName: 'my host' }, 'clientName'],
    ['client name missing', { ...base, clientName: undefined }, 'clientName'],
    ['auth password a plain string', { ...base, auth: { user: 'u', password: 'p' } }, 'auth.password'],
    ['auth password empty', { ...base, auth: { user: 'u', password: secret('') } }, 'auth.password'],
    ['auth user empty', { ...base, auth: { user: '', password: secret('p') } }, 'auth.user'],
    ['auth user with a newline', { ...base, auth: { user: 'u\nx', password: secret('p') } }, 'auth.user'],
    ['auth password with a newline', { ...base, auth: { user: 'u', password: secret('p\r\nQUIT') } }, 'auth.password'],
    ['timeouts missing', { ...base, timeouts: undefined }, 'timeouts'],
    ['total timeout 0', withTimeouts({ totalTimeoutMs: 0 }), 'timeouts.totalTimeoutMs'],
    ['total timeout NaN', withTimeouts({ totalTimeoutMs: Number.NaN }), 'timeouts.totalTimeoutMs'],
    ['total timeout Infinity', withTimeouts({ totalTimeoutMs: Number.POSITIVE_INFINITY }), 'timeouts.totalTimeoutMs'],
    ['total timeout above ten minutes', withTimeouts({ totalTimeoutMs: 600_001 }), 'timeouts.totalTimeoutMs'],
    ['connect timeout missing', withTimeouts({ connectTimeoutMs: undefined }), 'timeouts.connectTimeoutMs'],
    ['connect timeout above total', withTimeouts({ connectTimeoutMs: 3001 }), 'timeouts.connectTimeoutMs'],
    ['greeting timeout negative', withTimeouts({ greetingTimeoutMs: -1 }), 'timeouts.greetingTimeoutMs'],
    ['idle timeout above total', withTimeouts({ idleTimeoutMs: 3001 }), 'timeouts.idleTimeoutMs'],
    ['close timeout 0', withTimeouts({ closeTimeoutMs: 0 }), 'timeouts.closeTimeoutMs'],
    ['limits missing', { ...base, limits: undefined }, 'limits'],
    ['concurrency 0', withLimits({ maxConcurrentSends: 0 }), 'limits.maxConcurrentSends'],
    ['concurrency 101', withLimits({ maxConcurrentSends: 101 }), 'limits.maxConcurrentSends'],
    ['response limit 511', withLimits({ maxServerResponseBytes: 511 }), 'limits.maxServerResponseBytes'],
    ['response limit above 64 KiB', withLimits({ maxServerResponseBytes: 65_537 }), 'limits.maxServerResponseBytes'],
    ['body limit 0', withLimits({ maxBodyBytes: 0 }), 'limits.maxBodyBytes'],
  ])('refuses %s', (_name, config, field) => expect(refusedField(config)).toBe(field));

  it('a proxy whose traps throw, at any depth, and a forged secret give a MailerError', () => {
    const boom = (): never => {
      throw new Error('leak-trap');
    };
    const traps = { getOwnPropertyDescriptor: boom, get: boom, has: boom, ownKeys: boom, getPrototypeOf: boom };
    expect(refusedField(new Proxy({ ...base }, traps))).toBe('config');
    expect(refusedField({ ...base, timeouts: new Proxy({}, traps) })).toBe('config');
    expect(refusedField({ ...base, limits: new Proxy({}, traps) })).toBe('config');
    expect(refusedField({ ...base, auth: new Proxy({}, traps) })).toBe('config');
    expect(refusedField({ ...base, auth: { user: 'u', password: new Proxy(secret('p'), traps) } })).toBe('config');
    expect(refusedField({ ...base, auth: { user: 'u', password: new Proxy(secret('p'), {}) } })).toBe('config');
    const forged: unknown = Object.create(Secret.prototype);
    expect(refusedField({ ...base, auth: { user: 'u', password: forged } })).toBe('config');
    const { proxy, revoke } = Proxy.revocable({ ...base }, {});
    revoke();
    expect(refusedField(proxy)).toBe('config');
  });

  it('refuses a config with a getter instead of a value', () => {
    const hostile = {
      ...base,
      get port(): number {
        throw new Error('boom');
      },
    };
    expect(refusedField(hostile)).toBe('port');
  });

  it('refuses a CA that is not a certificate and a private key in its place', () => {
    const tls = { ...base, tlsMode: 'starttls' as const, host: 'mail.example.test' };
    expect(refusedField({ ...tls, tlsCa: 'not a certificate' })).toBe('tlsCa');
    expect(refusedField({ ...tls, tlsCa: makeTlsMaterial({ altNames: [{ dns: 'a.test' }] }).key })).toBe('tlsCa');
    expect(refusedField({ ...tls, tlsCa: makeTlsMaterial({ altNames: [{ dns: 'a.test' }] }).cert })).toBeUndefined();
  });

  it('accepts exactly the boundaries', () => {
    expect(refusedField({ ...base, port: 1 })).toBeUndefined();
    expect(refusedField({ ...base, port: 65535 })).toBeUndefined();
    expect(refusedField(withTimeouts({ totalTimeoutMs: 600_000, connectTimeoutMs: 600_000, greetingTimeoutMs: 1, idleTimeoutMs: 1, closeTimeoutMs: 1 }))).toBeUndefined();
    expect(refusedField(withLimits({ maxConcurrentSends: 100, maxServerResponseBytes: 512, maxBodyBytes: 1_000_000 }))).toBeUndefined();
  });

  it('allows plain text on loopback addresses only', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', '::1']) expect(refusedField({ ...base, host })).toBeUndefined();
    for (const host of ['0.0.0.0', '192.168.1.1', '::', '2001:db8::1', 'localhost']) expect(refusedField({ ...base, host })).toBe('tlsMode');
  });

  it('never repeats a value in its error', () => {
    try {
      validateConfig({ ...base, from: 'leak-from@bad,example.test', auth: { user: 'leak-user', password: secret('leak-pass') } });
    } catch (error) {
      const text = JSON.stringify(error) + String(error);
      expect(text).not.toMatch(/leak-/);
      return;
    }
    expect.unreachable();
  });
});

describe('isLoopbackIp', () => {
  it('knows loopback', () => {
    expect(isLoopbackIp('127.0.0.1')).toBe(true);
    expect(isLoopbackIp('::1')).toBe(true);
    expect(isLoopbackIp('127.0.0.1.evil.test')).toBe(false);
    expect(isLoopbackIp('10.0.0.1')).toBe(false);
  });
});
