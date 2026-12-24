// The API starts with two variables: DATABASE_URL and ENCRYPTION_KEY (README of the handoff). Everything else has a fixed value
// here or an optional variable with a default. Messages name the variable and the problem, never a part of the value.
// Optional (T-146, Q-72 open): PORT, HOST; TRUSTED_PROXIES (addresses or CIDR blocks of the proxies whose X-Forwarded-For is read);
// DATABASE_CA_FILE (PEM file of the authority of a remote database with a private CA); RATE_LIMIT_ADDRESS_PER_MINUTE,
// RATE_LIMIT_CALLER_PER_MINUTE, CALLER_MAX_IN_FLIGHT, MACHINE_MAX_IN_FLIGHT (limits of ONE process, see rate-limit.ts);
// AMQP_URL (T-173: the broker of the realtime relay between API processes, the same rule as the worker: amqp:// only on this
// machine, amqps:// for a remote host). The list with defaults: README.md here and apps/api/.env.example.
// DATABASE_OPERATOR_URL (T-198, Q-98/Q-24): the operator database (role dozor_operator) of the operator API; unset or empty: the operator
// routes answer `unavailable`, every other route works. Same TLS rule and DATABASE_CA_FILE as DATABASE_URL, a pool of its own (2).
import { readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { type Keyring, KeyringError, parseKeyring } from '@dozor/crypto/keyring';
import { type DatabaseOptions, DatabaseConfigError, parseDatabaseUrl } from '@dozor/database/client';
import { ADDRESS_LIMIT, CALLER_LIMIT, CALLER_MAX_IN_FLIGHT, MACHINE_MAX_IN_FLIGHT, type RateLimit } from './rate-limit.ts';

export const REQUIRED_ENV = ['DATABASE_URL', 'ENCRYPTION_KEY'] as const;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export interface ApiConfig {
  readonly database: DatabaseOptions;
  /** DATABASE_OPERATOR_URL; null: the server has no operator API (its routes answer `unavailable`). It carries a password: never logged. */
  readonly operatorDatabase: DatabaseOptions | null;
  readonly keyring: Keyring;
  readonly host: string;
  readonly port: number;
  /** Proxies whose X-Forwarded-For is trusted; empty: the address of the socket is the client's. */
  readonly trustedProxies: readonly string[];
  readonly limits: ApiLimits;
  /** The broker (AMQP_URL); null: none, one API process. It may carry a password: never logged. */
  readonly amqpUrl: string | null;
  /**
   * Why the API apparently runs behind a proxy while TRUSTED_PROXIES is empty (every client then shares the proxy's address bucket);
   * null when TRUSTED_PROXIES is set or nothing in the configuration says so. Logged as a warning at the start.
   */
  readonly proxyHint: ProxyHint | null;
}

/** `loopback_host`: HOST is an address of this machine only, so every request comes through a local proxy. */
export type ProxyHint = 'loopback_host';

/** Limits of one process (rate-limit.ts). */
export interface ApiLimits {
  readonly address: RateLimit;
  readonly caller: RateLimit;
  /** Requests of one caller (person, API token, anonymous address) running at once. */
  readonly inFlight: number;
  /** Requests of one agent or heartbeat URL running at once. */
  readonly machineInFlight: number;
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

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/;
/** A bundle of authorities is a few KiB; anything far larger is not one. */
const MAX_CA_BYTES = 256 * 1024;

/** The PEM of DATABASE_CA_FILE: one or more certificates. Read once at start. */
function databaseCa(path: string): string {
  let pem: string;
  try {
    // Checked before reading: a directory, a device or a pipe (which could block the start), or a huge file is never read.
    const stat = statSync(path);
    if (!stat.isFile()) throw new ConfigError('DATABASE_CA_FILE: not a regular file');
    if (stat.size > MAX_CA_BYTES) throw new ConfigError('DATABASE_CA_FILE: the file is too large for a certificate bundle');
    const bytes = readFileSync(path);
    if (bytes.length > MAX_CA_BYTES) throw new ConfigError('DATABASE_CA_FILE: the file is too large for a certificate bundle');
    pem = bytes.toString('utf8');
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('DATABASE_CA_FILE: the file cannot be read');
  }
  if (!PEM_CERTIFICATE.test(pem)) throw new ConfigError('DATABASE_CA_FILE: not a PEM certificate');
  return pem;
}

/** The pool of the operator database: a few operators, one short transaction per request. */
export const OPERATOR_DATABASE_DEFAULTS = { ...DATABASE_DEFAULTS, poolMax: 2, applicationName: 'dozor-api-operator' } as const;

function databaseOptions(
  url: string,
  caFile: string | undefined,
  name = 'DATABASE_URL',
  defaults: typeof DATABASE_DEFAULTS | typeof OPERATOR_DATABASE_DEFAULTS = DATABASE_DEFAULTS,
): DatabaseOptions {
  let params: ReturnType<typeof parseDatabaseUrl>;
  try {
    params = parseDatabaseUrl(url);
  } catch (error) {
    if (error instanceof DatabaseConfigError) throw new ConfigError(`${name}: ${error.code}`);
    throw new ConfigError(`${name}: invalid`);
  }
  const local = LOCAL_HOSTS.has(params.host);
  if (caFile === undefined || caFile.trim() === '') return { ...params, ...defaults, tls: local ? false : {} };
  // A database of this machine is reached without TLS: an authority for it is a mistake of the deployment, not something to ignore.
  if (local) throw new ConfigError('DATABASE_CA_FILE: only for a remote database (a local one is reached without TLS)');
  // The certificate is still verified (rejectUnauthorized), against this authority instead of the ones of Node.
  return { ...params, ...defaults, tls: { ca: databaseCa(caFile.trim()) } };
}

/** DATABASE_OPERATOR_URL, optional (see the top). The role is checked at the start (bootstrap.ts), as for DATABASE_URL. */
export function operatorDatabaseOptions(url: string | undefined, caFile: string | undefined): DatabaseOptions | null {
  if (url === undefined || url.trim() === '') return null;
  return databaseOptions(url, caFile, 'DATABASE_OPERATOR_URL', OPERATOR_DATABASE_DEFAULTS);
}

/**
 * Names of proxy-addr. They are wide: `loopback` is 127.0.0.0/8 and ::1, `linklocal` 169.254.0.0/16 and fe80::/10, `uniquelocal` ALL of
 * RFC 1918 (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16) and fc00::/7: every host of a private network may then set X-Forwarded-For.
 * Prefer the exact addresses of the proxies.
 */
const PROXY_NAMES: ReadonlySet<string> = new Set(['loopback', 'linklocal', 'uniquelocal']);
/** The widest block accepted: a shorter prefix (0.0.0.0/0, ::/0, a /4) would trust nearly anybody to name its own address. */
const MIN_PREFIX = { 4: 8, 6: 32 } as const;

/** One entry of TRUSTED_PROXIES: an address, a CIDR block of at least /8 (IPv4) or /32 (IPv6), or a name of proxy-addr. */
function isProxyEntry(entry: string): boolean {
  if (PROXY_NAMES.has(entry)) return true;
  const [address = '', prefix, ...rest] = entry.split('/');
  const version = isIP(address);
  if ((version !== 4 && version !== 6) || rest.length > 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const bits = Number(prefix);
  return bits >= MIN_PREFIX[version] && bits <= (version === 4 ? 32 : 128);
}

/** Comma-separated; empty or unset: no proxy is trusted. The message names the position of a wrong entry, never the entry. */
export function trustedProxies(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === '') return [];
  const entries = value.split(',').map((entry) => entry.trim());
  if (entries.length > 64) throw new ConfigError('TRUSTED_PROXIES: too many entries');
  for (const [index, entry] of entries.entries()) {
    if (!isProxyEntry(entry)) throw new ConfigError(`TRUSTED_PROXIES: entry ${index + 1} is not an address or a CIDR block of at least /8 (IPv4) or /32 (IPv6)`);
  }
  return entries;
}

function positive(name: string, value: string | undefined, fallback: number, max: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  if (!/^\d{1,9}$/.test(value.trim()) || Number(value) < 1 || Number(value) > max) throw new ConfigError(`${name}: not a whole number from 1 to ${max}`);
  return Number(value);
}

function limits(env: Readonly<Record<string, string | undefined>>): ApiLimits {
  return {
    address: { ...ADDRESS_LIMIT, limit: positive('RATE_LIMIT_ADDRESS_PER_MINUTE', env['RATE_LIMIT_ADDRESS_PER_MINUTE'], ADDRESS_LIMIT.limit, 1_000_000) },
    caller: { ...CALLER_LIMIT, limit: positive('RATE_LIMIT_CALLER_PER_MINUTE', env['RATE_LIMIT_CALLER_PER_MINUTE'], CALLER_LIMIT.limit, 1_000_000) },
    inFlight: positive('CALLER_MAX_IN_FLIGHT', env['CALLER_MAX_IN_FLIGHT'], CALLER_MAX_IN_FLIGHT, 1_000),
    machineInFlight: positive('MACHINE_MAX_IN_FLIGHT', env['MACHINE_MAX_IN_FLIGHT'], MACHINE_MAX_IN_FLIGHT, 1_000),
  };
}

function keyring(value: string): Keyring {
  try {
    return parseKeyring(value);
  } catch (error) {
    if (error instanceof KeyringError) throw new ConfigError(`ENCRYPTION_KEY: ${error.code}${error.entry === null ? '' : ` in entry ${error.entry}`}`);
    throw new ConfigError('ENCRYPTION_KEY: invalid');
  }
}

/**
 * AMQP_URL, optional: unset or empty is no broker. Otherwise the rule of the worker (apps/worker/src/config.ts `brokerUrl`): a URL,
 * amqp: or amqps:, and amqps: for any host that is not this machine (a remote broker without TLS would get the password in clear).
 */
export function amqpUrl(value: string | undefined): string | null {
  if (value === undefined || value === '') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError('AMQP_URL: not a URL');
  }
  if (url.protocol !== 'amqp:' && url.protocol !== 'amqps:') throw new ConfigError('AMQP_URL: protocol must be one of amqp:, amqps:');
  const brokerHost = url.hostname.replace(/^\[|\]$/g, '');
  if (!LOCAL_HOSTS.has(brokerHost) && url.protocol !== 'amqps:') throw new ConfigError('AMQP_URL: a remote host needs TLS');
  return value;
}

/** See ApiConfig.proxyHint. A forwarded header seen at run time is the other sign (rate-limit.ts `ForwardedHeaderWarning`). */
export function proxyHint(listenHost: string, proxies: readonly string[]): ProxyHint | null {
  if (proxies.length > 0) return null;
  return LOCAL_HOSTS.has(listenHost.replace(/^\[|\]$/g, '')) ? 'loopback_host' : null;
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

/** Reads only the variables it names. Everything but DATABASE_URL and ENCRYPTION_KEY is optional (see the top). */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): ApiConfig {
  for (const name of REQUIRED_ENV) {
    if ((env[name] ?? '').trim() === '') throw new ConfigError(`${name} is not set`);
  }
  const listenHost = host(env['HOST']);
  const proxies = trustedProxies(env['TRUSTED_PROXIES']);
  return {
    database: databaseOptions(env['DATABASE_URL'] ?? '', env['DATABASE_CA_FILE']),
    operatorDatabase: operatorDatabaseOptions(env['DATABASE_OPERATOR_URL'], env['DATABASE_CA_FILE']),
    keyring: keyring(env['ENCRYPTION_KEY'] ?? ''),
    host: listenHost,
    port: port(env['PORT']),
    trustedProxies: proxies,
    limits: limits(env),
    amqpUrl: amqpUrl(env['AMQP_URL']),
    proxyHint: proxyHint(listenHost, proxies),
  };
}
