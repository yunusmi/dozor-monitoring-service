// The SQL of the channel routes of T-345 (store.ts belongs to T-061 and stays as it is): the delivery counters of the outbox, the
// deletion of a channel with the objects that still name it. Raw statements in the scope of the request, each with `org_id = $1`
// although RLS filters as well (store.ts says why).
//
// Delivery counters. A delivery to a company channel is an outbox row of the notifier's fan-out (apps/worker notifier core payload.ts
// DeliverySchema): kind `notify` or `webhook` (payload.ts readMessage), `payload.source = 'delivery'`, `payload.target = {type:
// 'channel', channelId}`; a personal contact has `target.type = 'contact'`. A mail to a status page subscriber is also
// `source = 'delivery'` but of kind `status_email` (notifier/status/payload.ts): not an alert, never counted (it still counts towards
// the rows read, so the bound holds). The state is the outbox status (pending, sent, failed, expired). The outbox has no index by time or by
// channel, so ONE statement walks the newest `scanRows` rows of the company down its primary key (org_id, id), backwards, and counts
// those created within the window: bounded whatever the size of the outbox. When the oldest row read is still inside the window the
// window held more rows than were read: `truncated`, every number a lower bound. Ids grow with the inserts, so newest-by-id is
// newest-by-creation up to transactions that overlapped.
//
// Deletion (CHANNEL_DELETE): routes name a channel through a foreign key with ON DELETE CASCADE (migration 0002-04), so the schema
// settles them: they go with the channel. Steps of escalation policies name it inside jsonb (`targets`, DATA_MODEL policy_steps, no
// foreign key): DATA_MODEL does not settle what happens, so a named parameter decides, INTERIM `refuse` (409 naming the policies).
import { StoredDataError, type ChannelRecord, type Tenant } from './store.ts';

type Row = Readonly<Record<string, unknown>>;

/**
 * PARAMETER (not in the spec): the window of the G3 counters ("Истекло за 24 ч") and how many of the newest outbox rows of the company
 * one read walks at most. 20,000 rows cover a day of about 800 alerts to 25 recipients each.
 */
export const DELIVERY_STATS = Object.freeze({ windowHours: 24, scanRows: 20_000 });

/**
 * What a deletion does with the objects that still name the channel.
 *  - routes: `detach` (the foreign key of routes is ON DELETE CASCADE, so the schema settles it); `refuse` is the other answer.
 *  - policies: INTERIM `refuse` (DATA_MODEL keeps the targets of a step in jsonb, no foreign key; owner question). Detaching would
 *    rewrite policies of the on-call module (a new version, perhaps a step left with no target), so it is not offered here.
 */
export const CHANNEL_DELETE: { readonly routes: 'detach' | 'refuse'; readonly policies: 'refuse' } = Object.freeze({ routes: 'detach', policies: 'refuse' });
/** How many of the policies that name a channel a refusal names (the message stays short). */
export const MAX_NAMED_POLICIES = 5;

export interface DeliveryCounts {
  readonly queued: number;
  readonly expired: number;
  readonly errors: number;
}

export interface DeliveryRead {
  /** The start of the window, by the database clock. */
  readonly since: Date;
  readonly truncated: boolean;
  /** Counts by channel id; the key null holds every delivery that is not to a company channel (personal contacts). */
  readonly byTarget: ReadonlyMap<string | null, DeliveryCounts>;
}

export interface NamingPolicy {
  readonly id: string;
  readonly name: string;
}

const count = (value: unknown, what: string): number => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new StoredDataError(`${what} is not a count`);
  return n;
};
const time = (value: unknown, what: string): Date => {
  const d = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  if (d === null || !Number.isFinite(d.getTime())) throw new StoredDataError(`${what} is not a time`);
  return d;
};
const str = (value: unknown, what: string): string => {
  if (typeof value !== 'string') throw new StoredDataError(`${what} is not text`);
  return value;
};

/**
 * The rows of the counting statement as one read: every row carries the window start, the number of rows read and the oldest of them
 * (a LEFT JOIN, so there is one row even with no delivery); `target` is a channel id, or null for the deliveries to personal contacts.
 */
export function deliveryReadOf(rows: readonly Row[], scanRows: number): DeliveryRead {
  const first = rows[0];
  if (first === undefined) throw new StoredDataError('the delivery counters returned no row');
  const since = time(first['since'], 'window start');
  const scanned = count(first['scanned'], 'rows read');
  const oldest = first['oldest'] === null ? null : time(first['oldest'], 'oldest row');
  const byTarget = new Map<string | null, DeliveryCounts>();
  for (const row of rows) {
    // the LEFT JOIN gives a row with no counts when the window has no delivery
    if (row['queued'] === null && row['expired'] === null && row['errors'] === null) continue;
    const target = row['target'] === null ? null : str(row['target'], 'delivery target').toLowerCase();
    const prior = byTarget.get(target) ?? { queued: 0, expired: 0, errors: 0 };
    byTarget.set(target, {
      queued: prior.queued + count(row['queued'], 'queued'),
      expired: prior.expired + count(row['expired'], 'expired'),
      errors: prior.errors + count(row['errors'], 'errors'),
    });
  }
  // every row was read and the oldest of them is still inside the window: older rows of the window may exist
  const truncated = scanned >= scanRows && oldest !== null && oldest.getTime() >= since.getTime();
  return { since, truncated, byTarget };
}

