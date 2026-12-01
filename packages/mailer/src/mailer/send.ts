import dns from 'node:dns';
import net from 'node:net';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import MailComposer from 'nodemailer/lib/mail-composer';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import type { MailerConfig } from './config.ts';
import { MailerError, type MailerErrorCode, type Stage } from './errors.ts';
import type { CheckedMessage } from './message.ts';

export interface SendResult {
  readonly status: 'sent';
  readonly messageId: string;
  readonly kind: CheckedMessage['kind'];
}

export type Resolver = (host: string) => Promise<string>;

/** The first address of the host, IPv4 first. No cache: the library's own process-wide DNS cache is never used. */
export const systemResolver: Resolver = async (host) => {
  const found = await dns.promises.lookup(host, { all: true, verbatim: true });
  const ordered = [...found.filter((entry) => entry.family === 4), ...found.filter((entry) => entry.family !== 4)];
  const first = ordered[0];
  if (first === undefined) throw new Error('no address');
  return first.address;
};

/** Only these headers beyond the generated ones are set, all by the mailer. */
const FIXED_HEADERS = { 'Auto-Submitted': 'auto-generated' } as const;

/** Builds the raw message. Files and URLs are switched off and no property that could name one is passed. */
export function buildRaw(config: MailerConfig, message: CheckedMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const fail = (): void =>
      reject(new MailerError('internal_error', { outcome: 'temporary', stage: 'validate', messageId: message.messageId, kind: message.kind }));
    try {
      const composer = new MailComposer({
        disableFileAccess: true,
        disableUrlAccess: true,
        from: config.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        ...(message.html === undefined ? {} : { html: message.html }),
        messageId: message.messageId,
        headers: FIXED_HEADERS,
      });
      composer.compile().build((error, raw) => {
        if (error !== null && error !== undefined) fail();
        else resolve(raw);
      });
    } catch {
      fail();
    }
  });
}

