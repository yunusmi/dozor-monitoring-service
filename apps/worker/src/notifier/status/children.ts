// The children of a status message: one `status_email` row per confirmed, not stopped subscriber of a page (email, and since T-381
// telegram and webhook; the sender picks the channel by the subscriber's type when it sends; rss stores no subscriber) whose choice of
// components the message touches, in ONE statement (a page may have many subscribers; the rows are built by the database, read back
// through StatusDeliverySchema by the sender and pinned by the integration test).
// A subscriber who already has a row of the same group gets none (NOT EXISTS on the fan-out index outbox_children_idx), so a fan-out
// or a sweep that runs again writes only what is missing. Two writers of the same group must be serialised by the caller (the page row
// for an update, the window row for maintenance, both NO KEY UPDATE), otherwise both could pass the NOT EXISTS.
// An unconfirmed subscriber, one who stopped, a page with subscriptions switched off: no row, ever.
import type { Query } from '../core/rows.ts';
import { type StatusSubject, StatusSubjectSchema } from './payload.ts';

export interface ChildrenInput {
  readonly orgId: string;
  /** The group of the children: the outbox id of the update row, or maintenanceGroup(). */
  readonly parent: string;
  readonly pageId: string;
  /** Components of the page the message touches; null: the whole page (every subscriber of it). */
  readonly components: readonly string[] | null;
  readonly subject: StatusSubject;
}

/** $1 org, $2 group, $3 page, $4 subject (jsonb), $5 touched components (uuid[], NULL: the whole page). */
export const CHILDREN_SQL = `WITH written AS (
  INSERT INTO outbox (org_id, kind, payload)
  SELECT s.org_id, 'status_email',
         jsonb_build_object('v', 1, 'source', 'delivery', 'parent', $2::text, 'pageId', s.page_id::text, 'subscriberId', s.id::text,
                            'subject', $4::jsonb)
    FROM subscribers AS s
    JOIN status_pages AS p ON p.org_id = s.org_id AND p.id = s.page_id
   WHERE s.org_id = $1 AND s.page_id = $3 AND s.type IN ('email', 'telegram', 'webhook')
     AND s.confirmed_at IS NOT NULL AND s.unsubscribed_at IS NULL
     AND (p.options -> 'subscriptions') IS DISTINCT FROM 'false'::jsonb
     AND ($5::uuid[] IS NULL OR cardinality(s.component_ids) = 0 OR s.component_ids && $5::uuid[])
     AND NOT EXISTS (SELECT 1 FROM outbox AS o
                      WHERE o.org_id = $1 AND o.payload->>'source' = 'delivery' AND o.payload->>'parent' = $2
                        AND o.payload->>'subscriberId' = s.id::text)
  RETURNING 1)
SELECT count(*)::int AS n FROM written`;

/** Writes the missing children; returns how many were written. */
export async function writeStatusChildren(query: Query, input: ChildrenInput): Promise<number> {
  // Written through the schema the sender reads: a subject the sender would refuse never reaches the outbox.
  const subject = StatusSubjectSchema.parse(input.subject);
  // Every insert that references orgs takes FOR KEY SHARE on the row (backend rules).
  await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [input.orgId]);
  const rows = await query(CHILDREN_SQL, [
    input.orgId,
    input.parent,
    input.pageId,
    JSON.stringify(subject),
    input.components === null ? null : [...input.components],
  ]);
  const n = rows[0]?.['n'];
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new Error('the database gave no count of written rows');
  return n;
}
