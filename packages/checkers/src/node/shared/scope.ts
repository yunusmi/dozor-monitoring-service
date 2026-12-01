// One run of a check: a single deadline and abort for everything, and the list of sockets that must be gone at the end.
import { X509Certificate } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { CheckFailure, networkFailure } from './failure.ts';

export interface Target {
  readonly host: string;
  readonly port: number;
}

/**
 * Address approval: resolves the name and returns the IP address the checker may connect to, or rejects. It is called for
 * every connection, also for addresses the target itself named (Kafka brokers).
 *
 * null: the policy refuses the address. That says nothing about the target (`address_refused`, OutcomeRules.addressRefused).
 * A rejection or anything that is not an address is a name that does not resolve: the target fails (`address_unavailable`).
 * Who shows the result to a user outside has to make the two look the same (T-032).
 */
export type ApproveAddress = (target: Target, signal: AbortSignal) => Promise<string | null>;

export interface RunOptions {
  /** Total time of the run: address approval, DNS, TCP, TLS, login and all requests. Integer, 1..600000. */
  readonly timeoutMs: number;
  readonly approve: ApproveAddress;
  readonly signal?: AbortSignal;
}

export interface TlsSettings {
  /** PEM bundle that replaces the built-in roots; null: the built-in roots of Node. */
  readonly ca: string | null;
}

const MAX_TIMEOUT_MS = 600_000;
const MAX_CA_LENGTH = 65_536;
/** A destroyed socket emits `close` in the next turns of the event loop; this is only a guard against waiting forever. */
const CLOSE_WAIT_MS = 250;

const noop = (): void => undefined;

/** Certificates of a PEM bundle are parsed here, so that a broken CA is reported as such. */
export function assertCa(ca: string | null): void {
  if (ca === null) return;
  if (typeof ca !== 'string' || ca.length > MAX_CA_LENGTH) throw new CheckFailure('options_invalid', { field: 'ca' });
  const blocks = ca.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0) throw new CheckFailure('options_invalid', { field: 'ca' });
  try {
    for (const block of blocks) new X509Certificate(block);
  } catch {
    throw new CheckFailure('options_invalid', { field: 'ca' });
  }
}

export class Scope {
  private readonly controller = new AbortController();
  private readonly sockets = new Set<net.Socket>();
  private readonly approve: ApproveAddress;
  private readonly outer: AbortSignal | undefined;
  private readonly timer: NodeJS.Timeout;
  private readonly deadline: number;
  private readonly stopped: Promise<never>;
  private readonly onOuterAbort = (): void => this.stop(new CheckFailure('aborted'));
  private reject: (failure: CheckFailure) => void = noop;
  private over = false;

