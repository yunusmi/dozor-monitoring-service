import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.ts';

const base = {
  DATABASE_URL: 'postgresql://dozor_app:secret-app@127.0.0.1:54329/dozor',
  DATABASE_SYSTEM_URL: 'postgresql://dozor_system:secret-system@127.0.0.1:54329/dozor',
  AMQP_URL: 'amqp://user:secret-rabbit@127.0.0.1:56729/vhost',
  REDIS_URL: 'redis://:secret-redis@127.0.0.1:63799',
};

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
    const config = loadConfig({ ...base, WORKER_LOCATIONS: 'hel, fra,hel', WORKER_SCHEDULER: 'off', WORKER_PREFETCH: '4' });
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
