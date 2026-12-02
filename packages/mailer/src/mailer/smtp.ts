// The SMTP dialogue, one command and one reply at a time (PIPELINING is never used, whatever the server offers).
import type { MailerConfig } from './config.ts';
import type { MailerErrorCode, Scope, Stage } from './errors.ts';
import type { CheckedMessage } from './message.ts';
import { DialogueError, type Reply, type Wire } from './wire.ts';

/** Where the dialogue is; read by the caller when it fails. */
export interface Progress {
  stage: Stage;
  /** A byte of the message may have left: only a refusal of the complete message is known to mean "not accepted". */
  bodyStarted: boolean;
}

/** Answers that speak about this client or the server whatever the command was. */
const SERVER_STATUS: ReadonlySet<number> = new Set([421, 454, 500, 501, 502, 503, 504, 530, 534, 535, 538]);

type Step = 'greeting' | 'ehlo' | 'starttls' | 'auth' | 'mail' | 'rcpt' | 'data' | 'final';

/** Does the refusal speak about this message or recipient, or about the server, its state or our account on it? */
function scopeOf(step: Step, reply: Reply): Scope {
  // 501 at RCPT is about the address of one recipient.
  if (step === 'rcpt' && reply.status === 501) return 'message';
  if (SERVER_STATUS.has(reply.status)) return 'server';
  const [, subject, detail] = /^[245]\.([0-9]{1,3})\.([0-9]{1,3})(?: |$)/.exec(reply.lines[0] ?? '') ?? [];
  // 552 and x.3.4 at MAIL: the announced size is too large. Any other answer there is about the sender, that is our configuration.
  if (step === 'mail') return reply.status === 552 || (subject === '3' && detail === '4') ? 'message' : 'server';
  // x.7.x at RCPT is how a relay says that this client may not send through it ("relay access denied"). Only a hint: a policy of
  // the recipient and greylisting say the same.
  if (step === 'rcpt') return subject === '7' ? 'server' : 'message';
  return step === 'data' || step === 'final' ? 'message' : 'server';
}

/**
 * What a reply other than the expected one means. Only 4xx and 5xx are refusals; 503 is about the state of the session and not a
 * refusal for good. Anything else is out of order.
 */
function refusal(step: Step, reply: Reply): DialogueError {
  if (reply.status < 400) return new DialogueError({ code: 'protocol_error', outcome: 'temporary' });
  const codes: Partial<Record<Step, MailerErrorCode>> = { greeting: 'protocol_error', ehlo: 'protocol_error', starttls: 'tls_failed', auth: 'auth_failed' };
  const session = step === 'greeting' || step === 'ehlo';
  return new DialogueError({
    code: codes[step] ?? 'rejected',
    outcome: session || reply.status < 500 || reply.status === 503 ? 'temporary' : 'permanent',
    scope: scopeOf(step, reply),
    smtpStatus: reply.status,
    ...(step === 'final' ? { definite: true as const } : {}),
  });
}

function expect(step: Step, reply: Reply, status: number, other = status): Reply {
  if (reply.status !== status && reply.status !== other) throw refusal(step, reply);
  return reply;
}

interface Extensions {
  readonly startTls: boolean;
  readonly auth: ReadonlySet<string>;
  /** The largest message the server accepts; undefined: not announced or no limit. */
  readonly size: number | undefined;
}

function readExtensions(reply: Reply): Extensions {
  let startTls = false;
  let size: number | undefined;
  const auth = new Set<string>();
  for (const line of reply.lines.slice(1)) {
    const [keyword = '', ...params] = line.trim().toUpperCase().split(/[ =]+/);
    if (keyword === 'STARTTLS') startTls = true;
    else if (keyword === 'AUTH') for (const mechanism of params) auth.add(mechanism);
    else if (keyword === 'SIZE' && /^[0-9]{1,15}$/.test(params[0] ?? '') && Number(params[0]) > 0) size = Number(params[0]);
  }
  return { startTls, auth, size };
}