  constructor(options: RunOptions) {
    const { timeoutMs } = options;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new CheckFailure('options_invalid', { field: 'timeoutMs' });
    }
    if (typeof options.approve !== 'function') throw new CheckFailure('options_invalid', { field: 'approve' });
    this.approve = options.approve;
    this.outer = options.signal;
    this.stopped = new Promise<never>((_resolve, reject) => {
      this.reject = reject;
    });
    this.stopped.catch(noop);
    this.deadline = performance.now() + timeoutMs;
    this.timer = setTimeout(() => this.stop(new CheckFailure('timeout', { timeout_ms: timeoutMs })), timeoutMs);
    if (this.outer?.aborted === true) this.onOuterAbort();
    else this.outer?.addEventListener('abort', this.onOuterAbort, { once: true });
  }

  /** The deadline or the abort has come, or the run is closed: nothing new may be started. */
  get ended(): boolean {
    return this.over;
  }

  /** Lets the event loop turn between two pieces of work, so that the deadline and the abort can come; then throws. */
  turn(): Promise<void> {
    return this.race(new Promise<void>((resolve) => setImmediate(resolve)));
  }

  remainingMs(): number {
    return Math.max(0, Math.floor(this.deadline - performance.now()));
  }

  /** The value of `work`, unless the deadline or the abort comes first; `work` itself is not trusted to stop. */
  race<T>(work: Promise<T>): Promise<T> {
    work.catch(noop);
    return Promise.race([this.stopped, work]);
  }

  /** Like `race` with a shorter limit of its own. */
  async within<T>(ms: number, work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new CheckFailure('timeout', { timeout_ms: ms })), ms);
    });
    try {
      return await this.race(Promise.race([limit, work]));
    } finally {
      clearTimeout(timer);
    }
  }

  /** A connected (and, with TLS, verified) socket. `cancelled` gives up a single attempt without ending the run. */
  async connect(wanted: Target, settings: TlsSettings | null, cancelled?: AbortSignal): Promise<net.Socket> {
    const givenUp = (): boolean => this.over || cancelled?.aborted === true;
    if (givenUp()) throw new CheckFailure('aborted');
    // One name for the approval, for SNI and for the certificate: the root dot is not part of it.
    const target: Target = { host: wanted.host.replace(/\.$/, ''), port: wanted.port };
    const address = await this.approved(target);
    if (givenUp()) throw new CheckFailure('aborted');
    // The address is an IP literal: no second DNS lookup can replace what was approved.
    const socket =
      settings === null
        ? net.connect({ host: address, port: target.port, noDelay: true })
        : this.connectTls(address, target, settings);
    this.track(socket);
    const give = (): void => void socket.destroy();
    cancelled?.addEventListener('abort', give, { once: true });
    await this.race(
      new Promise<void>((resolve, reject) => {
        socket.once(settings === null ? 'connect' : 'secureConnect', () => resolve());
        socket.once('error', (error) => {
          const failure = networkFailure(error);
          // OpenSSL has more reasons against a certificate than are listed (UNSPECIFIED, for example).
          reject(settings !== null && failure.code === 'connect_failed' ? new CheckFailure('tls_failed') : failure);
        });
        socket.once('close', () => reject(new CheckFailure('connection_closed')));
      }),
    );
    return socket;
  }

  private async approved(target: Target): Promise<string> {
    let address: unknown;
    try {
      // The async wrapper turns a synchronous throw of the hook into a rejection.
      address = await this.race((async () => this.approve(target, this.controller.signal))());
    } catch (error) {
      if (this.over && error instanceof CheckFailure) throw error;
      throw new CheckFailure('address_unavailable');
    }
    if (address === null) throw new CheckFailure('address_refused');
    // An empty or non-literal answer would make Node resolve a name of its own.
    if (typeof address !== 'string' || net.isIP(address) === 0) throw new CheckFailure('address_unavailable');
    return address;
  }

  private connectTls(address: string, target: Target, settings: TlsSettings): tls.TLSSocket {
    const name = target.host;
    let socket: tls.TLSSocket;
    try {
      socket = tls.connect({
        host: address,
        port: target.port,
        servername: net.isIP(name) === 0 ? name : '',
        ...(settings.ca === null ? {} : { ca: settings.ca }),
        // Explicit: otherwise NODE_TLS_REJECT_UNAUTHORIZED of the process would decide.
        rejectUnauthorized: true,
        // Question for the owner: with TLS 1.2 the server may choose a DHE key exchange with a large group, which costs time of
        // the main thread before its certificate is looked at. Not changed here: it needs a list of ciphers or TLS 1.3 only.
        minVersion: 'TLSv1.2',
        // The certificate must be of the configured name, not of the approved address. It runs inside a socket event,
        // where a throw (a certificate that cannot be read) would end the process.
        checkServerIdentity: (_host, certificate) => {
          try {
            return tls.checkServerIdentity(name, certificate);
          } catch {
            return new CheckFailure('tls_verify_failed');
          }
        },
      });
    } catch {
      throw new CheckFailure('tls_failed');
    }
    // Node reads the certificate in the same event; one that cannot be read has no names, so it matches nothing.
    const read = socket.getPeerCertificate.bind(socket);
    const guarded = (detailed?: boolean): tls.PeerCertificate | Record<string, never> => {
      try {
        return detailed === true ? read(true) : read(false);
      } catch {
        return {};
      }
    };
    Object.defineProperty(socket, 'getPeerCertificate', { value: guarded });
    return socket;
  }

  private track(socket: net.Socket): void {
    this.sockets.add(socket);
    // A socket without an error listener would end the process.
    socket.on('error', noop);
    socket.once('close', () => this.sockets.delete(socket));
  }

  private stop(failure: CheckFailure): void {
    if (this.over) return;
    this.over = true;
    this.reject(failure);
    this.controller.abort();
    for (const socket of this.sockets) socket.destroy();
  }

  /** Ends the run: timer, abort listener and every socket. Resolves when the sockets are closed. */
  async close(): Promise<void> {
    clearTimeout(this.timer);
    this.outer?.removeEventListener('abort', this.onOuterAbort);
    this.stop(new CheckFailure('aborted'));
    const open = [...this.sockets];
    if (open.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(open.map((socket) => new Promise<void>((resolve) => socket.once('close', () => resolve())))),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }
}

/** Runs `work` in a scope that is closed before the result is returned. */
export async function inScope<T>(options: RunOptions, work: (scope: Scope) => Promise<T>): Promise<T> {
  const scope = new Scope(options);
  try {
    return await scope.race((async () => work(scope))());
  } finally {
    await scope.close();
  }
}
