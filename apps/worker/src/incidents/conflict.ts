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

/** Conflicts in a row before the work is given up (the caller then retries it later: the job is deferred, the sweep comes again). */
export const MAX_CONFLICT_ATTEMPTS = 5;

/**
 * Runs `attempt` (one whole transaction) again after a conflict: everything of the failed one was rolled back, so the next one reads
 * the rows anew and decides again. Other errors and the last conflict are thrown.
 */
export async function retryOnConflict<T>(
  attempt: () => Promise<T>,
  onConflict: (conflict: EngineConflict, attempt: number) => void = () => undefined,
  attempts = MAX_CONFLICT_ATTEMPTS,
): Promise<T> {
  for (let n = 1; ; n += 1) {
    try {
      return await attempt();
    } catch (error) {
      const conflict = asConflict(error);
      if (conflict === null || n >= attempts) throw conflict ?? error;
      onConflict(conflict, n);
    }
  }
}
