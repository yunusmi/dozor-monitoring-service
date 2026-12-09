// Environments (Q-65): how long an archived environment can be restored. The one value the API archive and restore, the list of archived
// environments and the scope janitor of the worker share; callers compare on the database clock, this file only does the arithmetic.
import { DAY } from '../time/index.ts';

/** How long an archived environment can be restored, in days (Q-65 (5)). */
export const RESTORE_DAYS = 30;

/** The restore window in milliseconds. Inclusive: exactly `RESTORE_MS` after the archive a restore still works. */
export const RESTORE_MS = RESTORE_DAYS * DAY;

/** The restore window in whole seconds, for an SQL interval (`make_interval(secs => ...)`). */
export const RESTORE_S = RESTORE_MS / 1000;

const instant = (ms: number): boolean => typeof ms === 'number' && Number.isFinite(ms);

/**
 * Whether an environment archived at `archivedAtMs` can still be restored at `nowMs` (epoch ms): up to and including
 * `archivedAtMs + RESTORE_MS`. A time that is not a finite number is never restorable (closed, not open).
 */
export function isRestorable(archivedAtMs: number, nowMs: number): boolean {
  if (!instant(archivedAtMs) || !instant(nowMs)) return false;
  return nowMs - archivedAtMs <= RESTORE_MS;
}

/** The last instant (epoch ms) a restore of an environment archived at `archivedAtMs` works; throws RangeError for a non-finite time. */
export function restorableUntil(archivedAtMs: number): number {
  if (!instant(archivedAtMs)) throw new RangeError('archivedAtMs must be a finite epoch time');
  return archivedAtMs + RESTORE_MS;
}
