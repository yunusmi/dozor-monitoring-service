// What a status page publishes, built from the rows of its company in one tenant scope (read only). The public routes and the
// live preview of the editor share it. Nothing internal leaves: no id of an incident, a maintenance window, a check, a service or a
// member (incidents and maintenance get opaque ids derived from the page, `publicId`), no check name, address, error or latency
// detail, only what the page publishes: its components, their state and daily uptime, the updates written for this page, and the
// maintenance of its services. Every open product rule is a parameter of FEED_PARAMS (one place), see README.
import { createHash } from 'node:crypto';
import { MAX_UPTIME_DAYS, type PublicComponent, type PublicIncident, type PublicMaintenance, PublicPageName, type PublicState, type PublicStatus } from '@dozor/contracts/public';
import { isProductionEnvironment } from '@dozor/core/config';
import type { TenantScope } from '@dozor/database/client';
import type { z } from 'zod';
import { type ApiModels, FoundationError } from '../../app/index.ts';
import { StatusUpdateState } from '@dozor/contracts/common';
import { type Calendar, calendarOf, zoneOrNull } from './days.ts';
import { bool, date, fit, ids, int, str, strOrNull } from './rows.ts';

type Tenant = TenantScope<ApiModels>;
type State = z.infer<typeof PublicState>;
export type PreviewState = State | 'unknown';

export interface FeedParams {
  /** Q-33 (open): the state a component shows for an open incident of each severity. */
  readonly severityState: Readonly<Record<'warning' | 'critical', State>>;
  /** Open: whose data a public page shows. `production`: environments core calls production (isProductionEnvironment). */
  readonly environments: 'production';
  /**
   * Open: the title of a published incident. `components`: the names of the page's components it touches (never an internal text);
   * `incident`: the title of the incident as the team sees it (may name checks and addresses).
   */
  readonly incidentTitle: 'components' | 'incident';
  /** Open: the state of a day by its uptime percent (below `degraded` and so on); a day without judged results has none. */
  readonly dayThresholds: Readonly<{ degraded: number; partial_outage: number; major_outage: number }>;
  /** Open: maintenance shown this many days ahead (and while it runs). BUSINESS_LOGIC 7 mails it 24 h ahead. */
  readonly maintenanceAheadDays: number;
  /** Days of history (contract MAX_UPTIME_DAYS, 1..90) and of published updates. */
  readonly historyDays: number;
  /**
   * Open (T-274; a page has no time zone of its own, DATA_MODEL status_pages): the zone whose days the daily bars follow. `company`: the
   * time zone of the page's company (orgs.timezone, BUSINESS_LOGIC 1), UTC when it is missing or unknown to Intl; `utc`: UTC days.
   */
  readonly dayZone: 'company' | 'utc';
  /** Bounds of one read: updates of a page, incidents shown, aggregate rows. */
  readonly maxUpdates: number;
  readonly maxIncidents: number;
}

export const FEED_PARAMS: FeedParams = Object.freeze({
  severityState: Object.freeze({ warning: 'partial_outage', critical: 'major_outage' }),
  environments: 'production',
  incidentTitle: 'components',
  dayThresholds: Object.freeze({ degraded: 99.9, partial_outage: 99, major_outage: 95 }),
  maintenanceAheadDays: 14,
  historyDays: 90,
  dayZone: 'company',
  maxUpdates: 2000,
  maxIncidents: 100,
});

/** Worst first is the higher rank. */
const RANK: Readonly<Record<State, number>> = { operational: 0, maintenance: 1, degraded: 2, partial_outage: 3, major_outage: 4 };
export const worst = (states: readonly State[]): State => states.reduce<State>((a, b) => (RANK[b] > RANK[a] ? b : a), 'operational');

const DAY_MS = 86_400_000;

