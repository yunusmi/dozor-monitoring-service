// SMTP sender. nodemailer composes the message; the SMTP dialogue is our own (the reason is in wire.ts). Decisions:
//  - No pooling: every send opens its own connection from the frozen config of its mailer and closes it before it returns.
//    Nothing is shared between sends, so a message never goes out on a connection made for another configuration.
//  - No environment, no logging, no module state: the config is an argument. Addresses, subjects, bodies and credentials are
//    never part of an error or a result; failures carry an own code, an outcome and the stage only.
import { setMaxListeners } from 'node:events';
import { validateConfig, type MailerConfig } from './config.ts';
import { MailerError } from './errors.ts';
import { checkMessage, type MailMessage } from './message.ts';
import { buildRaw, sendOnce, systemResolver, type Resolver, type SendResult } from './send.ts';

export { isPlainAddress } from './address.ts';
export { validateConfig, isLoopbackIp, MAX_BODY_BYTES, MAX_SERVER_BYTES, MAX_TIMEOUT_MS } from './config.ts';
export type { MailerConfig, MailerLimits, MailerTimeouts, TlsMode } from './config.ts';
export { MailerError } from './errors.ts';
export type { MailerErrorCode, Outcome, Scope, Stage } from './errors.ts';
export { checkSubject, MAIL_KINDS, MAX_REFERENCES, MAX_SUBJECT_CODE_POINTS } from './message.ts';
export type { MailKind, MailMessage } from './message.ts';
export { Secret, secret } from './secret.ts';
export type { Resolver, SendResult } from './send.ts';

export interface MailerDeps {
  /** Resolves a host name to one IP address. Default: the system resolver, IPv4 first, no cache. */
  readonly resolve?: Resolver;
}

export interface SendOptions {
  /** Aborts the send; the sockets are gone when the promise settles. */
  readonly signal?: AbortSignal;
}

export interface Mailer {
  /**
   * Sends one message to one recipient. Rejects with a `MailerError` only; its `outcome` tells whether sending again is safe
   * (`temporary`), pointless (`permanent`) or unknown (`unknown`: the body was sent and the answer is missing, so the mail may
   * be delivered. Retry with the same `messageId` or not at all). Its `scope` tells a failure of this message or recipient from
   * one of the server or its configuration, which other messages may meet too (a hint: never stop the mail of others on the
   * basis of one recipient).
   */
  send(message: MailMessage, options?: SendOptions): Promise<SendResult>;
  /** Refuses new sends, aborts the running ones and resolves when all their sockets and timers are gone. */
  close(): Promise<void>;
}

export function createMailer(input: MailerConfig, deps: MailerDeps = {}): Mailer {
  const config = validateConfig(input);
  const resolve = deps.resolve ?? systemResolver;
  if (typeof resolve !== 'function') throw new MailerError('invalid_config', { outcome: 'permanent', stage: 'config', field: 'resolve' });
  const closing = new AbortController();
  // Every running send listens; maxConcurrentSends bounds them, so the warning about a leak would be false.
  setMaxListeners(0, closing.signal);
  const running = new Set<Promise<unknown>>();

  const signalFor = (options: SendOptions | undefined): AbortSignal => {
    try {
      const own: unknown = options?.signal;
      if (own === undefined) return closing.signal;
      if (own instanceof AbortSignal) return AbortSignal.any([closing.signal, own]);
    } catch {
      // a property or a proxy that throws: refused like any other value that is not a signal
    }
    throw new MailerError('invalid_message', { outcome: 'permanent', scope: 'local', stage: 'validate', field: 'signal' });
  };

  const send = async (message: MailMessage, options?: SendOptions): Promise<SendResult> => {
    if (closing.signal.aborted) throw new MailerError('mailer_closed', { outcome: 'temporary', stage: 'validate' });
    const checked = checkMessage(message, config.limits.maxBodyBytes);
    if (running.size >= config.limits.maxConcurrentSends) {
      throw new MailerError('busy', { outcome: 'temporary', stage: 'validate', messageId: checked.messageId, kind: checked.kind });
    }
    const signal = signalFor(options);
    const until = performance.now() + config.timeouts.totalTimeoutMs;
    const job = (async (): Promise<SendResult> => {
      const raw = await buildRaw(config, checked);
      return sendOnce({ config, resolve, signal, until, abortCode: () => (closing.signal.aborted ? 'mailer_closed' : 'aborted') }, checked, raw);
    })();
    running.add(job);
    try {
      return await job;
    } finally {
      running.delete(job);
    }
  };

  const close = async (): Promise<void> => {
    closing.abort();
    await Promise.allSettled([...running]);
  };

  return { send, close };
}
