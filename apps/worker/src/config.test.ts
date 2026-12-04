import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.ts';

const base = {
  DATABASE_URL: 'postgresql://dozor_app:secret-app@127.0.0.1:54329/dozor',
  DATABASE_SYSTEM_URL: 'postgresql://dozor_system:secret-system@127.0.0.1:54329/dozor',
  AMQP_URL: 'amqp://user:secret-rabbit@127.0.0.1:56729/vhost',
  REDIS_URL: 'redis://:secret-redis@127.0.0.1:63799',
};

const KEY = `k1:active:${randomBytes(32).toString('base64')}`;

function failure(env: Record<string, string | undefined>): string {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error('no error');
}

describe('loadConfig', () => {
  it('reads a complete environment with defaults', () => {
    const config = loadConfig(base);
    expect(config.locations).toEqual([]);
    expect(config.scheduler).toBe(true);
    expect(config.prefetch).toBe(16);
    expect(config.appDatabase.tls).toBe(false);
    expect(config.systemDatabase.user).toBe('dozor_system');
  });

  it('reads locations, the scheduler switch and the prefetch', () => {
    const config = loadConfig({ ...base, ENCRYPTION_KEY: KEY, WORKER_LOCATIONS: 'hel, fra,hel', WORKER_SCHEDULER: 'off', WORKER_PREFETCH: '4' });
    expect(config.locations).toEqual(['hel', 'fra']);
    expect(config.scheduler).toBe(false);
    expect(config.prefetch).toBe(4);
  });

  it('names the variable and never repeats the value', () => {
    for (const [change, name] of [
      [{ DATABASE_URL: undefined }, 'DATABASE_URL'],
      [{ DATABASE_SYSTEM_URL: 'mysql://secret-value@x/y' }, 'DATABASE_SYSTEM_URL'],
      [{ AMQP_URL: 'http://secret-value@127.0.0.1' }, 'AMQP_URL'],
      [{ AMQP_URL: 'amqp://u:secret-value@rabbit.example.com/v' }, 'AMQP_URL'],
      [{ REDIS_URL: 'secret-value' }, 'REDIS_URL'],
      [{ WORKER_LOCATIONS: 'fra,secret-value' }, 'WORKER_LOCATIONS'],
      [{ WORKER_SCHEDULER: 'yes' }, 'WORKER_SCHEDULER'],
      [{ WORKER_PREFETCH: '0' }, 'WORKER_PREFETCH'],
      [{ WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: 'k1:active:secret-value' }, 'ENCRYPTION_KEY'],
      [{ ENCRYPTION_KEY: 'secret-value' }, 'ENCRYPTION_KEY'],
    ] as const) {
      const message = failure({ ...base, ...change });
      expect(message.startsWith(`${name}:`)).toBe(true);
      expect(message).not.toContain('secret');
    }
  });

  it('accepts TLS brokers on remote hosts', () => {
    const config = loadConfig({
      ...base,
      AMQP_URL: 'amqps://u:p@rabbit.example.com/v',
      REDIS_URL: 'rediss://:p@redis.example.com:6380',
    });
    expect(config.amqpUrl.startsWith('amqps:')).toBe(true);
  });
});

describe('ENCRYPTION_KEY', () => {
  it('is required with locations: missing or blank is a typed error naming the variable', () => {
    for (const value of [undefined, '', '   ']) {
      expect(failure({ ...base, WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: value })).toBe('ENCRYPTION_KEY: missing (required with WORKER_LOCATIONS)');
    }
  });

  it('is not needed without locations', () => {
    expect(loadConfig(base).locations).toEqual([]);
    expect(loadConfig({ ...base, WORKER_LOCATIONS: '', ENCRYPTION_KEY: '' }).locations).toEqual([]);
    expect(loadConfig({ ...base, WORKER_LOCATIONS: ' ', ENCRYPTION_KEY: ' ' }).locations).toEqual([]);
  });

  it('a valid key is accepted with or without locations', () => {
    expect(loadConfig({ ...base, WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: KEY }).locations).toEqual(['fra']);
    expect(loadConfig({ ...base, ENCRYPTION_KEY: KEY }).locations).toEqual([]);
  });

  it('a malformed key stops the start with the keyring code, never a part of the key, even without locations', () => {
    const short = 'k1:active:c2hvcnQ=';
    for (const env of [{ WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: short }, { ENCRYPTION_KEY: short }]) {
      const message = failure({ ...base, ...env });
      expect(message).toBe('ENCRYPTION_KEY: bad_key_length in entry 1');
      expect(message).not.toContain('c2hvcnQ');
    }
    const material = KEY.slice('k1:active:'.length);
    const duplicate = failure({ ...base, WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: `${KEY},k2:decrypt:${material}` });
    expect(duplicate).toBe('ENCRYPTION_KEY: duplicate_key in entry 2');
    expect(duplicate).not.toContain(material);
  });

  it('the configuration does not carry the key (the runner parses it itself)', () => {
    const config = loadConfig({ ...base, WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: KEY });
    expect(JSON.stringify(config)).not.toContain(KEY.slice('k1:active:'.length));
  });
});
