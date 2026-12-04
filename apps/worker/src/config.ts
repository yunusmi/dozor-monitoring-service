// Configuration of the worker process from the environment. Messages name the variable and the problem, never a part of the value.
//
//   DATABASE_URL         dozor_app: the result writer (scope of one company)
//   DATABASE_SYSTEM_URL  dozor_system: the scheduler (claims due rows of all companies)
//   AMQP_URL             RabbitMQ
//   REDIS_URL            Redis: run claims
//   WORKER_LOCATIONS     cloud locations this worker runs, comma separated (fra, hel, msk); empty = no runs
//   WORKER_SCHEDULER     'on' (default) or 'off'
//   WORKER_PREFETCH      unacknowledged runs per location, 1..256, default 16 (capped by the runner's threads, see worker.ts)
//   ENCRYPTION_KEY       the keyring of the API (packages/crypto keyring): the check runner decrypts the secrets a check references.
//                        Required when WORKER_LOCATIONS is set; checked whenever it is set (a typo never waits for the first run).
import { CLOUD_REGIONS } from '@dozor/contracts/common';
import { KeyringError, parseKeyring } from '@dozor/crypto/keyring';
import { type DatabaseOptions, DatabaseConfigError, parseDatabaseUrl } from '@dozor/database/client';
import { type CloudLocation, isCloudLocation } from './schedule/slots.ts';

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export interface WorkerConfig {
  readonly appDatabase: DatabaseOptions;
  readonly systemDatabase: DatabaseOptions;
  readonly amqpUrl: string;
  readonly redisUrl: string;
  readonly locations: readonly CloudLocation[];
  readonly scheduler: boolean;
  readonly prefetch: number;
}

/** Hosts of this machine: the only ones reached without TLS. */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1']);

const DATABASE_DEFAULTS = { poolMax: 10, acquireTimeoutMs: 5_000, connectTimeoutMs: 5_000, scopeTimeoutMs: 30_000 } as const;

function database(name: string, value: string | undefined, applicationName: string): DatabaseOptions {
  if (value === undefined || value === '') throw new ConfigError(`${name}: not set`);
  try {
    const params = parseDatabaseUrl(value);
    return { ...params, ...DATABASE_DEFAULTS, applicationName, tls: LOCAL_HOSTS.has(params.host) ? false : {} };
  } catch (error) {
    if (error instanceof DatabaseConfigError) throw new ConfigError(`${name}: ${error.code}`);
    throw new ConfigError(`${name}: invalid`);
  }
}

function brokerUrl(name: string, value: string | undefined, protocols: readonly string[]): string {
  if (value === undefined || value === '') throw new ConfigError(`${name}: not set`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${name}: not a URL`);
  }
  if (!protocols.includes(url.protocol)) throw new ConfigError(`${name}: protocol must be one of ${protocols.join(', ')}`);
  // A remote broker without TLS would send the password in clear.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!LOCAL_HOSTS.has(host) && !protocols.slice(1).includes(url.protocol))
    throw new ConfigError(`${name}: a remote host needs TLS`);
  return value;
}

function locations(value: string | undefined): CloudLocation[] {
  if (value === undefined || value.trim() === '') return [];
  const list = value.split(',').map((item) => item.trim());
  const unknown = list.filter((item) => !isCloudLocation(item));
  if (unknown.length > 0) throw new ConfigError(`WORKER_LOCATIONS: unknown location (allowed: ${CLOUD_REGIONS.join(', ')})`);
  return [...new Set(list)].filter(isCloudLocation);
}

function flag(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  if (value === 'on') return true;
  if (value === 'off') return false;
  throw new ConfigError(`${name}: must be on or off`);
}

function integer(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value === '') return fallback;
  if (!/^\d{1,6}$/.test(value) || Number(value) < min || Number(value) > max)
    throw new ConfigError(`${name}: must be ${min}..${max}`);
  return Number(value);
}

/**
 * Validates ENCRYPTION_KEY only: the keyring is not kept in the configuration, the check runner parses it itself (runner/index.ts
 * checkRunner, outside src/config.ts). Checking it here first gives the typed ConfigError before anything connects.
 */
function checkKeyring(value: string | undefined, required: boolean): void {
  if (value === undefined || value.trim() === '') {
    if (required) throw new ConfigError('ENCRYPTION_KEY: missing (required with WORKER_LOCATIONS)');
    return;
  }
  try {
    parseKeyring(value);
  } catch (error) {
    // KeyringError carries a code and the position of the entry, never a part of the key.
    if (error instanceof KeyringError) throw new ConfigError(`ENCRYPTION_KEY: ${error.code}${error.entry === null ? '' : ` in entry ${error.entry}`}`);
    throw new ConfigError('ENCRYPTION_KEY: invalid');
  }
}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): WorkerConfig {
  const runs = locations(env['WORKER_LOCATIONS']);
  const config: WorkerConfig = {
    appDatabase: database('DATABASE_URL', env['DATABASE_URL'], 'dozor-worker'),
    systemDatabase: database('DATABASE_SYSTEM_URL', env['DATABASE_SYSTEM_URL'], 'dozor-scheduler'),
    // The first protocol is the plain one, allowed only for this machine.
    amqpUrl: brokerUrl('AMQP_URL', env['AMQP_URL'], ['amqp:', 'amqps:']),
    redisUrl: brokerUrl('REDIS_URL', env['REDIS_URL'], ['redis:', 'rediss:']),
    locations: runs,
    scheduler: flag('WORKER_SCHEDULER', env['WORKER_SCHEDULER'], true),
    prefetch: integer('WORKER_PREFETCH', env['WORKER_PREFETCH'], 16, 1, 256),
  };
  checkKeyring(env['ENCRYPTION_KEY'], runs.length > 0);
  return config;
}
