// Who was paged (T-380): the record the analytics count the on-call load from (GET /analytics oncall_load, GET /analytics/records pages).
// The fan-out of an incident message writes one incident_pages row per member it planned a personal delivery for, in the same
// transaction as the deliveries, so the record and the deliveries are both there or both missing. The key is (company, message, person)
// with ON CONFLICT DO NOTHING: a fan-out that runs again (a lost result, a redelivered claim, a second worker) writes no page twice.
// Ids and a time only: never a channel, an address or a text.
import type { Audience, Delivery } from './payload.ts';
import type { Query } from './rows.ts';

/**
 * The audiences of an incident message that page people (T-380, owner 2026-12-21): the first notice, the repeats, the escalation steps,
 * a severity raise and the admins page of a broken policy copy. A `recovery` is the all-clear, not a call, and is never recorded; a
 * `round_invalid` page has no incident and is not an incident message.
 */
export const PAGE_AUDIENCES: readonly Audience[] = Object.freeze(['step0', 'repeat', 'escalation', 'incident', 'admins'] as const);

export const isPage = (audience: Audience): boolean => PAGE_AUDIENCES.includes(audience);

export interface PlannedPage {
  readonly userId: string;
  /** When the person's phone rings: the earliest due time of their deliveries of this message (quiet hours move it). */
  readonly atMs: number;
}

/**
 * The people of a plan with a personal delivery, each once, with the earliest due time of their deliveries (a delivery due at once is
 * due at `decidedAtMs`, the decision instant of the message). Company channels name nobody and are not pages of a person. Sorted by
 * user id (the order the memberships are locked in).
 */
export function plannedPages(deliveries: readonly { readonly payload: Delivery; readonly dueAtMs: number | null }[], decidedAtMs: number): PlannedPage[] {
  if (!Number.isFinite(decidedAtMs)) return [];
  const earliest = new Map<string, number>();
  for (const { payload, dueAtMs } of deliveries) {
    if (payload.target.type !== 'contact') continue;
    const at = dueAtMs !== null && Number.isFinite(dueAtMs) && dueAtMs > decidedAtMs ? dueAtMs : decidedAtMs;
    const known = earliest.get(payload.target.userId);
    if (known === undefined || at < known) earliest.set(payload.target.userId, at);
  }
  return [...earliest]
    .map(([userId, atMs]) => ({ userId, atMs }))
    .sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
}

export interface PageWrite {
  readonly orgId: string;
  /** The outbox id of the message that was fanned out (a bigint as a string). */
  readonly messageId: string;
  readonly incidentId: string;
  readonly pages: readonly PlannedPage[];
}

/** The largest bigint of Postgres: an outbox id is 1..this. */
const MAX_BIGINT = BigInt('9223372036854775807');
/** An outbox id as the database gives it (a bigint as a string): digits without a leading zero, within 1..2^63-1. */
export const isOutboxId = (id: string): boolean => /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= MAX_BIGINT;

const CODE = /^[A-Za-z0-9_]{1,64}$/;
const SQL_STATE = /^[0-9A-Z]{5}$/;

/**
 * A failed record of pages, as it is logged: the code of the error only (a DbError code of @dozor/database such as permission_denied, else
 * the name of the error) and the SQLSTATE when there is one (a DbError of a state it has no name for is `unknown`), never its message,
 * values or the stack of the cause.
 */
export class PageRecordError extends Error {
  override readonly name = 'PageRecordError';
  readonly code: string;
  readonly sqlState: string | null;

  private constructor(code: string, sqlState: string | null) {
    super('the record of who was paged failed');
    this.code = code;
    this.sqlState = sqlState;
  }

  static of(error: unknown): PageRecordError {
    const code: unknown = error instanceof Error ? Reflect.get(error, 'code') : undefined;
    const state: unknown = error instanceof Error ? Reflect.get(error, 'sqlState') : undefined;
    const sqlState = typeof state === 'string' && SQL_STATE.test(state) ? state : null;
    if (typeof code === 'string' && CODE.test(code)) return new PageRecordError(code, sqlState);
    return new PageRecordError(error instanceof Error && CODE.test(error.name) ? error.name : 'unknown', sqlState);
  }
}

/**
 * Records the pages in the transaction of the fan-out (dozor_app, app.org_id set). The company, the incident and the memberships are
 * share-locked first (backend rules: every insert that references orgs or memberships takes FOR KEY SHARE), so a member who leaves
 * meanwhile is simply not recorded instead of failing the page of everyone else; an incident that is gone records nothing.
 * Returns how many rows are new (0 when the fan-out ran before).
 */
export async function recordPages(query: Query, write: PageWrite): Promise<number> {
  if (write.pages.length === 0) return 0;
  if (!isOutboxId(write.messageId)) throw new RangeError('recordPages: not an outbox id');
  await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [write.orgId]);
  const incident = await query('SELECT id FROM incidents WHERE org_id = $1 AND id = $2 FOR KEY SHARE', [write.orgId, write.incidentId]);
  if (incident.length === 0) return 0;
  const members = await query(
    'SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = ANY ($2::uuid[]) ORDER BY user_id FOR KEY SHARE',
    [write.orgId, write.pages.map((page) => page.userId)],
  );
  const present = new Set(members.map((row) => String(row['user_id'])));
  const pages = write.pages.filter((page) => present.has(page.userId));
  if (pages.length === 0) return 0;
  // The two arrays have the same length, so the two unnest of the select list go side by side (one row per page). A FROM with a column
  // list (`AS p (user_id, at)`) is read as a call by the SQL guard of @dozor/database.
  const inserted = await query(
    `INSERT INTO incident_pages (org_id, message_id, user_id, incident_id, at)
     SELECT $1, $2::bigint, unnest($4::uuid[]), $3, unnest($5::timestamptz[])
     ON CONFLICT (org_id, message_id, user_id) DO NOTHING
     RETURNING user_id`,
    [write.orgId, write.messageId, write.incidentId, pages.map((page) => page.userId), pages.map((page) => new Date(page.atMs).toISOString())],
  );
  return inserted.length;
}
