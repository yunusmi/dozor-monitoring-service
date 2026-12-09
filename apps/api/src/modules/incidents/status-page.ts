// POST /incidents/{id}/status-page (T-268): a person publishes an update of an incident on the public status pages of the company.
// The body names no page (API.md `{state, message}`; the web button of T-057 sends exactly that), so the pages are found from the
// incident: every page with a component that shows the root service of the incident (the same rule the public feed uses for the state
// of a component and the worker for the subscribers an update touches). Each page gets its status_updates row and its status_email
// outbox row through publishStatusUpdate (status/updates.ts, T-271) in the transaction of the request, and the incident gets ONE
// `status_page` event naming the pages. Every open product rule is a parameter of INCIDENT_PAGE_PARAMS (one place, see README.md).
import { isProductionEnvironment } from '@dozor/core/config';
import type { StatusUpdateState } from '@dozor/contracts/common';
import { ApiError, FoundationError } from '../../app/index.ts';
import { publishStatusUpdate } from '../status/updates.ts';
import type { Tenant } from '../status/store.ts';
import type { Query } from './escalate.ts';
import type { Row } from './rows.ts';

export interface IncidentPageParams {
  /**
   * OPEN (T-268): an incident no page shows (no root service: an agent incident or a manual one without a service; or a service on no
   * page). `refuse`: 409 invalid_state, nothing written. `all_pages`: every page of the company gets the update.
   */
  readonly whenNoPage: 'refuse' | 'all_pages';
  /**
   * OPEN (T-268): incidents of which environments may be published. `production`: environments core calls production, the rule of the
   * public feed (public/feed.ts FEED_PARAMS.environments): a page shows the state of production only, so an update of a staging
   * incident would describe an outage the page does not show. `any`: every environment.
   */
  readonly environments: 'production' | 'any';
  /** Bound of one publication: at most this many pages (oldest first by id); more are left out and reported in the log. */
  readonly maxPages: number;
}

export const INCIDENT_PAGE_PARAMS: IncidentPageParams = Object.freeze({ whenNoPage: 'refuse', environments: 'production', maxPages: 50 });

export interface TargetPage {
  readonly id: string;
  readonly slug: string;
}

export interface PageTargets {
  readonly pages: readonly TargetPage[];
  /** More pages matched than maxPages. */
  readonly cut: boolean;
}

const pagesOf = (rows: readonly Row[], max: number): PageTargets => ({
  pages: rows.slice(0, max).map((row) => ({ id: String(row['id']), slug: String(row['slug']) })),
  cut: rows.length > max,
});

/**
 * The pages an update of the incident goes to, share-locked (KEY SHARE: the inserts name them; a page deleted meanwhile waits for the
 * commit). `rootServiceId` null: the incident is about no service.
 */
export async function targetPages(query: Query, orgId: string, rootServiceId: string | null, params: IncidentPageParams): Promise<PageTargets> {
  const limit = params.maxPages + 1;
  if (rootServiceId !== null) {
    const rows = await query(
      `SELECT p.id, p.slug FROM status_pages p
        WHERE p.org_id = $1 AND EXISTS (SELECT 1 FROM status_components c WHERE c.org_id = p.org_id AND c.page_id = p.id AND $2::uuid = ANY (c.service_ids))
        ORDER BY p.id LIMIT $3 FOR KEY SHARE OF p`,
      [orgId, rootServiceId, limit],
    );
    if (rows.length > 0 || params.whenNoPage === 'refuse') return pagesOf(rows, params.maxPages);
  }
  if (params.whenNoPage === 'refuse') return { pages: [], cut: false };
  const rows = await query('SELECT p.id, p.slug FROM status_pages p WHERE p.org_id = $1 ORDER BY p.id LIMIT $2 FOR KEY SHARE OF p', [orgId, limit]);
  return pagesOf(rows, params.maxPages);
}

/** The environment of the incident may be published (INCIDENT_PAGE_PARAMS.environments); refused with 409 invalid_state. */
export async function assertPublishable(query: Query, orgId: string, envId: string, params: IncidentPageParams): Promise<void> {
  if (params.environments === 'any') return;
  const [env] = await query('SELECT name, key FROM environments WHERE org_id = $1 AND id = $2', [orgId, envId]);
  if (env === undefined) throw new ApiError('invalid_state', 'the environment of this incident is gone');
  const production = isProductionEnvironment({ name: String(env['name']), key: String(env['key']) });
  if (!production) throw new ApiError('invalid_state', 'status pages show production environments only; this incident is in another environment');
}

export interface IncidentUpdate {
  readonly incidentId: string;
  readonly actorId: string;
  readonly state: StatusUpdateState;
  readonly message: string;
}

export interface PublishedIncidentUpdate {
  /** The `status_page` incident event, as RETURNING gives it. */
  readonly event: Row;
  readonly pages: readonly TargetPage[];
  readonly updateIds: readonly string[];
}

/** Writes one update per page (with its mail) and the one incident event, all in the transaction of `tenant`. */
export async function publishIncidentUpdate(tenant: Tenant, pages: readonly TargetPage[], update: IncidentUpdate, newId: () => string): Promise<PublishedIncidentUpdate> {
  if (pages.length === 0) throw new FoundationError('an incident update needs at least one page');
  const updateIds: string[] = [];
  for (const page of pages) {
    const written = await publishStatusUpdate(tenant, { pageId: page.id, incidentId: update.incidentId, state: update.state, message: update.message });
    updateIds.push(written.id);
  }
  // The timeline shows what was published (web Events.tsx reads `state` and `message`); the pages and updates by id only.
  const data = { state: update.state, message: update.message, page_ids: pages.map((p) => p.id), update_ids: updateIds, auto: false };
  const [event] = await tenant.query(
    `INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, 'status_page', $4, $5::jsonb)
      RETURNING id, at, type, actor_id, data`,
    [tenant.orgId, newId(), update.incidentId, update.actorId, JSON.stringify(data)],
  );
  if (event === undefined) throw new FoundationError('an insert returns its row');
  return { event, pages, updateIds };
}
