import net from 'node:net';
import { isHostname, isPlainAddress } from './address.ts';
import { MailerError } from './errors.ts';
import { Secret } from './secret.ts';

/**
 * - `tls`: TLS from the first byte (port 465 style).
 * - `starttls`: plain greeting, then STARTTLS is demanded. A server that does not offer it, refuses it or answers it with
 *   anything but a successful handshake fails the send; nothing, credentials included, goes over plain text.
 * - `plain-loopback`: no encryption, only for a loopback IP address (127.0.0.0/8, ::1). An explicit opt-in for the dev stand.
 */
export type TlsMode = 'tls' | 'starttls' | 'plain-loopback';

export interface MailerTimeouts {
  /** The whole send, from building the message to closing the socket. Nothing runs longer, whatever the server does. */
  readonly totalTimeoutMs: number;
  /** Resolving the host name and opening the TCP connection. */
  readonly connectTimeoutMs: number;
  /** Waiting for the greeting, and once more for the TLS handshake. */
  readonly greetingTimeoutMs: number;
  /** Silence from the server after which the connection is dropped. */
  readonly idleTimeoutMs: number;
  /**
   * Waiting for the server to answer QUIT before the socket is destroyed. A result, a refusal of the complete message included, is
   * known only after that, so a server that never answers QUIT adds this time to every send.
   */
  readonly closeTimeoutMs: number;
}

export interface MailerLimits {
  /** Sends that may run at the same time; the next one is refused with `busy`. */
  readonly maxConcurrentSends: number;
  /**
   * Everything the server may send in one dialogue (one send), in bytes after decryption, at most `MAX_SERVER_BYTES`. It is
   * counted before anything is parsed; one byte more ends the dialogue. A normal dialogue is under 2 KiB.
   */
  readonly maxServerResponseBytes: number;
  /** The largest `text` and the largest `html`, in UTF-8 bytes each, at most `MAX_BODY_BYTES`. */
  readonly maxBodyBytes: number;
}

export interface MailerConfig {
  readonly host: string;
  readonly port: number;
  readonly tlsMode: TlsMode;
  /**
   * PEM of additional trusted certificates (a private CA). The root certificates bundled with Node stay trusted; what
   * `NODE_EXTRA_CA_CERTS` or `--use-openssl-ca` add applies only without `tlsCa`. Only with `tls`/`starttls`.
   */
  readonly tlsCa?: string;
  readonly auth?: { readonly user: string; readonly password: Secret };
  /** The envelope and header sender: one plain address. */
  readonly from: string;
  /** The name sent with EHLO: a host name, not read from the machine. */
  readonly clientName: string;
  readonly timeouts: MailerTimeouts;
  readonly limits: MailerLimits;
}

export const MAX_TIMEOUT_MS = 600_000;
export const MAX_SERVER_BYTES = 65_536;
/** The ceiling of `maxBodyBytes`: a body is encoded in one go, so its size is the time the process is blocked. */
export const MAX_BODY_BYTES = 1_000_000;
const MAX_CA_LENGTH = 64 * 1024;
const MAX_CREDENTIAL_LENGTH = 512;

function bad(field: string): MailerError {
  return new MailerError('invalid_config', { outcome: 'permanent', stage: 'config', field });
}

function intIn(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw bad(field);
  return value;
}

function object(value: unknown, field: string): object {
  if (typeof value !== 'object' || value === null) throw bad(field);
  return value;
}

function prop(source: object, key: string, field: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (descriptor === undefined) return undefined;
  if (!('value' in descriptor)) throw bad(field);
  return descriptor.value;
}

export function isLoopbackIp(host: string): boolean {
  if (net.isIPv4(host)) return host.startsWith('127.');
  return host === '::1';
}

/**
 * Validates the configuration and returns a deep, frozen copy: later changes to the caller's object change nothing. Throws a
 * `MailerError` only, also for a proxy whose traps throw or a forged `Secret`.
 */
export function validateConfig(input: unknown): MailerConfig {
  try {
    return readConfig(input);
  } catch (error) {
    throw error instanceof MailerError ? error : bad('config');
  }
}

