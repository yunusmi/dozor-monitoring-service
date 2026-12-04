// Structured log lines (one JSON object per line), the same shape as the API's: every value goes through the redaction of
// @dozor/crypto, and an error is described by name, code, message and stack only (a driver error carries the row).
import { redact } from '@dozor/crypto/redact';

export type LogLevel = 'info' | 'warn' | 'error';

export interface Logger {
  info(event: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
  error(event: string, error: unknown, fields?: Readonly<Record<string, unknown>>): void;
}

export type LogSink = (level: LogLevel, line: string) => void;

const defaultSink: LogSink = (level, line) => {
  (level === 'info' ? process.stdout : process.stderr).write(`${line}\n`);
};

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
      line = JSON.stringify({ level, at: now().toISOString(), service: 'worker', ...record });
    } catch {
      line = JSON.stringify({ level, at: now().toISOString(), service: 'worker', event: 'log.unserialisable' });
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
    error(event, error, fields = {}) {
      write('error', { event, error: redact(describeError(error)), fields: redact(fields) });
    },
  };
}

/** A logger that drops everything (tests). */
export const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