/** An id for a published object that cannot be turned back into the internal one (sha-256 of the page and the internal id, UUID v8 form). */
export function publicId(pageId: string, kind: string, internalId: string): string {
  const bytes = createHash('sha256').update(`dozor/public/v1\n${pageId}\n${kind}\n${internalId}`).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface FeedPage {
  readonly id: string;
  readonly name: string;
  readonly components: readonly { readonly id: string; readonly name: string; readonly serviceIds: readonly string[] }[];
}

export interface DayCount {
  /** The calendar date of the page's zone (one of `FeedRows.calendar.dates`). */
  readonly date: string;
  readonly valid: number;
  readonly failed: number;
  readonly latencySum: number;
  readonly latencyCount: number;
}

export interface FeedRows {
  /** Open incidents of the public environments whose root service is on the page. */
  readonly openIncidents: readonly { readonly rootServiceId: string; readonly severity: 'warning' | 'critical'; readonly maintenance: boolean }[];
  /** Maintenance of the page's services that runs now or starts within the horizon. */
  readonly maintenance: readonly { readonly id: string; readonly title: string; readonly message: string; readonly startsAt: Date; readonly endsAt: Date; readonly serviceIds: readonly string[] }[];
  /** Updates of the page, oldest first. */
  readonly updates: readonly { readonly id: string; readonly incidentId: string | null; readonly state: z.infer<typeof PublicIncident>['state']; readonly message: string; readonly at: Date }[];
  /** The incidents the updates name. */
  readonly incidents: ReadonlyMap<string, { readonly title: string; readonly startedAt: Date; readonly rootServiceId: string | null }>;
  /** The days the counts are cut by (the page's zone, `FeedParams.dayZone`); the last one is today. */
  readonly calendar: Calendar;
  /** Daily counts per service (all its checks in the public environments), from the hourly aggregates. */
  readonly days: ReadonlyMap<string, readonly DayCount[]>;
}

// ---------------------------------------------------------------- pure part (tested without a database)

export function uptimeOf(valid: number, failed: number): number | null {
  if (!Number.isFinite(valid) || !Number.isFinite(failed) || valid <= 0) return null;
  const ok = Math.min(valid, Math.max(0, valid - failed));
  return Math.round((ok / valid) * 100_000) / 1000;
}

export function dayState(uptime: number | null, params: FeedParams): PreviewState {
  if (uptime === null) return 'unknown';
  const t = params.dayThresholds;
  if (uptime < t.major_outage) return 'major_outage';
  if (uptime < t.partial_outage) return 'partial_outage';
  if (uptime < t.degraded) return 'degraded';
  return 'operational';
}

/** The state of one component now: the worst open incident of its services, else maintenance running on one of them, else operational. */
export function componentState(serviceIds: readonly string[], rows: Pick<FeedRows, 'openIncidents' | 'maintenance'>, now: Date, params: FeedParams): State {
  const mine = new Set(serviceIds);
  const outages = rows.openIncidents.filter((i) => !i.maintenance && mine.has(i.rootServiceId)).map((i) => params.severityState[i.severity]);
  if (outages.length > 0) return worst(outages);
  const t = now.getTime();
  const inMaintenance = rows.maintenance.some((m) => m.startsAt.getTime() <= t && t < m.endsAt.getTime() && m.serviceIds.some((id) => mine.has(id)));
  return inMaintenance ? 'maintenance' : 'operational';
}

interface ComponentDays {
  readonly state: State;
  readonly uptime: number | null;
  readonly responseMs: number | null;
  readonly days: readonly { readonly date: string; readonly uptime: number | null; readonly state: PreviewState }[];
}

/** The days of `rows.calendar` (oldest first, today last); counts of other dates are not shown. */
export function componentDays(serviceIds: readonly string[], rows: FeedRows, now: Date, params: FeedParams): ComponentDays {
  const dates = rows.calendar.dates;
  const today = dates.at(-1);
  const shown = new Set(dates);
  const byDay = new Map<string, { valid: number; failed: number }>();
  let latencySum = 0;
  let latencyCount = 0;
  for (const id of new Set(serviceIds)) {
    for (const count of rows.days.get(id) ?? []) {
      if (!shown.has(count.date)) continue;
      const sum = byDay.get(count.date) ?? { valid: 0, failed: 0 };
      sum.valid += count.valid;
      sum.failed += count.failed;
      byDay.set(count.date, sum);
      if (count.date === today) {
        latencySum += count.latencySum;
        latencyCount += count.latencyCount;
      }
    }
  }
  const days: { date: string; uptime: number | null; state: PreviewState }[] = [];
  let valid = 0;
  let failed = 0;
  for (const day of dates) {
    const sum = byDay.get(day);
    const uptime = sum === undefined ? null : uptimeOf(sum.valid, sum.failed);
    days.push({ date: day, uptime, state: dayState(uptime, params) });
    valid += sum?.valid ?? 0;
    failed += sum?.failed ?? 0;
  }
  const responseMs = latencyCount > 0 ? Math.round(latencySum / latencyCount) : null;
  return { state: componentState(serviceIds, rows, now, params), uptime: uptimeOf(valid, failed), responseMs, days };
}

interface Published {
  readonly id: string;
  readonly title: string;
  readonly state: z.infer<typeof PublicIncident>['state'];
  readonly startedAt: Date;
  readonly resolvedAt: Date | null;
  readonly updates: readonly { readonly id: string; readonly state: z.infer<typeof PublicIncident>['state']; readonly message: string; readonly at: Date }[];
}

/**
 * The incidents of the page: the updates written for it, grouped by incident (an update without one is a notice of its own), newest
 * first. The title follows `params.incidentTitle`; ids are opaque (`publicId`).
 */
export function publishedIncidents(page: FeedPage, rows: FeedRows, params: FeedParams): Published[] {
  const groups = new Map<string, FeedRows['updates'][number][]>();
  for (const update of rows.updates) {
    const key = update.incidentId === null ? `update:${update.id}` : `incident:${update.incidentId}`;
    groups.set(key, [...(groups.get(key) ?? []), update]);
  }
  const out: Published[] = [];
  for (const [key, updates] of groups) {
    const first = updates[0];
    const last = updates.at(-1);
    if (first === undefined || last === undefined) continue;
    const incident = first.incidentId === null ? undefined : rows.incidents.get(first.incidentId);
    const touched = incident?.rootServiceId == null ? [] : page.components.filter((c) => c.serviceIds.includes(incident.rootServiceId ?? '')).map((c) => c.name);
    const title = params.incidentTitle === 'incident' && incident !== undefined ? incident.title : touched.length > 0 ? touched.join(', ') : page.name;
    out.push({
      id: publicId(page.id, 'incident', key),
      title: fit(title, 300),
      state: last.state,
      startedAt: incident?.startedAt ?? first.at,
      resolvedAt: last.state === 'resolved' ? last.at : null,
      updates: [...updates].reverse().map((u) => ({ id: publicId(page.id, 'update', u.id), state: u.state, message: u.message, at: u.at })),
    });
  }
  return out.sort((a, b) => (b.updates[0]?.at.getTime() ?? 0) - (a.updates[0]?.at.getTime() ?? 0)).slice(0, params.maxIncidents);
}

const toPublicIncident = (i: Published): z.input<typeof PublicIncident> => ({
  id: i.id,
  title: i.title,
  state: i.state,
  started_at: i.startedAt.toISOString(),
  resolved_at: i.resolvedAt?.toISOString() ?? null,
  updates: i.updates.slice(0, 200).map((u) => ({ state: u.state, message: fit(u.message, 4000), at: u.at.toISOString() })),
});

const publicState = (state: PreviewState): State => (state === 'unknown' ? 'operational' : state);

export function buildComponents(page: FeedPage, rows: FeedRows, now: Date, params: FeedParams): z.input<typeof PublicComponent>[] {
  return page.components.map((component) => {
    const c = componentDays(component.serviceIds, rows, now, params);
    // The contract has no "unknown" day: a day without results is shown operational with uptime null (the client tells them apart).
    return { id: component.id, name: fit(component.name, 120), state: c.state, uptime_90d: c.uptime, days: c.days.map((d) => ({ date: d.date, uptime: d.uptime, state: publicState(d.state) })) };
  });
}

/**
 * The page name the status answer publishes (T-295): the stored name cut to the contract's 120 UTF-16 units (Postgres bounds it by
 * code points), or undefined (the field is left out; the client shows the slug) when what is left cannot pass the contract: blank
 * after the cut, or blank to JavaScript though not to the column check (`btrim` trims spaces only, e.g. a no-break space).
 */
export function publicPageName(name: string): string | undefined {
  const shown = fit(name, 120);
  return PublicPageName.safeParse(shown).success ? shown : undefined;
}

export function buildStatus(page: FeedPage, rows: FeedRows, now: Date, params: FeedParams): z.input<typeof PublicStatus> {
  const states = page.components.map((component) => componentState(component.serviceIds, rows, now, params));
  const open = publishedIncidents(page, rows, params).filter((i) => i.state !== 'resolved');
  const maintenance: z.input<typeof PublicMaintenance>[] = rows.maintenance.map((m) => ({
    id: publicId(page.id, 'maintenance', m.id),
    title: fit(m.title, 200),
    starts_at: m.startsAt.toISOString(),
    ends_at: m.endsAt.toISOString(),
    message: fit(m.message, 4000),
  }));
  const name = publicPageName(page.name);
  const answer = { state: worst(states), incidents: open.map(toPublicIncident), maintenance: maintenance.slice(0, 100) };
  return name === undefined ? answer : { name, ...answer };
}

export function buildIncidents(page: FeedPage, rows: FeedRows, params: FeedParams): z.input<typeof PublicIncident>[] {
  return publishedIncidents(page, rows, params).map(toPublicIncident);
}

/** The live preview of the editor (descriptors of the status module): the public data plus `unknown` days and today's response time. */
export function buildPreview(page: FeedPage, rows: FeedRows, now: Date, params: FeedParams, showResponseTime: boolean): Record<string, unknown> {
  const components: Record<string, unknown> = {};
  for (const component of page.components) {
    const c = componentDays(component.serviceIds, rows, now, params);
    components[component.id] = { state: c.state, uptime: c.uptime, response_ms: showResponseTime ? c.responseMs : null, days: c.days.map((d) => d.state) };
  }
  const published = publishedIncidents(page, rows, params);
  const open = published.find((i) => i.state !== 'resolved');
  const notice = open === undefined ? null : { title: open.title, body: fit(open.updates[0]?.message ?? '', 4000) };
  const incidents = published.map((i) => ({ id: i.id, title: i.title, updates: i.updates.slice(0, 200).map((u) => ({ id: u.id, at: u.at.toISOString(), body: fit(u.message, 4000) })) }));
  return { notice, components, incidents };
}

// ---------------------------------------------------------------- reads

const num = (value: unknown): number => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
};