/** One bounded statement (see the top of this file). */
export async function readDeliveryCounts(t: Tenant, windowHours: number, scanRows: number): Promise<DeliveryRead> {
  if (!Number.isSafeInteger(windowHours) || windowHours < 1 || !Number.isSafeInteger(scanRows) || scanRows < 1) throw new RangeError('delivery counters: bad bounds');
  const rows = await t.query(
    `WITH recent AS (SELECT kind, status, created_at, payload ->> 'source' AS source, payload -> 'target' AS target
                       FROM outbox WHERE org_id = $1 ORDER BY id DESC LIMIT $2),
          bound AS (SELECT now() - $3::integer * interval '1 hour' AS since)
     SELECT b.since, (SELECT count(*) FROM recent)::text AS scanned, (SELECT min(created_at) FROM recent) AS oldest,
            x.target, x.queued, x.expired, x.errors
       FROM bound b
       LEFT JOIN LATERAL (
         SELECT CASE WHEN r.target ->> 'type' = 'channel' THEN r.target ->> 'channelId' END AS target,
                (count(*) FILTER (WHERE r.status = 'pending'))::text AS queued,
                (count(*) FILTER (WHERE r.status = 'expired'))::text AS expired,
                (count(*) FILTER (WHERE r.status = 'failed'))::text AS errors
           FROM recent r
          WHERE r.created_at >= b.since AND r.source = 'delivery' AND r.kind IN ('notify', 'webhook')
          GROUP BY 1
       ) x ON true`,
    [t.orgId, scanRows, windowHours],
  );
  return deliveryReadOf(rows, scanRows);
}

/** The answer of `channels.deliveryStats`: one entry per listed channel (zeros included), totals over every delivery of the window. */
export function deliveryStatsAnswer(read: DeliveryRead, channelIds: readonly string[], windowHours: number): Record<string, unknown> {
  const zero: DeliveryCounts = { queued: 0, expired: 0, errors: 0 };
  const totals = { ...zero };
  for (const counts of read.byTarget.values()) {
    totals.queued += counts.queued;
    totals.expired += counts.expired;
    totals.errors += counts.errors;
  }
  const channels = channelIds.map((id) => ({ channel_id: id, ...(read.byTarget.get(id.toLowerCase()) ?? zero) }));
  return { window_hours: windowHours, since: read.since.toISOString(), truncated: read.truncated, totals, channels };
}

/** The channel to delete, locked FOR UPDATE (backend.md: only a row that is deleted takes it); null when there is none. */
export async function lockChannelToDelete(t: Tenant, id: string): Promise<ChannelRecord | null> {
  const [row] = await t.query('SELECT id, type, name, config, enabled, created_at FROM notification_channels WHERE org_id = $1 AND id = $2 FOR UPDATE', [t.orgId, id]);
  if (row === undefined) return null;
  return {
    id: str(row['id'], 'channel id'),
    type: str(row['type'], 'channel type'),
    name: str(row['name'], 'channel name'),
    config: row['config'],
    enabled: row['enabled'] === true,
    createdAt: time(row['created_at'], 'channel created_at'),
  };
}

/**
 * The escalation policies whose steps name the channel, by name (at most `limit`), and how many there are. Every policy row of the
 * company is first locked FOR SHARE (at most MAX_POLICIES of the on-call module): a policy change, which locks its row FOR NO KEY
 * UPDATE before it checks its channels, waits for this deletion and then finds the channel gone; one that ran first is seen here.
 * A policy CREATE checks its channels before it locks anything, so a create racing with a deletion can still store a target that is
 * gone; the worker skips a channel it cannot find (notifier core audience.ts).
 */
export async function policiesNaming(t: Tenant, channelId: string, limit: number): Promise<{ readonly named: NamingPolicy[]; readonly total: number }> {
  await t.query('SELECT id FROM escalation_policies WHERE org_id = $1 ORDER BY id FOR SHARE', [t.orgId]);
  const rows = await t.query(
    `SELECT p.id, p.name, count(*) OVER () AS total
       FROM escalation_policies p
      WHERE p.org_id = $1
        AND EXISTS (SELECT 1 FROM policy_steps s, jsonb_array_elements(s.targets) AS e
                     WHERE s.org_id = p.org_id AND s.policy_id = p.id
                       AND e.value ->> 'type' = 'channel' AND lower(e.value ->> 'id') = lower($2))
      ORDER BY p.name, p.id
      LIMIT $3`,
    [t.orgId, channelId, limit],
  );
  const total = rows[0] === undefined ? 0 : count(rows[0]['total'], 'policies naming a channel');
  return { named: rows.map((row) => ({ id: str(row['id'], 'policy id'), name: str(row['name'], 'policy name') })), total };
}

/** The events routed to the channel, sorted (the audit entry of a deletion keeps them). */
export async function routedEvents(t: Tenant, channelId: string): Promise<string[]> {
  const rows = await t.query('SELECT event FROM routes WHERE org_id = $1 AND channel_id = $2 ORDER BY event', [t.orgId, channelId]);
  return rows.map((row) => str(row['event'], 'route event'));
}

/** Deletes the channel; its routes go by the foreign key (ON DELETE CASCADE). */
export async function deleteChannelRow(t: Tenant, channelId: string): Promise<void> {
  const rows = await t.query('DELETE FROM notification_channels WHERE org_id = $1 AND id = $2 RETURNING id', [t.orgId, channelId]);
  if (rows.length !== 1) throw new StoredDataError('the locked channel was not deleted');
}

/** The sentence of a refusal: the policies by name (stored labels, never a value of the request), and how many more there are. */
export function policiesRefusal(named: readonly NamingPolicy[], total: number): string {
  const names = named.map((p) => `"${p.name}"`).join(', ');
  const more = total > named.length ? ` and ${String(total - named.length)} more` : '';
  return `escalation policies send to this channel: ${names}${more}; remove it from their steps first`;
}

/** The sentence of a refusal by routes (only when CHANNEL_DELETE.routes is `refuse`). */
export function routesRefusal(events: readonly string[]): string {
  return `the routing sends these events to this channel: ${events.join(', ')}; change the routing first`;
}
