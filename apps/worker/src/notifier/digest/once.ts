// A send that happens once across workers (T-310 scheduled_sends, SCHEMA_P23 section 4): the row of the send and its outbox row are written
// by ONE statement in the transaction of the company scope. `ON CONFLICT DO NOTHING` makes a second writer of the same key wait for the
// first one's transaction and then write nothing: two workers, a redelivered pass or a restart send once.
import type { Query } from '../core/rows.ts';
import type { DigestNotify, ShiftReminder, SloBurn } from './payload.ts';

export type ScheduledKind = 'digest' | 'shift_reminder' | 'slo_burn';

/** The CHECK of scheduled_sends.key. */
export const MAX_KEY_LENGTH = 200;

/** $1 org, $2 kind, $3 key, $4 payload (jsonb). One row back: this call wrote both rows; none: the send was made before. */
export const SEND_ONCE_SQL = `WITH claimed AS (
  INSERT INTO scheduled_sends (org_id, kind, key) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING org_id)
INSERT INTO outbox (org_id, kind, payload) SELECT org_id, 'notify', $4::jsonb FROM claimed RETURNING id::text AS id`;

const SOURCE_OF: Readonly<Record<ScheduledKind, string>> = { digest: 'digest', shift_reminder: 'shift_reminder', slo_burn: 'slo_burn' };

/**
 * Writes the send `kind`/`key` and its outbox row, unless it was written before. Returns the outbox id, or null when it was sent already
 * or the company is gone. The payload must have been built by its builder (payload.ts); its source must be the kind.
 */
export async function sendOnce(query: Query, orgId: string, kind: ScheduledKind, key: string, payload: DigestNotify | ShiftReminder | SloBurn): Promise<string | null> {
  if (key.length < 1 || key.length > MAX_KEY_LENGTH) throw new RangeError('a scheduled send key of a bad length');
  if (payload.source !== SOURCE_OF[kind]) throw new TypeError('the payload is not of the kind of the send');
  // Every insert that references orgs takes FOR KEY SHARE on the row (backend rules); a company deleted meanwhile gets nothing.
  const company = await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
  if (company.length === 0) return null;
  const rows = await query(SEND_ONCE_SQL, [orgId, kind, key, JSON.stringify(payload)]);
  if (rows.length > 1) throw new Error('a once-only send wrote more than one row');
  const id = rows[0]?.['id'];
  if (rows.length === 1 && typeof id !== 'string') throw new Error('the database gave no outbox id');
  return typeof id === 'string' ? id : null;
}

/** Whether the send was written before (a cheap look before the content of a digest is gathered; sendOnce decides). */
export async function sentBefore(query: Query, orgId: string, kind: ScheduledKind, key: string): Promise<boolean> {
  const rows = await query('SELECT 1 AS sent FROM scheduled_sends WHERE org_id = $1 AND kind = $2 AND key = $3', [orgId, kind, key]);
  return rows.length > 0;
}

/** The digest of the local date `date` (YYYY-MM-DD in the zone of the settings). */
export function digestKey(date: string): string {
  return date;
}

/** One shift of one person in one layer of one schedule, by its start. */
export function reminderKey(scheduleId: string, layer: 'primary' | 'secondary', userId: string, shiftStartMs: number): string {
  return `${scheduleId}:${layer}:${userId}:${String(shiftStartMs)}`;
}

/** One rule of one SLO in one bucket of the rule's window. */
export function burnKey(sloId: string, ruleId: string, bucketStartMs: number): string {
  return `${sloId}:${ruleId}:${String(bucketStartMs)}`;
}
