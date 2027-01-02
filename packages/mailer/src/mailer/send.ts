import dns from 'node:dns';
import net from 'node:net';
import MailComposer from 'nodemailer/lib/mail-composer';
import type { MailerConfig } from './config.ts';
import { MailerError } from './errors.ts';
import { encodeSubject, type CheckedMessage } from './message.ts';
import { deliver, type Progress } from './smtp.ts';
import { DialogueError, Wire, type Failure } from './wire.ts';

export interface SendResult {
  readonly status: 'sent';
  readonly messageId: string;
  readonly kind: CheckedMessage['kind'];
}

export type Resolver = (host: string) => Promise<string>;

/** The first address of the host, IPv4 first. No cache. */
export const systemResolver: Resolver = async (host) => {
  const found = await dns.promises.lookup(host, { all: true, verbatim: true });
  const ordered = [...found.filter((entry) => entry.family === 4), ...found.filter((entry) => entry.family !== 4)];
  const first = ordered[0];
  if (first === undefined) throw new Error('no address');
  return first.address;
};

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
        text: message.text,
        ...(message.html === undefined ? {} : { html: message.html }),
        messageId: message.messageId,
        // T-564: the thread of a follow-up; checked Message-IDs only (checkMessage), absent when the message has none.
        ...(message.inReplyTo === undefined ? {} : { inReplyTo: message.inReplyTo }),
        ...(message.references.length === 0 ? {} : { references: [...message.references] }),
        // The only headers beyond the generated ones. The subject is encoded here and taken by the library as it is.
        headers: { Subject: { prepared: true, value: encodeSubject(message.subject) }, 'Auto-Submitted': 'auto-generated' },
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

export interface SendEnv {
  readonly config: MailerConfig;
  readonly resolve: Resolver;
  readonly signal: AbortSignal;
  /** The end of the total time on the clock of `performance.now()`. */
  readonly until: number;
  /** Tells why the signal fired: the caller aborted or the mailer was closed. */
  readonly abortCode: () => 'aborted' | 'mailer_closed';
}

async function addressOf(env: SendEnv): Promise<string> {
  const { host } = env.config;
  if (net.isIP(host) !== 0) return host;
  const address: unknown = await env.resolve(host);
  if (typeof address !== 'string' || net.isIP(address) === 0) throw new Error('not an address');
  return address;
}

/**
 * One send on its own connection, which is closed (sockets and timers gone) before the promise settles. The connection is
 * built from the frozen config of this mailer only, so a message cannot leave on a connection with another configuration.
 * Rejects with a `MailerError` only.
 */
export async function sendOnce(env: SendEnv, message: CheckedMessage, raw: Buffer): Promise<SendResult> {
  const { config } = env;
  const { messageId, kind } = message;
  const wire = new Wire(config.limits.maxServerResponseBytes);
  const progress: Progress = { stage: 'connect', bodyStarted: false };

  const failed = (failure: Failure): MailerError =>
    new MailerError(failure.code, {
      outcome: progress.bodyStarted && failure.definite !== true ? 'unknown' : failure.outcome,
      ...(failure.scope === undefined ? {} : { scope: failure.scope }),
      stage: progress.stage,
      messageId,
      kind,
      ...(failure.smtpStatus === undefined ? {} : { smtpStatus: failure.smtpStatus }),
    });

  const onDeadline = (): void => wire.fail({ code: 'timeout', outcome: 'temporary' });
  const onAbort = (): void => wire.fail({ code: env.abortCode(), outcome: 'temporary' });
  const left = env.until - performance.now();
  const deadline = setTimeout(onDeadline, Math.max(1, Math.ceil(left)));
  env.signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (env.signal.aborted) onAbort();
    else if (left <= 0) onDeadline();
    await deliver(wire, config, message, raw, () => addressOf(env), progress);
    return { status: 'sent', messageId, kind };
  } catch (error) {
    throw failed(error instanceof DialogueError ? error.failure : { code: 'internal_error', outcome: 'temporary' });
  } finally {
    clearTimeout(deadline);
    env.signal.removeEventListener('abort', onAbort);
    await wire.close();
  }
}
