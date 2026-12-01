// Connection parameters. Sequelize is never built from a URL (`?host=` in a URL changes the host) and PG* variables never fill a gap.

export type DatabaseConfigCode =
  | 'invalid_url'
  | 'url_has_parameters'
  | 'missing_host'
  | 'missing_port'
  | 'missing_user'
  | 'missing_password'
  | 'missing_database'
  | 'invalid_pool'
  | 'invalid_timeout'
  | 'invalid_tls'
  | 'debug_logging'
  | 'cls_enabled';

/** A wrong configuration. Names the problem, never a part of the URL. */
export class DatabaseConfigError extends Error {
  override readonly name = 'DatabaseConfigError';
  readonly code: DatabaseConfigCode;

  constructor(code: DatabaseConfigCode) {
    super(`invalid database configuration: ${code}`);
    this.code = code;
  }
}

export interface ConnectionParams {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

export interface TlsParams {
  /** PEM of the authority; undefined: the authorities of Node. The certificate is always verified. */
  readonly ca?: string;
}

export interface DatabaseOptions extends ConnectionParams {
  /** Explicit, no default: `false` only for a local database. */
  readonly tls: false | TlsParams;
  readonly poolMax: number;
  /** How long a scope waits for a free connection. */
  readonly acquireTimeoutMs: number;
  readonly connectTimeoutMs: number;
  /** Upper bound of one scope (transaction); a call may ask for less. */
  readonly scopeTimeoutMs: number;
  readonly applicationName: string;
}

const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?|[0-9A-Fa-f:]{2,45})$/;

/** A value that is set, without NUL and without line breaks. */
function present(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && ![...value].some((c) => c < ' ');
}

/** Every part of the connection is given and valid. Throws DatabaseConfigError. */
export function checkConnectionParams(params: ConnectionParams): ConnectionParams {
  if (!present(params.host) || !HOST.test(params.host)) throw new DatabaseConfigError('missing_host');
  if (!Number.isInteger(params.port) || params.port < 1 || params.port > 65_535) throw new DatabaseConfigError('missing_port');
  if (!present(params.user)) throw new DatabaseConfigError('missing_user');
  if (!present(params.password)) throw new DatabaseConfigError('missing_password');
  if (!present(params.database)) throw new DatabaseConfigError('missing_database');
  return { host: params.host, port: params.port, user: params.user, password: params.password, database: params.database };
}

/** `postgresql://user:password@host:port/database`, everything present, nothing else. */
export function parseDatabaseUrl(text: string): ConnectionParams {
  const match = /^(?:postgres|postgresql):[/]{2}([^:@/?#]+):([^:@/?#]+)@(\[[0-9A-Fa-f:]+\]|[^:@/?#[\]]+):(\d{1,5})[/]([^/?#]+)$/.exec(text);
  if (match === null) throw new DatabaseConfigError(/[?#]/.test(text) ? 'url_has_parameters' : 'invalid_url');
  const part = (value: string | undefined): string => {
    try {
      return decodeURIComponent(value ?? '');
    } catch {
      throw new DatabaseConfigError('invalid_url');
    }
  };
  return checkConnectionParams({
    user: part(match[1]),
    password: part(match[2]),
    host: (match[3] ?? '').replace(/^\[|\]$/g, ''),
    port: Number(match[4]),
    database: part(match[5]),
  });
}

const bounded = (value: number, max: number): boolean => Number.isInteger(value) && value >= 1 && value <= max;

export function checkDatabaseOptions(options: DatabaseOptions): DatabaseOptions {
  checkConnectionParams(options);
  if (!bounded(options.poolMax, 200)) throw new DatabaseConfigError('invalid_pool');
  for (const ms of [options.acquireTimeoutMs, options.connectTimeoutMs, options.scopeTimeoutMs]) {
    if (!bounded(ms, 600_000)) throw new DatabaseConfigError('invalid_timeout');
  }
  const { tls } = options;
  if (tls !== false && (typeof tls !== 'object' || tls === null || (tls.ca !== undefined && !present(tls.ca.replace(/[\r\n]/g, ''))))) {
    throw new DatabaseConfigError('invalid_tls');
  }
  return options;
}

/** `DEBUG=sequelize*` or `*` makes Sequelize print every statement with its values, whatever `logging` says. */
export function debugLoggingEnabled(debug: string | undefined): boolean {
  return (debug ?? '').split(/[\s,]+/).some((part) => part.startsWith('sequelize') || part.includes('*'));
}
