// A conflict of the engine (core/incidents types.ts, Expect): another transaction changed a row the decision was made against. It
// means "roll back, read everything again, decide again", never "drop it" and never "apply it anyway".
import { DbError } from '@dozor/database/client';

export class EngineConflict extends Error {
  override readonly name = 'EngineConflict';
  readonly reason: string;

  constructor(reason: string) {
    super(`incident engine conflict: ${reason}`);
    this.reason = reason;
  }
}

/**
 * The database errors that are conflicts: the unique index of one open incident per check and environment, an alert row that was
 * inserted meanwhile, a deadlock and a serialization failure. Everything else (the incident number included: openings of a company
 * are serialised by a lock, so a collision there is a defect) is not.
 */
const CONFLICT_CONSTRAINTS: ReadonlySet<string> = new Set(['one_open_per_check', 'incident_alerts_pkey', 'round_cursors_pkey']);

export function asConflict(error: unknown): EngineConflict | null {
  if (error instanceof EngineConflict) return error;
  if (!(error instanceof DbError)) return null;
  if (error.code === 'deadlock' || error.code === 'serialization_failure') return new EngineConflict(error.code);
  if (error.code === 'unique_violation' && error.constraint !== null && CONFLICT_CONSTRAINTS.has(error.constraint)) {
    return new EngineConflict(error.constraint);
  }
  return null;
}

/**
 * Conflicts in a row before the work is given up. Then everything of the transaction is gone, the result and its round too: the
 * consumer defers the job and runs it again (and finally dead-letters it); a sweep finds nothing of a result that was never stored.
 */
export const MAX_CONFLICT_ATTEMPTS = 5;
/** Base of the jittered pause before the next attempt (attempt n waits up to n times this): two writers that collided part ways. */
export const CONFLICT_BACKOFF_MS = 25;

/**
 * Runs `attempt` (one whole transaction) again after a conflict: everything of the failed one was rolled back, so the next one reads
 * the rows anew and decides again. Other errors and the last conflict are thrown.
 */
export async function retryOnConflict<T>(
  attempt: () => Promise<T>,
  onConflict: (conflict: EngineConflict, attempt: number) => void = () => undefined,
  attempts = MAX_CONFLICT_ATTEMPTS,
  random: () => number = Math.random,
): Promise<T> {
  for (let n = 1; ; n += 1) {
    try {
      return await attempt();
    } catch (error) {
      const conflict = asConflict(error);
      if (conflict === null || n >= attempts) throw conflict ?? error;
      onConflict(conflict, n);
      await new Promise((resolve) => setTimeout(resolve, Math.round(random() * CONFLICT_BACKOFF_MS * n)));
    }
  }
}