/** The body as it goes over the wire: CRLF line ends, dots doubled at the start of a line, the last line ended, no final dot. */
export function encodeBody(raw: Buffer): Buffer {
  const source = raw.toString('latin1');
  // Nothing but 7-bit text leaves: the composer encodes the rest, 8BITMIME and SMTPUTF8 are not used. Should it ever fail to, the
  // same message fails the same way again: permanent.
  if (/[\0\x80-\xff]/.test(source)) throw new DialogueError({ code: 'internal_error', outcome: 'permanent' });
  const text = source.replace(/\r\n|\r|\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
  return Buffer.from(text.endsWith('\r\n') ? text : `${text}\r\n`, 'latin1');
}

const base64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

async function authenticate(wire: Wire, config: MailerConfig, extensions: Extensions): Promise<void> {
  if (config.auth === undefined) return;
  const idle = config.timeouts.idleTimeoutMs;
  const { user, password } = config.auth;
  if (extensions.auth.has('PLAIN')) {
    expect('auth', await wire.command(`AUTH PLAIN ${base64(`\u0000${user}\u0000${password.reveal()}`)}`, idle), 235);
  } else if (extensions.auth.has('LOGIN')) {
    expect('auth', await wire.command('AUTH LOGIN', idle), 334);
    expect('auth', await wire.command(base64(user), idle), 334);
    expect('auth', await wire.command(base64(password.reveal()), idle), 235);
  } else {
    throw new DialogueError({ code: 'auth_failed', outcome: 'permanent' });
  }
}

/** Connects, upgrades to TLS as the mode demands and reads the extensions. */
async function open(wire: Wire, config: MailerConfig, resolve: () => Promise<string>): Promise<Extensions> {
  const { timeouts } = config;
  const tlsOptions = { host: config.host, ...(config.tlsCa === undefined ? {} : { ca: config.tlsCa }) };
  const until = performance.now() + timeouts.connectTimeoutMs;
  const address = await wire.wait<string>(timeouts.connectTimeoutMs, (done) => {
    resolve().then(done, () => wire.fail({ code: 'dns_failed', outcome: 'temporary' }));
  });
  await wire.connect(address, config.port, Math.max(1, Math.ceil(until - performance.now())));
  if (config.tlsMode === 'tls') await wire.startTls(tlsOptions, timeouts.greetingTimeoutMs);
  expect('greeting', await wire.reply(timeouts.greetingTimeoutMs, false), 220);
  const hello = async (): Promise<Extensions> =>
    readExtensions(expect('ehlo', await wire.command(`EHLO ${config.clientName}`, timeouts.idleTimeoutMs), 250));
  const extensions = await hello();
  if (config.tlsMode !== 'starttls') return extensions;
  if (!extensions.startTls) throw new DialogueError({ code: 'tls_failed', outcome: 'permanent' });
  expect('starttls', await wire.command('STARTTLS', timeouts.idleTimeoutMs), 220);
  await wire.startTls(tlsOptions, timeouts.greetingTimeoutMs);
  // What the server said before TLS counts for nothing.
  return hello();
}

/**
 * Says goodbye and checks that the answers were not shifted: a server in step answers QUIT with 221. Any other answer belongs
 * to an earlier command, so the answer taken for the decision about the message was not that decision. No answer at all (the
 * connection closed, the time was up) says nothing and changes nothing.
 * After a success some servers say goodbye with another 2xx. That may also be the answer of an earlier command, so it counts only
 * when nothing but the real goodbye follows it: in a shifted dialogue the decision about the message would still come.
 * What remains: a server that sends an answer out of turn and then decides later than `closeTimeoutMs` is not caught; no finite
 * wait can catch it.
 */
async function inStep(wire: Wire, config: MailerConfig, final: Reply): Promise<boolean> {
  try {
    let reply = await wire.command('QUIT', config.timeouts.closeTimeoutMs);
    if (final.status === 250 && reply.status >= 200 && reply.status <= 299 && reply.status !== 221) {
      reply = await wire.reply(config.timeouts.closeTimeoutMs);
    }
    return reply.status === 221 && !wire.violated;
  } catch {
    return !wire.violated;
  }
}

/** Resolves when the server accepted the complete message; rejects with a `DialogueError`. */
export async function deliver(
  wire: Wire,
  config: MailerConfig,
  message: CheckedMessage,
  raw: Buffer,
  resolve: () => Promise<string>,
  progress: Progress,
): Promise<void> {
  const idle = config.timeouts.idleTimeoutMs;
  const body = encodeBody(raw);
  const extensions = await open(wire, config, resolve);
  if (config.tlsMode !== 'plain-loopback' && !wire.secure) throw new DialogueError({ code: 'tls_failed', outcome: 'permanent' });
  progress.stage = 'auth';
  await authenticate(wire, config, extensions);
  progress.stage = 'envelope';
  if (extensions.size !== undefined && raw.length > extensions.size) throw new DialogueError({ code: 'message_too_large', outcome: 'permanent' });
  const size = extensions.size === undefined ? '' : ` SIZE=${raw.length}`;
  expect('mail', await wire.command(`MAIL FROM:<${config.from}>${size}`, idle), 250);
  expect('rcpt', await wire.command(`RCPT TO:<${message.to}>`, idle), 250, 251); // 251: accepted and forwarded
  expect('data', await wire.command('DATA', idle), 354);
  if (wire.violated) throw new DialogueError({ code: 'protocol_error', outcome: 'temporary' });

  progress.stage = 'data';
  progress.bodyStarted = true;
  // A byte of the server during the body is out of turn. The final dot is a command of its own: its reply is awaited before the dot
  // leaves, because over TLS Node reports a write as finished only after the answer to it may have come.
  await wire.write(body, idle);
  const final = await wire.command('.', idle);
  // 250 is a success, 4xx and 5xx are refusals, and neither counts unless the dialogue was in step up to its end.
  if (!(await inStep(wire, config, final))) throw new DialogueError({ code: 'protocol_error', outcome: 'temporary' });
  expect('final', final, 250);
}