function readConfig(input: unknown): MailerConfig {
  const source = object(input, 'config');
  const host = prop(source, 'host', 'host');
  if (typeof host !== 'string' || !(net.isIP(host) !== 0 || isHostname(host))) throw bad('host');
  const port = intIn(prop(source, 'port', 'port'), 1, 65535, 'port');
  const mode = prop(source, 'tlsMode', 'tlsMode');
  if (mode !== 'tls' && mode !== 'starttls' && mode !== 'plain-loopback') throw bad('tlsMode');
  if (mode === 'plain-loopback' && !isLoopbackIp(host)) throw bad('tlsMode');

  const caValue = prop(source, 'tlsCa', 'tlsCa');
  let tlsCa: string | undefined;
  if (caValue !== undefined) {
    if (mode === 'plain-loopback') throw bad('tlsCa');
    if (typeof caValue !== 'string' || caValue.length > MAX_CA_LENGTH || !/^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n -]+-----END CERTIFICATE-----\s*$/.test(caValue.trim())) throw bad('tlsCa');
    tlsCa = caValue;
  }

  const authValue = prop(source, 'auth', 'auth');
  let auth: { readonly user: string; readonly password: Secret } | undefined;
  if (authValue !== undefined) {
    const a = object(authValue, 'auth');
    const user = prop(a, 'user', 'auth.user');
    const password = prop(a, 'password', 'auth.password');
    if (typeof user !== 'string' || user === '' || user.length > MAX_CREDENTIAL_LENGTH || /[\p{Cc}]/u.test(user)) throw bad('auth.user');
    if (!(password instanceof Secret)) throw bad('auth.password');
    const revealed = password.reveal();
    if (revealed === '' || revealed.length > MAX_CREDENTIAL_LENGTH || /[\p{Cc}]/u.test(revealed)) throw bad('auth.password');
    auth = Object.freeze({ user, password });
  }

  const from = prop(source, 'from', 'from');
  if (!isPlainAddress(from)) throw bad('from');
  const clientName = prop(source, 'clientName', 'clientName');
  if (typeof clientName !== 'string' || !isHostname(clientName)) throw bad('clientName');

  const t = object(prop(source, 'timeouts', 'timeouts'), 'timeouts');
  const totalTimeoutMs = intIn(prop(t, 'totalTimeoutMs', 'timeouts.totalTimeoutMs'), 1, MAX_TIMEOUT_MS, 'timeouts.totalTimeoutMs');
  const phase = (key: string): number => intIn(prop(t, key, `timeouts.${key}`), 1, totalTimeoutMs, `timeouts.${key}`);
  const timeouts: MailerTimeouts = Object.freeze({
    totalTimeoutMs,
    connectTimeoutMs: phase('connectTimeoutMs'),
    greetingTimeoutMs: phase('greetingTimeoutMs'),
    idleTimeoutMs: phase('idleTimeoutMs'),
    closeTimeoutMs: phase('closeTimeoutMs'),
  });

  const l = object(prop(source, 'limits', 'limits'), 'limits');
  const limits: MailerLimits = Object.freeze({
    maxConcurrentSends: intIn(prop(l, 'maxConcurrentSends', 'limits.maxConcurrentSends'), 1, 100, 'limits.maxConcurrentSends'),
    maxServerResponseBytes: intIn(prop(l, 'maxServerResponseBytes', 'limits.maxServerResponseBytes'), 512, MAX_SERVER_BYTES, 'limits.maxServerResponseBytes'),
    maxBodyBytes: intIn(prop(l, 'maxBodyBytes', 'limits.maxBodyBytes'), 1, MAX_BODY_BYTES, 'limits.maxBodyBytes'),
  });

  return Object.freeze({
    host,
    port,
    tlsMode: mode,
    ...(tlsCa === undefined ? {} : { tlsCa }),
    ...(auth === undefined ? {} : { auth }),
    from,
    clientName,
    timeouts,
    limits,
  });
}
