import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { silentLogger } from '../logger.ts';
import { checkRunner, childEntry, IsolatedRunner } from './index.ts';

const ENV = {
  DATABASE_URL: 'postgresql://dozor_app:x@127.0.0.1:5432/dozor',
  DATABASE_SYSTEM_URL: 'postgresql://dozor_system:x@127.0.0.1:5432/dozor',
  AMQP_URL: 'amqp://u:p@127.0.0.1:5672/v',
  REDIS_URL: 'redis://127.0.0.1:6379',
  ENCRYPTION_KEY: `k1:active:${randomBytes(32).toString('base64')}`,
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

  it('finds the thread entry next to the program', () => {
    expect(childEntry(join('/srv', 'dist', 'main.cjs'))).toBe(join('/srv', 'dist', 'check-child.cjs'));
    expect(childEntry(join('/app', 'src', 'main.ts'))).toBe(join('/app', 'src', 'runner', 'child.ts'));
  });
});
