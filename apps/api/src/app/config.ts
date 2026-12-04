// The API starts with two variables: DATABASE_URL and ENCRYPTION_KEY (README of the handoff). Everything else has a fixed value
// here or an optional variable with a default. Messages name the variable and the problem, never a part of the value.
import { type Keyring, KeyringError, parseKeyring } from '@dozor/crypto/keyring';
import { type DatabaseOptions, DatabaseConfigError, parseDatabaseUrl } from '@dozor/database/client';

export const REQUIRED_ENV = ['DATABASE_URL', 'ENCRYPTION_KEY'] as const;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export interface ApiConfig {
  readonly database: DatabaseOptions;
  readonly keyring: Keyring;
  readonly host: string;
  readonly port: number;
}

/** Hosts of this machine: the only ones reached without TLS. Anything else is TLS with the certificate verified. */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1']);

export const DATABASE_DEFAULTS = {
  poolMax: 10,
  acquireTimeoutMs: 5_000,
  connectTimeoutMs: 5_000,
  scopeTimeoutMs: 30_000,
  applicationName: 'dozor-api',
} as const;

function databaseOptions(url: string): DatabaseOptions {
  try {
    const params = parseDatabaseUrl(url);
    return { ...params, ...DATABASE_DEFAULTS, tls: LOCAL_HOSTS.has(params.host) ? false : {} };
  } catch (error) {
    if (error instanceof DatabaseConfigError) throw new ConfigError(`DATABASE_URL: ${error.code}`);
    throw new ConfigError('DATABASE_URL: invalid');
  }
}

function keyring(value: string): Keyring {
  try {
    return parseKeyring(value);
  } catch (error) {
    if (error instanceof KeyringError) throw new ConfigError(`ENCRYPTION_KEY: ${error.code}${error.entry === null ? '' : ` in entry ${error.entry}`}`);
    throw new ConfigError('ENCRYPTION_KEY: invalid');
  }
}

function port(value: string | undefined): number {
  if (value === undefined || value === '') return 3000;
  if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65_535) throw new ConfigError('PORT: not a port number');
  return Number(value);
}

function host(value: string | undefined): string {
  if (value === undefined || value === '') return '0.0.0.0';
  if (!/^[A-Za-z0-9.:-]{1,253}$/.test(value)) throw new ConfigError('HOST: invalid');
  return value;
}

/** Reads only the variables it names. `PORT` and `HOST` are optional (3000, 0.0.0.0). */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): ApiConfig {
  for (const name of REQUIRED_ENV) {
    if ((env[name] ?? '').trim() === '') throw new ConfigError(`${name} is not set`);
  }
  return {
    database: databaseOptions(env['DATABASE_URL'] ?? ''),
    keyring: keyring(env['ENCRYPTION_KEY'] ?? ''),
    host: host(env['HOST']),
    port: port(env['PORT']),
  };
}
