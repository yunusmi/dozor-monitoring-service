/** What the caller may do with a failed send. */
export type Outcome =
  /** The server does not have the message (nothing was handed over, or it refused it for now): sending again is safe. */
  | 'temporary'
  /** The server or the input refuses for good: do not retry until something changes. */
  | 'permanent'
  /**
   * The message body was (or may have been) transferred and the answer was lost or never came. The mail may have been
   * delivered: do not send it again blindly. The caller keeps the same Message-ID for every attempt of one notification.
   * Also unknown, although the server may have meant it: any answer before the final dot (a 5xx "over quota" in mid-body), and any
   * result when QUIT is answered out of step. If every mail is unknown, look at what the server answers to QUIT: after a success
   * anything but one 2xx reply, after a refusal anything but 221, makes the result unknown.
   */
  | 'unknown';

/**
 * What the failure is about, whatever its outcome:
 * - `message`: this message or this recipient; another message may pass.
 * - `server`: the mail server, the way to it, or our configuration and account on it (an expired certificate, a refused password,
 *   a relay that refuses this client). It may concern other messages too, but it is a hint and not a finding: some servers refuse
 *   one recipient with the same answer (x.7.x at RCPT is also a policy of the recipient or greylisting). It must not stop the mail
 *   of others on the basis of one recipient: whoever can choose an address could silence everybody.
 * - `local`: this process (closed, busy, aborted, a bug); the server was not at fault.
 */
export type Scope = 'message' | 'server' | 'local';

export type MailerErrorCode =
  | 'invalid_config'
  | 'invalid_message'
  | 'mailer_closed'
  | 'busy'
  | 'aborted'
  | 'timeout'
  | 'dns_failed'
  | 'connection_failed'
  | 'tls_failed'
  | 'auth_failed'
  | 'rejected'
  | 'message_too_large'
  | 'protocol_error'
  | 'internal_error';

export type Stage = 'config' | 'validate' | 'connect' | 'auth' | 'envelope' | 'data';

const TEXT: Record<MailerErrorCode, string> = {
  invalid_config: 'The mailer configuration is invalid',
  invalid_message: 'The message is refused before sending',
  mailer_closed: 'The mailer is closed',
  busy: 'Too many sends are running',
  aborted: 'The send was aborted',
  timeout: 'The send ran out of time',
  dns_failed: 'The mail host could not be resolved',
  connection_failed: 'The connection to the mail server failed',
  tls_failed: 'A secure connection to the mail server could not be established',
  auth_failed: 'The mail server did not accept the credentials',
  rejected: 'The mail server refused the message',
  message_too_large: 'The message is larger than the mail server accepts',
  protocol_error: 'The mail server broke the protocol',
  internal_error: 'The mailer failed',
};

const SCOPE: Record<MailerErrorCode, Scope> = {
  invalid_config: 'server',
  invalid_message: 'message',
  mailer_closed: 'local',
  busy: 'local',
  aborted: 'local',
  timeout: 'server',
  dns_failed: 'server',
  connection_failed: 'server',
  tls_failed: 'server',
  auth_failed: 'server',
  rejected: 'message',
  message_too_large: 'message',
  protocol_error: 'server',
  internal_error: 'local',
};

export interface MailerErrorDetails {
  readonly outcome: Outcome;
  /** Default: the scope that belongs to the code. */
  readonly scope?: Scope;
  readonly stage: Stage;
  /** Name of the refused input, for example `to` or `timeouts.totalTimeoutMs`; never its value. */
  readonly field?: string;
  /** SMTP status of the refusal of the server: always 400..599. */
  readonly smtpStatus?: number;
  readonly messageId?: string;
  readonly kind?: string;
}

/**
 * The only error the mailer throws. Its text is fixed per code and it keeps no `cause`: the library's own errors carry the
 * recipient, the server's answer and sometimes the credentials, so they are mapped and dropped.
 */
export class MailerError extends Error {
  readonly code: MailerErrorCode;
  readonly outcome: Outcome;
  readonly scope: Scope;
  readonly stage: Stage;
  readonly field?: string;
  readonly smtpStatus?: number;
  readonly messageId?: string;
  readonly kind?: string;

  constructor(code: MailerErrorCode, details: MailerErrorDetails) {
    super(TEXT[code]);
    this.name = 'MailerError';
    this.code = code;
    this.outcome = details.outcome;
    this.scope = details.scope ?? SCOPE[code];
    this.stage = details.stage;
    if (details.field !== undefined) this.field = details.field;
    if (details.smtpStatus !== undefined) this.smtpStatus = details.smtpStatus;
    if (details.messageId !== undefined) this.messageId = details.messageId;
    if (details.kind !== undefined) this.kind = details.kind;
  }
}