function prop(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

function smtpStatus(error: unknown): number | undefined {
  const code = prop(error, 'responseCode');
  return typeof code === 'number' && Number.isInteger(code) && code >= 200 && code <= 599 ? code : undefined;
}

const TLS_ERROR = /^(?:ERR_TLS_|ERR_SSL_|ERR_OSSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_|HOSTNAME_MISMATCH|EPROTO$)/;

function isTlsError(error: unknown): boolean {
  const code = prop(error, 'code');
  const original = prop(error, 'originalCode');
  return code === 'ETLS' || (typeof original === 'string' && TLS_ERROR.test(original)) || (typeof code === 'string' && TLS_ERROR.test(code));
}

interface Mapped {
  readonly code: MailerErrorCode;
  readonly outcome: 'temporary' | 'permanent';
  readonly smtpStatus?: number;
}

/** Library error to own code. `dataStarted` false means that no byte of the message was sent. */
function mapLibraryError(error: unknown, stage: Stage): Mapped {
  const status = smtpStatus(error);
  const code = prop(error, 'code');
  const withStatus = (mapped: Mapped): Mapped => (status === undefined ? mapped : { ...mapped, smtpStatus: status });
  const byStatus = (): 'temporary' | 'permanent' => (status !== undefined && status < 500 ? 'temporary' : 'permanent');
  if (isTlsError(error)) return withStatus({ code: 'tls_failed', outcome: 'permanent' });
  switch (code) {
    case 'EDNS':
      return { code: 'dns_failed', outcome: 'temporary' };
    case 'ETIMEDOUT':
      return { code: 'timeout', outcome: 'temporary' };
    case 'ECONNECTION':
    case 'ESOCKET':
      return withStatus({ code: 'connection_failed', outcome: 'temporary' });
    case 'EAUTH':
      return withStatus({ code: 'auth_failed', outcome: byStatus() });
    case 'EENVELOPE':
      return withStatus({ code: 'rejected', outcome: byStatus() });
    case 'EMESSAGE':
      return status === undefined && stage === 'envelope'
        ? { code: 'message_too_large', outcome: 'permanent' }
        : withStatus({ code: 'rejected', outcome: byStatus() });
    case 'EPROTOCOL':
      return { code: 'protocol_error', outcome: 'temporary' };
    default:
      return { code: 'internal_error', outcome: 'temporary' };
  }
}

export interface SendEnv {
  readonly config: MailerConfig;
  readonly resolve: Resolver;
  readonly signal: AbortSignal;
  /** Tells why the signal fired: the caller aborted or the mailer was closed. */
  readonly abortCode: () => 'aborted' | 'mailer_closed';
}

/** Resolves when the TCP socket has really closed (its close event; `closed` is already true right after destroy()). */
function whenClosed(socket: net.Socket): Promise<void> {
  return new Promise((resolve) => socket.once('close', () => resolve()));
}

function connectionOptions(config: MailerConfig, address: string): ConstructorParameters<typeof SMTPConnection>[0] {
  const { timeouts, limits } = config;
  const hostIsIp = net.isIP(config.host) !== 0;
  return {
    host: address,
    port: config.port,
    secure: config.tlsMode === 'tls',
    requireTLS: config.tlsMode === 'starttls',
    ignoreTLS: config.tlsMode === 'plain-loopback',
    opportunisticTLS: false,
    ...(hostIsIp ? {} : { servername: config.host }),
    name: config.clientName,
    connectionTimeout: timeouts.connectTimeoutMs,
    dnsTimeout: timeouts.connectTimeoutMs,
    greetingTimeout: timeouts.greetingTimeoutMs,
    socketTimeout: timeouts.idleTimeoutMs,
    socketCloseTimeout: 0,
    maxResponseSize: limits.maxServerResponseBytes,
    logger: false,
    debug: false,
    transactionLog: false,
    tls: {
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ...(config.tlsCa === undefined ? {} : { ca: [...tls.rootCertificates, config.tlsCa] }),
    },
  };
}

/**
 * One send on its own connection, which is closed (sockets and timers gone) before the promise settles. The connection is
 * built from the frozen config of this mailer only, so a message cannot leave on a connection with another configuration.
 */
export function sendOnce(env: SendEnv, message: CheckedMessage, raw: Buffer): Promise<SendResult> {
  const { config } = env;
  return new Promise<SendResult>((resolve, reject) => {
    let decided = false;
    let dataStarted = false;
    let stage: Stage = 'connect';
    let connection: SMTPConnection | undefined;
    let endGrace: (() => void) | undefined;
    // The TCP socket is created inside connect() (the address is always an IP here); a STARTTLS or TLS wrapper sits on top of it.
    let tcpClosed: Promise<void> | undefined;
    let tcpSocket: net.Socket | undefined;

    const make = (code: MailerErrorCode, outcome: 'temporary' | 'permanent', status?: number): MailerError =>
      new MailerError(code, {
        outcome: dataStarted ? 'unknown' : outcome,
        stage,
        messageId: message.messageId,
        kind: message.kind,
        ...(status === undefined ? {} : { smtpStatus: status }),
      });

    // The final answer of DATA is the server's own decision (4xx or 5xx); any other failure after the start of DATA is unknown.
    const makeFromLibrary = (error: unknown): MailerError => {
      const mapped = mapLibraryError(error, stage);
      const status = mapped.smtpStatus;
      if (dataStarted && status !== undefined && prop(error, 'command') === 'DATA' && prop(error, 'code') === 'EMESSAGE') {
        return new MailerError(mapped.code, { outcome: mapped.outcome, stage, messageId: message.messageId, kind: message.kind, smtpStatus: status });
      }
      return make(mapped.code, mapped.outcome, status);
    };

    const teardown = async (graceful: boolean): Promise<void> => {
      const current = connection;
      if (current === undefined) return;
      if (graceful && !current.destroyed) {
        await new Promise<void>((done) => {
          const timer = setTimeout(done, config.timeouts.closeTimeoutMs);
          const finish = (): void => {
            clearTimeout(timer);
            done();
          };
          endGrace = finish;
          current.once('end', finish);
          try {
            current.quit();
          } catch {
            finish();
          }
        });
      }
      try {
        current.close();
      } catch {
        // best effort: the sockets are destroyed right below whatever the library thinks
      }
      const top = current._socket;
      if (top) top.destroy();
      tcpSocket?.destroy();
      await tcpClosed;
    };

    const deadline = setTimeout(() => {
      if (decided) endGrace?.();
      else decide(make('timeout', 'temporary'));
    }, config.timeouts.totalTimeoutMs);

    const onAbort = (): void => {
      if (decided) endGrace?.();
      else decide(make(env.abortCode(), 'temporary'));
    };

    const decide = (result: SendResult | MailerError): void => {
      if (decided) return;
      decided = true;
      void teardown(!(result instanceof MailerError)).then(() => {
        clearTimeout(deadline);
        env.signal.removeEventListener('abort', onAbort);
        if (result instanceof MailerError) reject(result);
        else resolve(result);
      });
    };

    env.signal.addEventListener('abort', onAbort, { once: true });
    if (env.signal.aborted) {
      onAbort();
      return;
    }

    const failWith = (error: unknown): void => decide(makeFromLibrary(error));

    const deliver = (): void => {
      const conn = connection;
      if (conn === undefined || decided) return;
      stage = 'envelope';
      const body = new Readable({
        read() {
          dataStarted = true;
          stage = 'data';
          this.push(raw);
          this.push(null);
        },
      });
      conn.send({ from: config.from, to: [message.to], size: raw.length }, body, (error, info) => {
        if (decided) return;
        if (error !== null && error !== undefined) return failWith(error);
        const accepted = info !== undefined && info.accepted.length === 1 && info.rejected.length === 0;
        if (!accepted) return decide(make('rejected', 'permanent'));
        decide({ status: 'sent', messageId: message.messageId, kind: message.kind });
      });
    };

    const authenticate = (): void => {
      const conn = connection;
      if (conn === undefined || decided) return;
      const credentials = config.auth;
      if (credentials === undefined) return deliver();
      stage = 'auth';
      if (!conn.allowsAuth) return decide(make('auth_failed', 'permanent'));
      conn.login({ user: credentials.user, pass: credentials.password.reveal() }, (error) => {
        if (decided) return;
        if (error !== null && error !== undefined) return failWith(error);
        deliver();
      });
    };

    const connect = (address: string): void => {
      if (decided) return;
      const conn = new SMTPConnection(connectionOptions(config, address));
      connection = conn;
      conn.on('error', failWith);
      conn.connect((error) => {
        if (decided) return;
        if (error !== undefined && error !== null) return failWith(error);
        if (config.tlsMode !== 'plain-loopback' && !conn.secure) return decide(make('tls_failed', 'permanent'));
        authenticate();
      });
      const created = conn._socket;
      if (created) {
        tcpSocket = created;
        tcpClosed = whenClosed(created);
      }
    };

    if (net.isIP(config.host) !== 0) {
      connect(config.host);
    } else {
      env.resolve(config.host).then(
        (address) => {
          if (net.isIP(address) === 0) decide(make('dns_failed', 'temporary'));
          else connect(address);
        },
        () => decide(make('dns_failed', 'temporary')),
      );
    }
  });
}
