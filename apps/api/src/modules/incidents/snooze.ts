// POST /incidents/{id}/snooze {minutes} (T-268, T-234): the caller mutes the repeats of one incident to themselves for N minutes
// (BUSINESS_LOGIC 4: a snooze does NOT stop the escalation; the timer, the steps and every other person go on). One row per person and
// incident in incident_snoozes (T-310); a new snooze replaces the end time, shorter or longer. A row whose `until` has passed means
// "not snoozed", so nothing ever deletes one. The notifier's fan-out (apps/worker/src/notifier/core/fanout.ts) reads the rows.
//
// The end time is on the clock of the DATABASE (now() + minutes), the clock the fan-out compares it with, so a skew between the API and
// the database never shortens or stretches a snooze.
import { MAX_SNOOZE_MINUTES } from '@dozor/contracts/incidents';
import { DbError } from '@dozor/database/client';
import { ApiError, FoundationError } from '../../app/index.ts';
import type { Query } from './escalate.ts';

export interface Snoozed {
  readonly until: Date;
}

/** Bounds of the contract, checked again here: a value outside them is a defect of the caller, never written. */
export function isSnoozeMinutes(minutes: unknown): minutes is number {
  return typeof minutes === 'number' && Number.isSafeInteger(minutes) && minutes >= 1 && minutes <= MAX_SNOOZE_MINUTES;
}

/**
 * The upsert (the company row is KEY SHARE and the incident row locked by the caller; the membership of the person is share-locked by
 * the pipeline, or by loadTokenAccess for a token's creator). Returns the stored end time. The row references the membership
 * (org_id, user_id) (T-310): a person who is not a member of the company is refused with 403 `forbidden`, never a 500.
 */
export async function snoozeIncident(query: Query, orgId: string, incidentId: string, userId: string, minutes: number): Promise<Snoozed> {
  if (!isSnoozeMinutes(minutes)) throw new FoundationError('snooze minutes outside the contract bounds');
  const [row] = await upsert(query, orgId, incidentId, userId, minutes);
  const until = row?.['until'];
  if (!(until instanceof Date) || !Number.isFinite(until.getTime())) throw new FoundationError('a snooze upsert returns its end time');
  return { until };
}

async function upsert(query: Query, orgId: string, incidentId: string, userId: string, minutes: number): ReturnType<Query> {
  try {
    return await query(
    `INSERT INTO incident_snoozes (org_id, incident_id, user_id, until) VALUES ($1, $2, $3, now() + make_interval(mins => $4::int))
       ON CONFLICT (org_id, incident_id, user_id) DO UPDATE SET until = EXCLUDED.until
     RETURNING until`,
    [orgId, incidentId, userId, minutes],
    );
  } catch (error) {
    if (error instanceof DbError && error.code === 'foreign_key_violation') throw new ApiError('forbidden', 'only a member of the company can snooze its incidents');
    throw error;
  }
}
