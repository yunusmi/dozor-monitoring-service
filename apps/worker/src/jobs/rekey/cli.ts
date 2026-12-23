// The command line of the rekey job (main.ts runs it; `./dozor.sh rotate-key [--dry-run] [--batch <n>] [--org <uuid>]...`).
//   --dry-run      read, decrypt and count; write nothing
//   --batch <n>    rows per transaction (1..1000, default 100)
//   --org <uuid>   only this company and its members (repeatable); default every company
// Environment (the worker's own, infra/prod/compose.yml):
//   DATABASE_URL         dozor_app: reads and writes in the scope of a company or an account
//   DATABASE_SYSTEM_URL  dozor_system: the list of companies only
//   ENCRYPTION_KEY       the keyring of step 2 of the rotation: the new key active, the old one decrypt
// Exit: 0 done, 3 rows left (run again), 1 failed, stopped or an --org that does not exist, 2 wrong use. Nothing of the environment is
// ever printed.
import { type Keyring, KeyringError, parseKeyring } from '@dozor/crypto/keyring';
import { type AppDatabase, DatabaseConfigError, type DatabaseOptions, isUuid, parseDatabaseUrl, type SystemDatabase } from '@dozor/database/client';
import type { Logger } from '../../logger.ts';
import { DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE, Rekey, type RekeyStore, rekeyStore } from './rekey.ts';
import { EXIT_CODES, formatReport, verdictOf } from './report.ts';

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export const USAGE = 'usage: rotate-key [--dry-run] [--batch <1..1000>] [--org <uuid>]...';
export const EXIT_USAGE = 2;

export interface RekeyArgs {
  readonly dryRun: boolean;
  readonly batchSize: number;
  /** Empty: every company. */
  readonly orgIds: readonly string[];
}

export function parseArgs(argv: readonly string[]): RekeyArgs {
  let dryRun = false;
  let batchSize = DEFAULT_BATCH_SIZE;
  const orgIds: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--batch') {
      const value = argv[(i += 1)];
      if (value === undefined || !/^[0-9]{1,4}$/.test(value) || Number(value) < 1 || Number(value) > MAX_BATCH_SIZE) {
        throw new UsageError(`--batch takes an integer 1..${String(MAX_BATCH_SIZE)}`);
      }
      batchSize = Number(value);
    } else if (arg === '--org') {
      const value = argv[(i += 1)];
      if (!isUuid(value)) throw new UsageError('--org takes the id (UUID) of a company');
      orgIds.push(value.toLowerCase());
    } else {
      // The argument itself is not echoed: a key pasted at the wrong place must not reach the terminal log.
      throw new UsageError(`unknown argument at position ${String(i + 1)}`);
    }
  }
  return { dryRun, batchSize, orgIds };
}

const LOCAL_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1']);

/** As the worker reads its databases (config.ts), with a small pool: the job runs one statement at a time. */
function database(name: string, value: string | undefined, applicationName: string): DatabaseOptions {
  if (value === undefined || value === '') throw new UsageError(`${name}: not set`);
  try {
    const params = parseDatabaseUrl(value);
    return {
      ...params,
      poolMax: 2,
      acquireTimeoutMs: 5_000,
      connectTimeoutMs: 5_000,
      scopeTimeoutMs: 30_000,
      applicationName,
      tls: LOCAL_HOSTS.has(params.host) ? false : {},
    };
  } catch (error) {
    if (error instanceof DatabaseConfigError) throw new UsageError(`${name}: ${error.code}`);
    throw new UsageError(`${name}: invalid`);
  }
}

export interface RekeyEnvironment {
  readonly app: DatabaseOptions;
  readonly system: DatabaseOptions;
  readonly keyring: Keyring;
}

export function readEnvironment(env: Readonly<Record<string, string | undefined>>): RekeyEnvironment {
  const value = env['ENCRYPTION_KEY'];
  let keyring: Keyring;
  try {
    keyring = parseKeyring(value);
  } catch (error) {
    // KeyringError names a code and an entry position, never a part of the key.
    if (error instanceof KeyringError) throw new UsageError(`ENCRYPTION_KEY: ${error.code}${error.entry === null ? '' : ` in entry ${String(error.entry)}`}`);
    throw new UsageError('ENCRYPTION_KEY: invalid');
  }
  return {
    app: database('DATABASE_URL', env['DATABASE_URL'], 'dozor-rekey'),
    system: database('DATABASE_SYSTEM_URL', env['DATABASE_SYSTEM_URL'], 'dozor-rekey-system'),
    keyring,
  };
}

export interface OpenedStore {
  readonly store: RekeyStore;
  readonly close: () => Promise<void>;
}

export interface CliDeps {
  readonly out: (line: string) => void;
  readonly logger: Logger;
  /** Connects to both databases (lazily: nothing connects before the first scope). */
  readonly open: (environment: RekeyEnvironment) => OpenedStore;
  readonly signal?: AbortSignal;
}

/** The databases of main.ts; the scopes carry the stop signal, so a stop cancels the statement in flight. */
export function openDatabases(
  app: AppDatabase<unknown>,
  system: SystemDatabase<unknown>,
  signal: AbortSignal | undefined,
): OpenedStore {
  return {
    store: rekeyStore(app, system, signal === undefined ? {} : { signal }),
    close: async () => {
      await Promise.allSettled([app.close(), system.close()]);
    },
  };
}

/** Parses, runs and prints; the exit code. Never throws for a wrong use or a failed run. */
export async function runCli(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, deps: CliDeps): Promise<number> {
  let args: RekeyArgs;
  let environment: RekeyEnvironment;
  try {
    args = parseArgs(argv);
    environment = readEnvironment(env);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    deps.out(error.message);
    deps.out(USAGE);
    return EXIT_USAGE;
  }
  const { store, close } = deps.open(environment);
  try {
    const job = new Rekey({
      store,
      keyring: environment.keyring,
      logger: deps.logger,
      dryRun: args.dryRun,
      batchSize: args.batchSize,
      ...(args.orgIds.length === 0 ? {} : { orgIds: args.orgIds }),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });
    const report = await job.run();
    for (const line of formatReport(report)) deps.out(line);
    return EXIT_CODES[verdictOf(report)];
  } catch (error) {
    deps.logger.error('rekey.failed', error);
    deps.out('result: FAILED (see the log)');
    return EXIT_CODES.failed;
  } finally {
    await close();
  }
}
