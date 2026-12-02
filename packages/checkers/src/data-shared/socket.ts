// TCP and TLS connections of the data checkers. The drivers never open sockets: the checker connects to the approved address
// itself and destroys everything it opened before it returns.
import { isIP, Socket } from 'node:net';
import { checkServerIdentity, connect as tlsConnect, createSecureContext, type PeerCertificate, type SecureContext, type TLSSocket } from 'node:tls';
import { CheckFailure, type Deadline, type SharedErrorCode, type TlsMinVersion } from './run.ts';

// Every socket of one run. destroyAll() is synchronous: after it no socket of the run is usable.
export class SocketScope {
  readonly #sockets = new Set<Socket>();

  add<S extends Socket>(socket: S): S {
    // A socket without an 'error' listener would turn a connection reset into an uncaught exception. The outcome is
    // reported by whoever waits for the socket.
    socket.on('error', () => undefined);
    this.#sockets.add(socket);
    return socket;
  }

  destroyAll(): void {
    for (const socket of this.#sockets) socket.destroy();
  }

  get allDestroyed(): boolean {
    return [...this.#sockets].every((socket) => socket.destroyed);
  }
}

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : '';
}

const VERIFY_CODES: ReadonlySet<string> = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
  'CERT_SIGNATURE_FAILURE',
  'CERT_NOT_YET_VALID',
  'CERT_HAS_EXPIRED',
  'CERT_CHAIN_TOO_LONG',
  'CERT_REVOKED',
  'CERT_REJECTED',
  'CERT_UNTRUSTED',
  'INVALID_CA',
  'INVALID_PURPOSE',
  'PATH_LENGTH_EXCEEDED',
  'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  'ERROR_IN_CERT_NOT_AFTER_FIELD',
  'HOSTNAME_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_CERT_ALTNAME_FORMAT',
]);

// A certificate that does not verify is something else than a server that does not speak TLS.
export function classifyTlsError(error: unknown): SharedErrorCode {
  return VERIFY_CODES.has(errorCode(error)) ? 'tls_verify_failed' : 'tls_failed';
}

export function classifyConnectError(error: unknown): SharedErrorCode {
  return errorCode(error) === 'ECONNREFUSED' ? 'connect_refused' : 'connect_failed';
}

export function openTcp(scope: SocketScope, address: string, port: number, deadline: Deadline): Promise<Socket> {
  const socket = scope.add(new Socket());
  const connected = new Promise<Socket>((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('error', (error) => reject(new CheckFailure(classifyConnectError(error))));
    socket.once('close', () => reject(new CheckFailure('connect_failed')));
  });
  // `address` is an IP literal (approveTarget), so nothing is resolved here
  socket.connect({ host: address, port, autoSelectFamily: false });
  return deadline.race(connected);
}

export interface TlsSettings {
  // The host of the config: the certificate must belong to it, whatever address we are connected to.
  readonly host: string;
  readonly verify: boolean;
  readonly minVersion: TlsMinVersion;
  // Replaces the system roots; null keeps them.
  readonly ca: string | null;
  readonly alpn?: readonly string[];
}

// Null when the CA text cannot be used at all.
// OPEN QUESTION for the owner: the ciphers are Node's defaults. With TLS 1.2 they include four DHE-RSA suites, where the server
// chooses the group and the client computes with it on the main thread before the certificate is judged (about 0.3 s per
// exponentiation at 8192 bits). Excluding them ("!DHE") would go here; servers that offer nothing else could not be checked then.
export function secureContext(settings: TlsSettings): SecureContext | null {
  try {
    return createSecureContext({ minVersion: settings.minVersion, ...(settings.ca !== null ? { ca: settings.ca } : {}) });
  } catch {
    // the text is a secret of the tenant: the reason OpenSSL gives is not worth a leak
    return null;
  }
}

// The certificate check wants the name without the root dot; SNI must not carry an address or a dot at the end.
export function bareHost(host: string): string {
  const inner = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return inner.endsWith('.') ? inner.slice(0, -1) : inner;
}

// Node calls getPeerCertificate and checkServerIdentity inside an event of the socket, where an exception (a certificate that
// cannot be parsed or rendered) would be an uncaught one. Here it is a certificate that does not verify.
export function verifyIdentity(name: string, cert: PeerCertificate): Error | undefined {
  try {
    return checkServerIdentity(name, cert);
  } catch {
    return Object.assign(new Error('unreadable certificate'), { code: 'ERR_TLS_CERT_ALTNAME_FORMAT' });
  }
}

function tamePeerCertificate(secure: TLSSocket): void {
  const original = secure.getPeerCertificate.bind(secure);
  Object.defineProperty(secure, 'getPeerCertificate', {
    value: (detailed?: boolean): unknown => {
      try {
        return detailed === true ? original(true) : original();
      } catch {
        // no name and no key: verifyIdentity refuses it
        return {};
      }
    },
  });
}

export function startTls(scope: SocketScope, socket: Socket, context: SecureContext, settings: TlsSettings, deadline: Deadline): Promise<TLSSocket> {
  const name = bareHost(settings.host);
  // a socket that is already closed gives no event: nobody would ever be told
  if (socket.destroyed) return Promise.reject(new CheckFailure('tls_failed'));
  const connected = new Promise<TLSSocket>((resolve, reject) => {
    const secure = scope.add(
      tlsConnect({
        socket,
        host: name,
        secureContext: context,
        minVersion: settings.minVersion,
        // explicit on purpose: undefined would let NODE_TLS_REJECT_UNAUTHORIZED of the process decide
        rejectUnauthorized: settings.verify,
        checkServerIdentity: (_presented, cert) => verifyIdentity(name, cert),
        ...(isIP(name) === 0 ? { servername: name } : {}),
        ...(settings.alpn !== undefined ? { ALPNProtocols: [...settings.alpn] } : {}),
      }),
    );
    tamePeerCertificate(secure);
    secure.disableRenegotiation();
    secure.once('secureConnect', () => resolve(secure));
    secure.once('error', (error) => reject(new CheckFailure(classifyTlsError(error))));
    secure.once('close', () => reject(new CheckFailure('tls_failed')));
  });
  return deadline.race(connected);
}

// Reads exactly one chunk and leaves the socket paused, so that nothing that follows is lost or handled too early.
export function readChunk(socket: Socket, deadline: Deadline): Promise<Buffer> {
  if (socket.destroyed) return Promise.reject(new CheckFailure('connect_failed'));
  return deadline.race(
    new Promise<Buffer>((resolve, reject) => {
      socket.once('data', (chunk: Buffer | string) => {
        socket.pause();
        resolve(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      const gone = (): void => reject(new CheckFailure('connect_failed'));
      socket.once('end', gone);
      socket.once('error', gone);
      socket.once('close', gone);
    }),
  );
}
