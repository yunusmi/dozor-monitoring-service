// The paged person gets the live events of their incident (T-478). T-471 (incidents/access.ts sightOf, Q-58 owner 2026-12-24) lets a
// member limited to some environments read an incident outside them when they were paged about it (a row of incident_pages, due as
// ALERTED_ACCESS_PARAMS says) and its environment is live; the delivery rules of policy.ts know environments only. So an incident event
// that mayReceive refused to such a member, of a live environment outside their scope (policy.ts pagedCandidate), is offered here: the
// pages are read for a whole batch of events at once (one statement per company per batch, never per event or per connection), and the
// event goes to the connections whose person was paged. A positive answer is kept by the subscription until its next recheck (a page is
// never taken back while the membership lasts); a negative one is asked again, since a page may come at any time.
// Nothing here widens anything else: the connection checks its current subscription again when the answer comes (deliverPaged).
import type { WsServerEvent } from '@dozor/contracts/ws';
import { FoundationError, type ApiDatabase, type Logger } from '../../app/index.ts';
import { ALERTED_ACCESS_PARAMS, type AlertedAccessParams } from '../incidents/access.ts';
import { incidentOf } from './policy.ts';

/** Events waiting for their pages at most; more are dropped (events are hints, the client refetches on the next one or a reconnect). */
export const MAX_PAGED_WAITING = 10_000;
/** The dropped events are logged at most once a minute. */
const DROP_LOG_MS = 60_000;

/**
 * When a page counts, as alertedAsk of the incidents module asks it: 'rung', once its `at` has come (by `now`); 'planned', every recorded
 * page (null).
 */
export function pageDueBy(params: AlertedAccessParams, now: number): Date | null {
  if (params.pages === 'planned') return null;
  if (params.pages !== 'rung') throw new FoundationError('ALERTED_ACCESS_PARAMS.pages is rung or planned');
  if (!Number.isFinite(now)) throw new FoundationError('the instant of the delivery is a time');
  return new Date(now);
}

/** The key of a pair (incident, person) in an answer of PagedLookup. */
export const pairKey = (incidentId: string, userId: string): string => `${incidentId.toLowerCase()}|${userId.toLowerCase()}`;

export interface PagedLookup {
  /**
   * The pairs (incident, person) of these incidents and people of the company where the person was paged about the incident, due by
   * `dueBy` (null: any recorded page), as keys of pairKey. Pairs nobody asked for may be in it.
   */
  paged(orgId: string, incidentIds: readonly string[], userIds: readonly string[], dueBy: Date | null): Promise<ReadonlySet<string>>;
}

/**
 * The pages in a tenant scope of the company (RLS), one statement: the rule of wasAlerted (incidents/access.ts) for many pairs at once
 * (index incident_pages_incident_idx).
 */
export class DatabasePagedLookup implements PagedLookup {
  constructor(private readonly database: ApiDatabase) {}

  async paged(orgId: string, incidentIds: readonly string[], userIds: readonly string[], dueBy: Date | null): Promise<ReadonlySet<string>> {
    if (incidentIds.length === 0 || userIds.length === 0) return new Set();
    const due = dueBy === null ? '' : ' AND at <= $4::timestamptz';
    const values: unknown[] = [orgId, [...incidentIds], [...userIds]];
    if (dueBy !== null) values.push(dueBy);
    const rows = await this.database.tenant(orgId, (scope) =>
      scope.query(
        `SELECT DISTINCT incident_id::text AS incident_id, user_id::text AS user_id FROM incident_pages
          WHERE org_id = $1 AND incident_id = ANY ($2::uuid[]) AND user_id = ANY ($3::uuid[])${due}`,
        values,
      ),
    );
    const found = new Set<string>();
    for (const row of rows) {
      const incident = row['incident_id'];
      const user = row['user_id'];
      if (typeof incident === 'string' && typeof user === 'string') found.add(pairKey(incident, user));
    }
    return found;
  }
}

/** A connection as the paged delivery sees it (connection.ts). */
export interface PagedTarget {
  /** The signed-in person; null: none (nothing is delivered). */
  readonly pagedUserId: string | null;
  /** The subscription of the company already knows the person was paged about the incident. */
  knowsPaged(orgId: string, incidentId: string): boolean;
  /** Sends the event when the current subscription still admits it through a page (pagedCandidate), and remembers the page. */
  deliverPaged(event: WsServerEvent, payload: string): void;
}

