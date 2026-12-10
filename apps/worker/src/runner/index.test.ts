import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../logger.ts';
import { checkRunner, childEntry, IsolatedRunner, memoryLimitBytes, poolSize, PROCESS_RESERVE_MB, RUN_MEMORY_BUDGET_MB } from './index.ts';

const ENV = {
  DATABASE_URL: 'postgresql://dozor_app:x@127.0.0.1:5432/dozor',
  DATABASE_SYSTEM_URL: 'postgresql://dozor_system:x@127.0.0.1:5432/dozor',
  AMQP_URL: 'amqp://u:p@127.0.0.1:5672/v',
  REDIS_URL: 'redis://127.0.0.1:6379',
  ENCRYPTION_KEY: `k1:active:${randomBytes(32).toString('base64')}`,
  WORKER_NOTIFIER: 'off',
};
const ENTRY = fileURLToPath(new URL('./child.ts', import.meta.url));

describe('checkRunner', () => {
  it('a worker without locations needs no runner', () => {
    expect(checkRunner({ ...ENV, WORKER_LOCATIONS: '' }, { logger: silentLogger, entry: ENTRY })).toBeNull();
  });

  it('a worker with locations gets the isolated runner', async () => {
    const runner = checkRunner({ ...ENV, WORKER_LOCATIONS: 'fra,hel' }, { logger: silentLogger, entry: ENTRY });
    expect(runner).toBeInstanceOf(IsolatedRunner);
    await runner?.close?.();
  });

  it('runs every task under the deny list and the public resolvers of CLOUD_PROBE_* (T-355)', async () => {
    const runner = checkRunner(
      { ...ENV, WORKER_LOCATIONS: 'fra', CLOUD_PROBE_DENY_CIDRS: '203.0.113.0/24', CLOUD_PROBE_RESOLVERS: '9.9.9.9, 8.8.8.8:5353' },
      { logger: silentLogger, entry: ENTRY },
    );
    expect(runner?.network.policy).toMatchObject({ addresses: { kind: 'public_only' }, denyCidrs: ['203.0.113.0/24'] });
    expect(runner?.network.resolvers).toEqual([
      { address: '9.9.9.9', port: 53 },
      { address: '8.8.8.8', port: 5353 },
    ]);
    expect(runner?.network).toMatchObject({ urlVia: 'cloud', hideForbiddenNames: true, dnsResolver: '1.1.1.1' });
    await runner?.close?.();
    const plain = checkRunner({ ...ENV, WORKER_LOCATIONS: 'fra' }, { logger: silentLogger, entry: ENTRY });
    expect(plain?.network.resolvers).toEqual([
      { address: '1.1.1.1', port: 53 },
      { address: '1.0.0.1', port: 53 },
    ]);
    await plain?.close?.();
  });

  it('refuses to start in production without CLOUD_PROBE_DENY_CIDRS', () => {
    expect(() => checkRunner({ ...ENV, WORKER_LOCATIONS: 'fra', NODE_ENV: 'production' }, { logger: silentLogger, entry: ENTRY })).toThrow(
      /CLOUD_PROBE_DENY_CIDRS is required in production/,
    );
  });

  it('refuses to start without a valid ENCRYPTION_KEY, and never shows the key', () => {
    expect(() => checkRunner({ ...ENV, WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: undefined }, { entry: ENTRY })).toThrow(/missing/);
    const wrong = 'k1:active:c2hvcnQ=';
    expect(() => checkRunner({ ...ENV, WORKER_LOCATIONS: 'fra', ENCRYPTION_KEY: wrong }, { entry: ENTRY })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('c2hvcnQ') as unknown }) as Error,
    );
  });

  it('refuses to start when the thread entry is not there', () => {
    expect(() => checkRunner({ ...ENV, WORKER_LOCATIONS: 'fra' }, { entry: join(import.meta.dirname, 'nowhere.cjs') })).toThrow(/entry is missing/);
  });

  it('sizes the pool by the memory budget, never beyond the runs in flight', () => {
    const MiB = 1024 * 1024;
    // 2 GiB container: (2048 - 512) / 64 = 24 threads
    expect(poolSize(48, 2048 * MiB)).toBe((2048 - PROCESS_RESERVE_MB) / RUN_MEMORY_BUDGET_MB);
    expect(poolSize(8, 2048 * MiB)).toBe(8);
    // too little memory still leaves one thread
    expect(poolSize(48, 256 * MiB)).toBe(1);
    expect(poolSize(10_000, 1024 * 1024 * MiB)).toBe(256);
  });

  it('takes the container limit when there is one, else the machine', () => {
    expect(memoryLimitBytes(1_000, 8_000)).toBe(1_000);
    expect(memoryLimitBytes(0, 8_000)).toBe(8_000);
    expect(memoryLimitBytes(undefined, 8_000)).toBe(8_000);
    // an "unlimited" cgroup reports more than the machine has
    expect(memoryLimitBytes(2 ** 62, 8_000)).toBe(8_000);
  });

  it('finds the thread entry next to the program', () => {
    expect(childEntry(join('/srv', 'dist', 'main.cjs'))).toBe(join('/srv', 'dist', 'check-child.cjs'));
    expect(childEntry(join('/app', 'src', 'main.ts'))).toBe(join('/app', 'src', 'runner', 'child.ts'));
  });
});
