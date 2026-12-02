// Structured logs: one JSON object per line. Every record goes through the redaction of packages/crypto, and then every
// secret the agent holds (its token, secret values of checks) is replaced by a marker wherever it still appears.
// What callers put into a record: names of events, ids of checks and environments, kinds, codes and counts. Never an address
// of a target, a config or a value of a secret.
import { REDACTED, createRedactor } from './redaction.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Readonly<Record<string, string | number | boolean | null | readonly (string | number)[]>>;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

export interface LoggerOptions {
  readonly sink: (line: string) => void;
  /** Texts that must never appear in a line, whatever the redaction made of the record. Read at every record. */
  readonly secrets: () => Iterable<string>;
  readonly level?: LogLevel;
  readonly now?: () => number;
}

const RANK: Readonly<Record<LogLevel, number>> = { debug: 0, info: 1, warn: 2, error: 3 };
const MAX_LINE = 8192;
const MIN_SECRET = 4;

const redactor = createRedactor({ maxDepth: 4, maxEntries: 50, maxNodes: 500, maxString: 1024 });

function scrub(line: string, secrets: Iterable<string>): string {
  let out = line;
  for (const secret of secrets) {
    if (secret.length < MIN_SECRET) continue;
    // also in the escaped form JSON.stringify gives it
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1)])) {
      if (out.includes(form)) out = out.split(form).join(REDACTED);
    }
  }
  return out;
}

export function createLogger(options: LoggerOptions): Logger {
  const min = RANK[options.level ?? 'info'];
  const now = options.now ?? Date.now;
  const write = (level: LogLevel, event: string, fields: LogFields | undefined): void => {
    if (RANK[level] < min) return;
    try {
      const record = redactor({ ...fields, ts: new Date(now()).toISOString(), level, event });
      let line = scrub(JSON.stringify(record), options.secrets());
      if (line.length > MAX_LINE) line = JSON.stringify({ ts: new Date(now()).toISOString(), level, event, truncated: true });
      options.sink(line);
    } catch {
      // a log line must never break the agent
    }
  };
  return {
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}

/** For tests and for code that runs before the logger exists. */
export const silentLogger: Logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
