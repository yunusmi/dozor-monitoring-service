// Warnings about permanent problems of stored objects (malformed digest settings, a schedule core cannot read, an SLO with a 100% target)
// are logged once per process, object and version, not on every pass of a job: a pass every minute would repeat them a thousand times a
// day. The version is the updated_at of the row, so a change of the object that keeps it broken is reported again. Bounded: the oldest
// entries are forgotten first (a forgotten one is logged again at its next pass, never lost).
import type { Logger } from '../../logger.ts';

export const ONCE_LOG_MAX = 10_000;

export class OnceLog {
  readonly #logger: Logger;
  readonly #max: number;
  readonly #seen = new Set<string>();

  constructor(logger: Logger, max = ONCE_LOG_MAX) {
    if (!Number.isSafeInteger(max) || max < 1) throw new RangeError('the once log needs a positive size');
    this.#logger = logger;
    this.#max = max;
  }

  /**
   * Logs `event` with `fields` unless it was logged for this object and version before. `object` names the object (company and id),
   * `version` its updated_at in ms (null when unknown: then logged once per object). Returns whether it logged.
   */
  warn(event: string, object: string, version: number | null, fields: Readonly<Record<string, unknown>>): boolean {
    const key = `${event}|${object}|${version === null ? '' : String(version)}`;
    if (this.#seen.has(key)) return false;
    if (this.#seen.size >= this.#max) {
      const oldest = this.#seen.values().next();
      if (oldest.done !== true) this.#seen.delete(oldest.value);
    }
    this.#seen.add(key);
    this.#logger.warn(event, fields);
    return true;
  }
}

/** updated_at of a row in ms, or null when it is not a time. */
export function versionOf(value: unknown): number | null {
  return value instanceof Date && Number.isSafeInteger(value.getTime()) ? value.getTime() : null;
}
