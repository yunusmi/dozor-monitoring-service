// Structured log lines (one JSON object per line). Every value goes through the redaction of @dozor/crypto, and the error and the
// request of one record are redacted in two separate calls: each call has its own budget, so a large request cannot use up the
// budget and blind the log of its own error.
import { redact } from '@dozor/crypto/redact';

export type LogLevel = 'info' | 'warn' | 'error';

/** What a log record may say about a request: no URL (a path can carry a token), no body, no headers, no address. */
export interface RequestSummary {
  readonly requestId: string;
  readonly method: string;
  /** Endpoint id of the contract, or null before a route is known. */
  readonly endpoint: string | null;
  /** The path template of the contract (`/api/v1/services/{id}`), never the path of the request. */
  readonly route: string | null;
  readonly principal?: string;
  readonly status?: number;
  readonly durationMs?: number;
}

export interface Logger {
  info(event: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
  /** `error` and `request` are redacted separately. */
  error(event: string, error: unknown, request?: RequestSummary): void;
}

export type LogSink = (level: LogLevel, line: string) => void;

const defaultSink: LogSink = (level, line) => {
  (level === 'info' ? process.stdout : process.stderr).write(`${line}\n`);
};

/** Name, code, message and stack of an error and of its causes; never other properties (a driver error carries the row). */
export function describeError(error: unknown, depth = 0): Record<string, unknown> {
  if (!(error instanceof Error)) return { thrown: typeof error };
  const code: unknown = Reflect.get(error, 'code');
  const described: Record<string, unknown> = {
    name: error.name,
    message: error.message,
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    stack: error.stack,
  };
  const cause: unknown = Reflect.get(error, 'cause');
  if (cause !== undefined && depth < 3) described['cause'] = describeError(cause, depth + 1);
  return described;
}

export function createLogger(sink: LogSink = defaultSink, now: () => Date = () => new Date()): Logger {
  const write = (level: LogLevel, record: Record<string, unknown>): void => {
    let line: string;
    try {
      line = JSON.stringify({ level, at: now().toISOString(), ...record });
    } catch {
      line = JSON.stringify({ level, at: now().toISOString(), event: 'log.unserialisable' });
    }
    sink(level, line);
  };
  return {
    info(event, fields = {}) {
      write('info', { event, fields: redact(fields) });
    },
    warn(event, fields = {}) {
      write('warn', { event, fields: redact(fields) });
    },
    error(event, error, request) {
      const redactedError = redact(describeError(error));
      const redactedRequest = request === undefined ? undefined : redact(request);
      write('error', { event, error: redactedError, ...(redactedRequest === undefined ? {} : { request: redactedRequest }) });
    },
  };
}