/** Every row the feed needs, in the tenant scope of the page's company. Bounded: see FeedParams. */
export async function readFeedRows(tenant: Tenant, page: FeedPage, now: Date, params: FeedParams): Promise<FeedRows> {
  const { orgId } = tenant;
  const serviceIds = [...new Set(page.components.flatMap((c) => c.serviceIds))];
  const envs = await tenant.query('SELECT id, name, key FROM environments WHERE org_id = $1 AND archived_at IS NULL', [orgId]);
  const envIds = envs.filter((env) => isProductionEnvironment({ name: str(env, 'name'), key: str(env, 'key') })).map((env) => str(env, 'id'));
  const calendar = calendarOf(now, await dayZoneOf(tenant, params), params.historyDays);
  const since = calendar.bounds[0];
  const until = calendar.bounds.at(-1);
  if (since === undefined || until === undefined) throw new FoundationError('a calendar has bounds');

  const updates = await tenant.query(
    `SELECT id, incident_id, state, message, at FROM status_updates WHERE org_id = $1 AND page_id = $2 AND at >= $3 ORDER BY at DESC, id DESC LIMIT $4`,
    [orgId, page.id, since, params.maxUpdates],
  );
  const incidentIds = [...new Set(updates.map((u) => strOrNull(u, 'incident_id')).filter((id): id is string => id !== null))];
  const named = incidentIds.length === 0 ? [] : await tenant.query('SELECT id, title, started_at, root_service_id FROM incidents WHERE org_id = $1 AND id = ANY ($2::uuid[])', [orgId, incidentIds]);

  const none = serviceIds.length === 0 || envIds.length === 0;
  const open = none
    ? []
    : await tenant.query(
        `SELECT root_service_id, severity, maintenance FROM incidents
          WHERE org_id = $1 AND status <> 'resolved' AND env_id = ANY ($2::uuid[]) AND root_service_id = ANY ($3::uuid[]) LIMIT 10000`,
        [orgId, envIds, serviceIds],
      );
  const maintenance =
    serviceIds.length === 0
      ? []
      : await tenant.query(
          `SELECT id, title, message, starts_at, ends_at, service_ids FROM maintenance_windows
            WHERE org_id = $1 AND ends_at > $2 AND starts_at < $3 AND service_ids && $4::uuid[] ORDER BY starts_at, id LIMIT 100`,
          [orgId, now, new Date(now.getTime() + params.maintenanceAheadDays * DAY_MS), serviceIds],
        );

  const days = new Map<string, DayCount[]>();
  if (!none) {
    // The hourly aggregates cut by the days of the zone: width_bucket gives the day an hour starts in (1 = the first date; the WHERE
    // keeps 0 and dates.length + 1 out). At most historyDays rows per service.
    const rows = await tenant.query(
      `SELECT c.service_id AS service, width_bucket(r.bucket, $4::timestamptz[]) AS slot, sum(r.total - r.no_data)::bigint AS valid,
              sum(r.failed)::bigint AS failed, coalesce(sum(r.latency_sum), 0)::float8 AS latency_sum,
              coalesce(sum(r.latency_count), 0)::bigint AS latency_count
         FROM check_results_1h_of_org AS r JOIN checks AS c ON c.org_id = r.org_id AND c.id = r.check_id
        WHERE c.org_id = $1 AND c.service_id = ANY ($2::uuid[]) AND r.env_id = ANY ($3::uuid[]) AND r.bucket >= $5 AND r.bucket < $6
        GROUP BY 1, 2`,
      [orgId, serviceIds, envIds, calendar.bounds.map((bound) => bound.toISOString()), since, until],
    );
    for (const row of rows) {
      const service = str(row, 'service');
      const day = calendar.dates[int(row, 'slot') - 1];
      if (day === undefined) throw new FoundationError('an hour outside the days of the page');
      const list = days.get(service) ?? [];
      list.push({ date: day, valid: num(row['valid']), failed: num(row['failed']), latencySum: num(row['latency_sum']), latencyCount: num(row['latency_count']) });
      days.set(service, list);
    }
  }

  return {
    openIncidents: open
      .filter((i) => i['root_service_id'] !== null)
      .map((i) => ({ rootServiceId: str(i, 'root_service_id'), severity: severityOf(str(i, 'severity')), maintenance: bool(i, 'maintenance') })),
    maintenance: maintenance.map((m) => ({ id: str(m, 'id'), title: fit(str(m, 'title'), 200), message: fit(str(m, 'message'), 4000), startsAt: date(m, 'starts_at'), endsAt: date(m, 'ends_at'), serviceIds: ids(m, 'service_ids') })),
    updates: [...updates].reverse().map((u) => ({ id: str(u, 'id'), incidentId: strOrNull(u, 'incident_id'), state: updateState(str(u, 'state')), message: fit(str(u, 'message'), 4000), at: date(u, 'at') })),
    incidents: new Map(named.map((i) => [str(i, 'id'), { title: fit(str(i, 'title'), 300), startedAt: date(i, 'started_at'), rootServiceId: strOrNull(i, 'root_service_id') }])),
    calendar,
    days,
  };
}