interface Waiting {
  readonly orgId: string;
  readonly incidentId: string;
  readonly event: WsServerEvent;
  readonly payload: string;
  readonly targets: readonly PagedTarget[];
}

/**
 * The events waiting for their pages, handled in batches one after the other (at most one statement in flight per process, so the
 * database pool is never drained by a burst of events). The order of the events of one company is kept for every connection.
 */
export class PagedDelivery {
  #waiting: Waiting[] = [];
  #running = false;
  #stopped = false;
  #dropped = 0;
  #droppedLoggedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly lookup: PagedLookup,
    private readonly logger: Logger,
    private readonly now: () => number,
    private readonly params: AlertedAccessParams = ALERTED_ACCESS_PARAMS,
    private readonly maxWaiting: number = MAX_PAGED_WAITING,
  ) {}

  /** Events waiting (tests and diagnostics). */
  get waiting(): number {
    return this.#waiting.length;
  }

  /** An event that mayReceive refused to `targets`, each a pagedCandidate for it. */
  offer(event: WsServerEvent, payload: string, targets: readonly PagedTarget[]): void {
    const incidentId = incidentOf(event);
    if (this.#stopped || incidentId === null || targets.length === 0) return;
    if (this.#waiting.length >= this.maxWaiting) {
      this.#drop();
      return;
    }
    this.#waiting.push({ orgId: event.org_id.toLowerCase(), incidentId, event, payload, targets });
    if (this.#running) return;
    this.#running = true;
    // After the current turn: the events the bus hands over in one drain (bus.ts) go out as one batch.
    queueMicrotask(() => {
      void this.#run();
    });
  }

  /** Everything still waiting is dropped; nothing is offered any more. */
  stop(): void {
    this.#stopped = true;
    this.#waiting = [];
  }

  async #run(): Promise<void> {
    try {
      while (this.#waiting.length > 0 && !this.#stopped) {
        const batch = this.#waiting;
        this.#waiting = [];
        const byOrg = new Map<string, Waiting[]>();
        for (const item of batch) {
          const items = byOrg.get(item.orgId);
          if (items === undefined) byOrg.set(item.orgId, [item]);
          else items.push(item);
        }
        for (const [orgId, items] of byOrg) {
          if (this.#stopped) return;
          await this.#company(orgId, items);
        }
      }
    } finally {
      this.#running = false;
    }
  }

  /** One statement for the pairs of the company not known yet, then the events in their order. */
  async #company(orgId: string, items: readonly Waiting[]): Promise<void> {
    const incidents = new Set<string>();
    const users = new Set<string>();
    for (const item of items) {
      for (const target of item.targets) {
        const userId = target.pagedUserId;
        if (userId === null || target.knowsPaged(orgId, item.incidentId)) continue;
        incidents.add(item.incidentId);
        users.add(userId);
      }
    }
    let found: ReadonlySet<string> = new Set();
    if (incidents.size > 0) {
      try {
        found = await this.lookup.paged(orgId, [...incidents], [...users], pageDueBy(this.params, this.now()));
      } catch (error) {
        // Fail closed: these events reach nobody through a page; the next event of the incident asks again.
        this.logger.error('ws.paged_lookup_failed', error);
        return;
      }
    }
    for (const item of items) {
      for (const target of item.targets) {
        const userId = target.pagedUserId;
        if (userId === null) continue;
        if (!target.knowsPaged(orgId, item.incidentId) && !found.has(pairKey(item.incidentId, userId))) continue;
        try {
          target.deliverPaged(item.event, item.payload);
        } catch (error) {
          this.logger.error('ws.deliver_failed', error);
        }
      }
    }
  }

  #drop(): void {
    this.#dropped += 1;
    const now = this.now();
    if (now - this.#droppedLoggedAt < DROP_LOG_MS) return;
    this.logger.warn('ws.paged_queue_full', { count: this.#dropped });
    this.#dropped = 0;
    this.#droppedLoggedAt = now;
  }
}
