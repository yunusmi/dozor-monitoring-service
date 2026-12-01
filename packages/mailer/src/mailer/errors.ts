/** What the caller may do with a failed send. */
export type Outcome =
  /** Nothing was handed to the server: sending again is safe. */
  | 'temporary'
  /** The server or the input refuses for good: do not retry until something changes. */
  | 'permanent'
  /**
   * The message body was (or may have been) transferred and the answer was lost or never came. The mail may have been
   * delivered: do not send it again blindly. The caller keeps the same Message-ID for every attempt of one notification.
   */
  | 'unknown';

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

export interface MailerErrorDetails {
  readonly outcome: Outcome;
  readonly stage: Stage;
  /** Name of the refused input, for example `to` or `timeouts.totalTimeoutMs`; never its value. */
  readonly field?: string;
  /** Three-digit SMTP status of a server refusal. */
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
    this.stage = details.stage;
    if (details.field !== undefined) this.field = details.field;
    if (details.smtpStatus !== undefined) this.smtpStatus = details.smtpStatus;
    if (details.messageId !== undefined) this.messageId = details.messageId;
    if (details.kind !== undefined) this.kind = details.kind;
  }
}
