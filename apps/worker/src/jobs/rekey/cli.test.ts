// The command line of the rekey job: arguments, environment, exit codes, and that nothing of the environment is printed.
import { randomBytes } from 'node:crypto';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { describe, expect, it } from 'vitest';
import type { Logger } from '../../logger.ts';
import { EXIT_USAGE, parseArgs, readEnvironment, type RekeyEnvironment, runCli, USAGE, UsageError } from './cli.ts';
import { type Fake, fakeStore, id } from './fake.test-support.ts';
import { DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE, SECRET_VALUES_SQL } from './rekey.ts';

const K1 = randomBytes(32).toString('base64');
const K2 = randomBytes(32).toString('base64');
const APP_PASSWORD = 'app-password-never-printed';
const ENV = {
  DATABASE_URL: `postgresql://dozor_app:${APP_PASSWORD}@postgres:5432/dozor`,
  DATABASE_SYSTEM_URL: 'postgresql://dozor_system:system-password@127.0.0.1:5432/dozor',
  ENCRYPTION_KEY: `k2:active:${K2},k1:decrypt:${K1}`,
};

const silent: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe('rekey cli: arguments', () => {
  it('defaults: a writing run over every company with the default batch', () => {
    expect(parseArgs([])).toEqual({ dryRun: false, batchSize: DEFAULT_BATCH_SIZE, orgIds: [] });
  });

  it('reads --dry-run, --batch and repeated --org', () => {
    expect(parseArgs(['--dry-run', '--batch', '50', '--org', id(1).toUpperCase(), '--org', id(2)])).toEqual({
      dryRun: true,
      batchSize: 50,
      orgIds: [id(1), id(2)],
    });
    expect(parseArgs(['--batch', '1']).batchSize).toBe(1);
    expect(parseArgs(['--batch', String(MAX_BATCH_SIZE)]).batchSize).toBe(MAX_BATCH_SIZE);
  });

  it('refuses a batch out of range or not a plain integer, an --org that is not an id, a missing value and anything unknown', () => {
    for (const argv of [
      ['--batch'],
      ['--batch', '0'],
      ['--batch', String(MAX_BATCH_SIZE + 1)],
      ['--batch', '1e2'],
      ['--batch', '-5'],
      ['--batch', ' 5'],
      ['--batch', '5.0'],
      ['--org'],
      ['--org', 'acme'],
      ['--dryrun'],
      ['k2:active:secret'],
    ]) {
      expect(() => parseArgs(argv), argv.join(' ')).toThrow(UsageError);
    }
  });

  it('never echoes an unknown argument (it could be a pasted key)', () => {
    expect(() => parseArgs(['--dry-run', `k3:active:${K1}`])).toThrow('unknown argument at position 2');
  });
});

describe('rekey cli: environment', () => {
  it('reads both databases (TLS unless local) and the keyring', () => {
    const environment = readEnvironment(ENV);
    expect(environment.keyring.activeKeyId).toBe('k2');
    expect(environment.app).toMatchObject({ host: 'postgres', user: 'dozor_app', database: 'dozor', tls: {}, applicationName: 'dozor-rekey' });
    expect(environment.system).toMatchObject({ host: '127.0.0.1', user: 'dozor_system', tls: false });
  });

  it('names what is missing or wrong, never a value', () => {
    const wrong = (env: Record<string, string | undefined>): string => {
      try {
        readEnvironment(env);
      } catch (error) {
        if (error instanceof UsageError) return error.message;
        throw error;
      }
      throw new Error('accepted');
    };
    expect(wrong({ ...ENV, ENCRYPTION_KEY: undefined })).toBe('ENCRYPTION_KEY: missing');
    expect(wrong({ ...ENV, ENCRYPTION_KEY: `k2:active:${K2},k1:active:${K1}` })).toBe('ENCRYPTION_KEY: several_active_keys in entry 2');
    expect(wrong({ ...ENV, DATABASE_URL: '' })).toBe('DATABASE_URL: not set');
    expect(wrong({ ...ENV, DATABASE_SYSTEM_URL: undefined })).toBe('DATABASE_SYSTEM_URL: not set');
    const bad = wrong({ ...ENV, DATABASE_URL: `mysql://dozor_app:${APP_PASSWORD}@postgres/dozor` });
    expect(bad).toMatch(/^DATABASE_URL: /);
    expect(bad).not.toContain(APP_PASSWORD);
  });
});

describe('rekey cli: run', () => {
  /** `setup` fills the tables before the run starts (the run reads at once). */
  function cli(argv: readonly string[], env: Record<string, string | undefined> = ENV, setup: (f: Fake) => void = () => undefined) {
    const f = fakeStore();
    setup(f);
    const out: string[] = [];
    const opened: RekeyEnvironment[] = [];
    let closed = 0;
    const run = runCli(argv, env, {
      out: (line) => out.push(line),
      logger: silent,
      open: (environment) => {
        opened.push(environment);
        return {
          store: f.store,
          close: () => {
            closed += 1;
            return Promise.resolve();
          },
        };
      },
    });
    return { f, out, opened, closed: () => closed, run };
  }

  it('a wrong use prints the reason and the usage, connects to nothing and exits 2', async () => {
    const c = cli(['--batch', 'many']);
    expect(await c.run).toBe(EXIT_USAGE);
    expect(c.out).toEqual(['--batch takes an integer 1..1000', USAGE]);
    expect(c.opened).toEqual([]);
    const missing = cli([], { ...ENV, ENCRYPTION_KEY: '' });
    expect(await missing.run).toBe(EXIT_USAGE);
    expect(missing.out[0]).toBe('ENCRYPTION_KEY: missing');
  });

  it('runs the job, prints the report and exits 0 when nothing is left, 3 when rows are left; closes the databases', async () => {
    const empty = cli([]);
    expect(await empty.run).toBe(0);
    expect(empty.out.at(-2)).toBe('result: DONE, nothing that needs a key other than k2 is left');
    expect(empty.closed()).toBe(1);

    const k1 = parseKeyring(`k1:active:${K1}`);
    const c = cli(['--dry-run', '--batch', '7', '--org', id(1)], ENV, (f) => {
      f.orgs = [id(1)];
      f.secretValues.push({
        orgId: id(1),
        id: id(10),
        secretId: id(11),
        envId: null,
        enc: encrypt(k1, { purpose: 'secret-value', orgId: id(1), secretId: id(11), environmentId: null }, new Secret('plain')),
      });
    });
    expect(await c.run).toBe(3);
    expect(c.out[0]).toBe('rekey DRY RUN: nothing was written');
    expect(c.f.calls.filter((call) => call.sql === SECRET_VALUES_SQL).map((call) => call.values)).toEqual([[id(1), null, 7]]);
    expect(c.f.calls.some((call) => call.where === 'system')).toBe(false);
    expect(c.closed()).toBe(1);
    expect(c.out.join('\n')).not.toContain(K1);
    expect(c.out.join('\n')).not.toContain(APP_PASSWORD);
  });

  it('an --org that does not exist exits 1, not 0', async () => {
    const c = cli(['--org', id(5)]);
    expect(await c.run).toBe(1);
    expect(c.out.at(-2)).toBe('result: FAILED, a company of --org does not exist: check the ids');
  });

  it('a failed company exits 1', async () => {
    const c = cli([], ENV, (f) => {
      f.orgs = [id(1)];
      f.failing.add(`org:${id(1)}`);
    });
    expect(await c.run).toBe(1);
    expect(c.out.at(-2)).toBe('result: FAILED, the run did not reach every company and account (see the log): run again');
    expect(c.closed()).toBe(1);
  });
});
