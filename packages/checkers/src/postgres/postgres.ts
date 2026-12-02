import type { Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import type { ClientConfig } from 'pg';
import {
  approveTarget,
  bareHost,
  caSecretState,
  CheckFailure,
  DeadlineError,
  elapsedMs,
  GuardedStream,
  isTlsMinVersion,
  isValidTimeout,
  leakForms,
  notAVerdict,
  openTcp,
  parsePostgres,
  readChunk,
  secretState,
  secureContext,
  SHARED_CODE_SUBJECTS,
  SocketScope,
  startDeadline,
  startTls,
  versionNumber,
  type CheckResult,
  type CodeSubjects,
  type Deadline,
  type Params,
  type PostgresCheckConfig,
  type RunOptions,
  type SharedErrorCode,
} from '../data-shared/index.ts';
import { Client } from './pg-client.ts';
import { MAX_SCRAM_ITERATIONS, PgGuard, SSL_REQUEST, startupMessage, type Returns } from './pg-guard.ts';

export type PostgresErrorCode =
  | SharedErrorCode
  | 'tls_unsupported'
  | 'auth_failed'
  | 'auth_unsupported'
  | 'auth_too_costly'
  | 'database_not_found'
  | 'too_many_connections'
  | 'unavailable'
  | 'statement_timeout'
  | 'query_failed'
  | 'response_too_large';

export const POSTGRES_CODE_SUBJECTS: CodeSubjects<PostgresErrorCode> = {
  ...SHARED_CODE_SUBJECTS,
  tls_unsupported: 'target',
  auth_failed: 'target',
  auth_unsupported: 'own_limit',
  auth_too_costly: 'own_limit',
  database_not_found: 'target',
  too_many_connections: 'target',
  unavailable: 'target',
  statement_timeout: 'target',
  query_failed: 'target',
  // another service on the port: its text is read as a length
  response_too_large: 'target',
};
export const POSTGRES_NOT_A_VERDICT: ReadonlySet<PostgresErrorCode> = notAVerdict(POSTGRES_CODE_SUBJECTS);

// Resolved values of the secrets the config refers to.
export interface PostgresSecrets {
  readonly password?: string | undefined;
  readonly ca?: string | undefined;
}

export interface PostgresPayload {
  // Digits and dots only ("16.4"), null when the server answered something else.
  readonly server_version: string | null;
  readonly ssl: boolean;
  // Negotiated TLS protocol ("TLSv1.3"), null without TLS.
  readonly tls_version: string | null;
  // Whether the certificate of the server was verified; false with reject_unauthorized: false, null without TLS.
  readonly tls_verified: boolean | null;
  readonly read_only: true;
}

export type PostgresResult = CheckResult<PostgresErrorCode, PostgresPayload>;

// The only statements this checker ever sends; the guard refuses to let any other text out.
const SQL_BEGIN = 'BEGIN TRANSACTION READ ONLY';
const SQL_PROBE = 'SELECT 1';
const SQL_VERSION = 'SHOW server_version';
const SQL_ROLLBACK = 'ROLLBACK';

// Inside the transaction and not as a startup parameter: PgBouncer refuses startup parameters it does not know.
function sqlTimeout(timeoutMs: number): string {
  return `SET LOCAL statement_timeout = ${timeoutMs}`;
}

export function classifySqlState(state: string): PostgresErrorCode {
  switch (state) {
    case '28P01':
    case '28000':
      return 'auth_failed';
    case '3D000':
      return 'database_not_found';
    case '53300':
      return 'too_many_connections';
    case '57P01':
    case '57P02':
    case '57P03':
      return 'unavailable';
    case '57014':
      return 'statement_timeout';
    default:
      return 'query_failed';
  }
}

class PostgresFailure extends Error {
  readonly code: PostgresErrorCode;
  readonly params: Params;
  constructor(code: PostgresErrorCode, params: Params) {
    super(code);
    this.name = 'PostgresFailure';
    this.code = code;
    this.params = params;
  }
}

function invalid(code: PostgresErrorCode, params: Params = {}): PostgresFailure {
  return new PostgresFailure(code, params);
}

function requireSecret(field: 'password' | 'ca', value: string | undefined): string {
  const state = secretState(value);
  if (state !== 'ok' || value === undefined) throw invalid(state === 'ok' ? 'secret_missing' : state, { field });
  return value;
}

function requireCa(value: string | undefined): string {
  const state = caSecretState(value);
  if (state !== 'ok') throw invalid(state, { field: 'ca' });
  if (value === undefined) throw invalid('secret_missing', { field: 'ca' });
  return value;
}

async function connect(cfg: PostgresCheckConfig, ca: string | null, options: RunOptions, scope: SocketScope, deadline: Deadline): Promise<Socket> {
  const address = await approveTarget({ host: bareHost(cfg.host), port: cfg.port }, options.dial, deadline);
  const settings = { host: cfg.host, verify: cfg.reject_unauthorized, minVersion: options.tlsMinVersion, ca };
  const context = cfg.ssl ? secureContext(settings) : null;
  if (cfg.ssl && context === null) throw invalid('secret_invalid', { field: 'ca' });
  const tcp = await openTcp(scope, address, cfg.port, deadline);
  if (context === null) return tcp;
  tcp.write(SSL_REQUEST);
  const answer = await readChunk(tcp, deadline);
  // exactly one byte: bytes glued to the answer would be taken for part of the encrypted session
  if (answer.length !== 1) throw invalid('bad_response');
  if (answer[0] === 0x4e || answer[0] === 0x45) throw invalid('tls_unsupported');
  if (answer[0] !== 0x53) throw invalid('bad_response');
  return startTls(scope, tcp, context, settings, deadline);
}

function firstText(rows: readonly unknown[]): string | null {
  const row: unknown = rows[0];
  if (rows.length !== 1 || !Array.isArray(row) || row.length !== 1) return null;
  const cell: unknown = row[0];
  return typeof cell === 'string' ? cell : null;
}

// No parsing of values by pg: the checker compares texts.
const RAW_TYPES = { getTypeParser: () => (value: unknown): unknown => value };

async function probe(cfg: PostgresCheckConfig, password: string, forms: readonly string[], socket: Socket, scope: SocketScope, timeoutMs: number, deadline: Deadline): Promise<PostgresPayload> {
  const begin = [SQL_BEGIN, sqlTimeout(timeoutMs)];
  const statements = new Map<string, Returns>([...begin, SQL_ROLLBACK].map((text) => [text, 'nothing']));
  statements.set(SQL_PROBE, 'row').set(SQL_VERSION, 'row');
  const guard = new PgGuard(startupMessage(cfg.user, cfg.db), statements);
  const stream = scope.add(new GuardedStream(socket, guard));
  try {
    // Every value pg would otherwise take from PG* variables, .pgpass or its defaults is given; the startup message is ours anyway.
    const settings: ClientConfig & { readonly scramMaxIterations: number } = {
      host: '127.0.0.1',
      port: cfg.port,
      database: cfg.db,
      user: cfg.user,
      password,
      ssl: false,
      sslnegotiation: 'postgres',
      options: ' ',
      application_name: 'dozor-check',
      connectionTimeoutMillis: 0,
      keepAlive: false,
      scramMaxIterations: MAX_SCRAM_ITERATIONS,
      enableChannelBinding: false,
      stream: () => stream,
      types: RAW_TYPES,
    };
    const client = new Client(settings);
    // the outcome is reported by the rejected connect() or query() of this run
    client.on('error', () => undefined);
    await deadline.race(client.connect());
    for (const text of begin) await deadline.race(client.query(text));
    const one = await deadline.race(client.query<unknown[]>({ text: SQL_PROBE, rowMode: 'array' }));
    if (firstText(one.rows) !== '1') throw invalid('bad_response');
    const version = await deadline.race(client.query<unknown[]>({ text: SQL_VERSION, rowMode: 'array' }));
    await deadline.race(client.query(SQL_ROLLBACK));
    // a goodbye, so that the server does not log a lost connection; nothing waits for it
    stream.write(Buffer.from([0x58, 0, 0, 0, 4]));
    return {
      server_version: versionNumber(firstText(version.rows), forms),
      ssl: cfg.ssl,
      tls_version: socket instanceof TLSSocket ? socket.getProtocol() : null,
      tls_verified: socket instanceof TLSSocket ? cfg.reject_unauthorized : null,
      read_only: true,
    };
  } catch (error) {
    if (error instanceof DeadlineError || error instanceof PostgresFailure) throw error;
    if (stream.violation !== null) throw invalid(stream.violation === 'too_costly' ? 'auth_too_costly' : stream.violation);
    if (guard.sqlState !== null) throw invalid(classifySqlState(guard.sqlState));
    // pg refused the server during SCRAM (wrong signature, wrong nonce): the server did not prove that it knows the password.
    // The text only chooses the code; it can quote the server and goes no further.
    if (error instanceof Error && error.message.startsWith('SASL: ')) throw invalid('auth_failed');
    throw invalid('connect_failed');
  }
}

export async function runPostgres(config: unknown, secrets: PostgresSecrets, options: RunOptions): Promise<PostgresResult> {
  const started = options.clock.now();
  const done = (code: PostgresErrorCode | null, params: Params, payload: PostgresPayload | null): PostgresResult => ({
    ok: code === null,
    latency_ms: elapsedMs(options.clock, started),
    error: code === null ? null : { code, params },
    payload,
  });

  if (!isValidTimeout(options.timeoutMs)) return done('timeout_invalid', {}, null);
  if (!isTlsMinVersion(options.tlsMinVersion)) return done('options_invalid', { field: 'tlsMinVersion' }, null);
  const parsed = parsePostgres(config);
  if (!parsed.ok) return done('config_invalid', { field: parsed.field, reason: parsed.reason }, null);
  const cfg = parsed.value;

  const deadline = startDeadline(options.timeoutMs, options.signal);
  const scope = new SocketScope();
  try {
    const password = requireSecret('password', secrets.password);
    // a zero ends the password on the wire: what follows would be read by the server as something else
    if (password.includes('\0')) throw invalid('secret_invalid', { field: 'password' });
    const ca = cfg.ca === undefined ? null : requireCa(secrets.ca);
    const socket = await connect(cfg, ca, options, scope, deadline);
    const payload = await probe(cfg, password, leakForms([password]), socket, scope, options.timeoutMs, deadline);
    return done(null, {}, payload);
  } catch (error) {
    if (error instanceof DeadlineError) return done(error.why, {}, null);
    if (error instanceof CheckFailure || error instanceof PostgresFailure) return done(error.code, error.params, null);
    return done('connect_failed', {}, null);
  } finally {
    deadline.dispose();
    scope.destroyAll();
  }
}