/** The zone of the page's days (`FeedParams.dayZone`): the company's, UTC when it has none Intl knows. */
async function dayZoneOf(tenant: Tenant, params: FeedParams): Promise<string> {
  if (params.dayZone === 'utc') return 'UTC';
  const [row] = await tenant.query('SELECT timezone FROM orgs WHERE id = $1', [tenant.orgId]);
  return zoneOrNull(row?.['timezone']) ?? 'UTC';
}

function severityOf(value: string): 'warning' | 'critical' {
  if (value === 'warning' || value === 'critical') return value;
  throw new FoundationError('unknown incident severity');
}

function updateState(value: string): FeedRows['updates'][number]['state'] {
  const parsed = StatusUpdateState.safeParse(value);
  if (!parsed.success) throw new FoundationError('unknown status update state');
  return parsed.data;
}

/** Injection token of the feed (the preview of the status module and the public routes). */
export const PUBLIC_FEED = Symbol('dozor.public.feed');

/**
 * Checks the bounds of the parameters once, when a feed is built (review T-274 M-7): days of history 1..MAX_UPTIME_DAYS, a known day
 * zone source, whole positive read bounds. A wrong value is a start error, never a failing request.
 */
export function checkFeedParams(params: FeedParams): FeedParams {
  const whole = (value: number, min: number, max: number): boolean => Number.isSafeInteger(value) && value >= min && value <= max;
  if (!whole(params.historyDays, 1, MAX_UPTIME_DAYS)) throw new TypeError(`feed: historyDays is a whole number of 1..${String(MAX_UPTIME_DAYS)}`);
  if (params.dayZone !== 'company' && params.dayZone !== 'utc') throw new TypeError('feed: dayZone is company or utc');
  if (!whole(params.maxUpdates, 1, 100_000) || !whole(params.maxIncidents, 1, 10_000) || !whole(params.maintenanceAheadDays, 0, 366)) {
    throw new TypeError('feed: read bounds are whole positive numbers');
  }
  return params;
}

export class PublicFeed {
  readonly params: FeedParams;

  constructor(params: FeedParams = FEED_PARAMS) {
    this.params = checkFeedParams(params);
  }

  async preview(tenant: Tenant, page: FeedPage & { readonly options: Readonly<Record<string, unknown>> }, now: Date): Promise<Record<string, unknown>> {
    const rows = await readFeedRows(tenant, page, now, this.params);
    return buildPreview(page, rows, now, this.params, page.options['show_response_time'] === true);
  }
}
