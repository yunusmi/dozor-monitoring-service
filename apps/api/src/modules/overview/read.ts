// Reads of GET /overview (A1) beyond the figures of the services module: open incidents with what the banner shows, the checks of the
// services (kinds, locations, count), daily strips, MTTA, expiring certificates and the SLO target. Raw statements of the scope under
// the RLS of the company (the API has no models for results and incidents); every list is bounded, nothing is read per service.
import { CHECK_KINDS, type CheckKind } from '@dozor/contracts/common';
import { objectView, type Subject, type ViewedObject } from '@dozor/core/config';
import { isUuid } from '@dozor/database/client';
import { FoundationError } from '../../app/index.ts';
import { countOf, type DayCount } from '../services/history.ts';
import { type OpenIncident, percentileOf } from '../services/overview.ts';
import type { Tenant } from '../services/store.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Open incidents read before the visibility filter. */
export const MAX_OPEN_READ = 1000;
/** (SSL check, environment) pairs looked at for expiring certificates. */
export const MAX_SSL_PAIRS = 10_000;

const str = (value: unknown, what: string): string => {
  if (typeof value !== 'string') throw new FoundationError(`overview: ${what} is not text`);
  return value;
};
const dateOf = (value: unknown, what: string): Date => {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new FoundationError(`overview: ${what} is not a time`);
  return date;
};
const dateOrNull = (value: unknown, what: string): Date | null => (value === null || value === undefined ? null : dateOf(value, what));
const uuidOrNull = (value: unknown): string | null => (typeof value === 'string' && isUuid(value) ? value.toLowerCase() : null);

/** A list of text from a column (text[]); anything else is broken data. */
function texts(value: unknown, what: string): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v): v is string => typeof v === 'string')) throw new FoundationError(`overview: ${what} is not a list of text`);
  return [...value];
}

// ---------------------------------------------------------------- open incidents

export interface BannerIncident extends OpenIncident {
  readonly title: string;
  readonly ackedAt: Date | null;
  readonly ackedBy: string | null;
  /** The incident this one was grouped into: its service is the probable cause. */
  readonly groupedInto: string | null;
}

/** Whether a member sees an incident (core objectView: an incident of a service needs its environment to be one of the service's). */
export function seesIncident(subject: Subject, incident: Pick<OpenIncident, 'serviceId' | 'envId'>, serviceEnvIds: readonly string[] | undefined, companyEnvIds: readonly string[]): boolean {
  const object: ViewedObject =
    incident.serviceId === null
      ? { kind: 'incident', envIds: [incident.envId], service: 'none' }
      : { kind: 'incident', envIds: [incident.envId], serviceEnvIds: [...(serviceEnvIds ?? [])] };
  return objectView(subject, object, companyEnvIds).visible;
}

/** Open incidents of the environments shown, newest first, that the member sees. `serviceEnvs`: environments of the services named. */
export async function readOpenIncidents(
  tenant: Tenant,
  subject: Subject,
  envIds: readonly string[],
  companyEnvIds: readonly string[],
  serviceEnvs: (ids: readonly string[]) => Promise<ReadonlyMap<string, readonly string[]>>,
): Promise<BannerIncident[]> {
  if (envIds.length === 0) return [];
  const rows = await tenant.query(
    `SELECT id::text AS id, number, root_service_id::text AS root_service_id, env_id::text AS env_id, severity, status, title, started_at,
            acked_at, acked_by::text AS acked_by, grouped_into::text AS grouped_into
       FROM public.incidents
      WHERE org_id = $1 AND status <> 'resolved' AND env_id = ANY ($2::uuid[])
      ORDER BY started_at DESC, id DESC LIMIT $3`,
    [tenant.orgId, [...envIds], MAX_OPEN_READ],
  );
  const incidents = rows.map((row): BannerIncident => {
    const severity = row['severity'];
    const status = row['status'];
    if (severity !== 'warning' && severity !== 'critical') throw new FoundationError('overview: unknown incident severity');
    if (status !== 'triggered' && status !== 'acknowledged') throw new FoundationError('overview: an open incident has another status');
    return {
      id: str(row['id'], 'incident id'),
      number: Number(row['number']),
      serviceId: uuidOrNull(row['root_service_id']),
      envId: str(row['env_id'], 'incident environment'),
      severity,
      status,
      startedAt: dateOf(row['started_at'], 'started_at'),
      title: str(row['title'], 'incident title'),
      ackedAt: dateOrNull(row['acked_at'], 'acked_at'),
      ackedBy: uuidOrNull(row['acked_by']),
      groupedInto: uuidOrNull(row['grouped_into']),
    };
  });
  const envsOf = await serviceEnvs([...new Set(incidents.flatMap((i) => (i.serviceId === null ? [] : [i.serviceId])))]);
  return incidents.filter((incident) => seesIncident(subject, incident, incident.serviceId === null ? undefined : envsOf.get(incident.serviceId), companyEnvIds));
}

/** An incident named as a group root: its service and environment. */
export interface RootIncident {
  readonly serviceId: string;
  readonly envId: string;
}

/** The root service and environment of every incident named as a group root, by incident id (roots without a service are left out). */
export async function readRootServices(tenant: Tenant, incidentIds: readonly string[]): Promise<Map<string, RootIncident>> {
  const out = new Map<string, RootIncident>();
  if (incidentIds.length === 0) return out;
  const rows = await tenant.query(
    `SELECT id::text AS id, root_service_id::text AS root_service_id, env_id::text AS env_id FROM public.incidents WHERE org_id = $1 AND id = ANY ($2::uuid[])`,
    [tenant.orgId, [...incidentIds]],
  );
  for (const row of rows) {
    const serviceId = uuidOrNull(row['root_service_id']);
    if (serviceId !== null) out.set(str(row['id'], 'incident id'), { serviceId, envId: str(row['env_id'], 'incident environment') });
  }
  return out;
}

/** Names of members of the company (only members: the policy of users shows those, and the membership is asked as well). */
export async function readMemberNames(tenant: Tenant, userIds: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (userIds.length === 0) return names;
  const { models, transaction } = tenant;
  const members = await models.Membership.findAll({ where: { userId: [...userIds] }, attributes: ['userId'], transaction });
  if (members.length === 0) return names;
  const users = await models.User.findAll({ where: { id: members.map((m) => m.userId) }, attributes: ['id', 'name'], transaction });
  for (const user of users) if (typeof user.name === 'string' && user.name !== '') names.set(user.id, fit(user.name, 200));
  return names;
}

/** Text cut to `max` characters (code points), never in the middle of a pair. */
export function fit(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

// ---------------------------------------------------------------- checks of the services

export interface CheckSummary {
  readonly checks: number;
  readonly kinds: readonly CheckKind[];
  /** Cloud locations, sorted. */
  readonly regions: readonly string[];
  /** Agents named by `agent:<id>`, sorted. */
  readonly agentIds: readonly string[];
}

const AGENT = /^agent:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const REGION = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Kinds in the order of CHECK_KINDS, locations split into cloud regions and agents (anything else is left out). */
export function summaryOf(checks: number, kinds: readonly string[], locations: readonly string[]): CheckSummary {
  const regions = new Set<string>();
  const agents = new Set<string>();
  for (const location of locations) {
    const agent = AGENT.exec(location);
    if (agent?.[1] !== undefined) agents.add(agent[1].toLowerCase());
    else if (REGION.test(location)) regions.add(location);
  }
  return { checks, kinds: CHECK_KINDS.filter((k) => kinds.includes(k)), regions: [...regions].sort(), agentIds: [...agents].sort() };
}

/** Per service: its checks that run in an environment shown (own list null, or meeting the environments shown). */
export async function readCheckSummaries(tenant: Tenant, serviceIds: readonly string[], envIds: readonly string[]): Promise<Map<string, CheckSummary>> {
  const out = new Map<string, CheckSummary>();
  if (serviceIds.length === 0 || envIds.length === 0) return out;
  const rows = await tenant.query(
    `SELECT c.service_id::text AS service_id, count(DISTINCT c.id)::bigint AS checks, array_agg(DISTINCT c.kind) AS kinds,
            array_remove(array_agg(DISTINCT loc), NULL) AS locations
       FROM public.checks AS c LEFT JOIN LATERAL unnest(c.run_from) AS loc ON true
      WHERE c.org_id = $1 AND c.service_id = ANY ($2::uuid[]) AND (c.env_ids IS NULL OR c.env_ids && $3::uuid[])
      GROUP BY c.service_id`,
    [tenant.orgId, [...serviceIds], [...envIds]],
  );
  for (const row of rows) out.set(str(row['service_id'], 'service id'), summaryOf(countOf(row['checks']), texts(row['kinds'], 'kinds'), texts(row['locations'], 'locations')));
  return out;
}

/** Names of the agents that still exist. */
export async function readAgentNames(tenant: Tenant, agentIds: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (agentIds.length === 0) return out;
  const rows = await tenant.query(`SELECT id::text AS id, name FROM public.agents WHERE org_id = $1 AND id = ANY ($2::uuid[])`, [tenant.orgId, [...agentIds]]);
  for (const row of rows) out.set(str(row['id'], 'agent id'), str(row['name'], 'agent name'));
  return out;
}

// ---------------------------------------------------------------- strips, MTTA, certificates, SLO

/** Daily counts per service since `from` (a UTC midnight) in the environments shown. */
export async function readServiceDays(tenant: Tenant, serviceIds: readonly string[], envIds: readonly string[], from: Date): Promise<Map<string, DayCount[]>> {
  const out = new Map<string, DayCount[]>();
  if (serviceIds.length === 0 || envIds.length === 0) return out;
  const rows = await tenant.query(
    `SELECT c.service_id::text AS service_id, r.bucket AS day, sum(r.total - r.no_data)::bigint AS valid, sum(r.failed)::bigint AS failed
       FROM public.uptime_daily_of_org AS r JOIN public.checks AS c ON c.org_id = r.org_id AND c.id = r.check_id
      WHERE r.org_id = $1 AND c.service_id = ANY ($2::uuid[]) AND r.env_id = ANY ($3::uuid[]) AND r.bucket >= $4
      GROUP BY c.service_id, r.bucket`,
    [tenant.orgId, [...serviceIds], [...envIds], from],
  );
  for (const row of rows) {
    const id = str(row['service_id'], 'service id');
    const list = out.get(id) ?? [];
    list.push({ day: dateOf(row['day'], 'bucket').getTime(), valid: countOf(row['valid']), failed: countOf(row['failed']) });
    out.set(id, list);
  }
  return out;
}

/**
 * Mean seconds from start to acknowledgement of the incidents of the environments shown that started since `since` and were
 * acknowledged; for a limited member only those objectView shows (an incident of a service whose environment the service still has).
 */
export async function readMtta(tenant: Tenant, envIds: readonly string[], since: Date, limited: boolean, countsMaintenance: boolean): Promise<number | null> {
  if (envIds.length === 0) return null;
  const rows = await tenant.query(
    `SELECT avg(greatest(0, extract(epoch FROM (i.acked_at - i.started_at))))::float8 AS mtta
       FROM public.incidents AS i
      WHERE i.org_id = $1 AND i.env_id = ANY ($2::uuid[]) AND i.started_at >= $3 AND i.acked_at IS NOT NULL
        AND ($4::boolean OR i.maintenance = false)
        AND (NOT $5::boolean OR i.root_service_id IS NULL
             OR EXISTS (SELECT 1 FROM public.service_envs AS se WHERE se.org_id = i.org_id AND se.service_id = i.root_service_id AND se.env_id = i.env_id))`,
    [tenant.orgId, [...envIds], since, countsMaintenance, limited],
  );
  const value = rows[0]?.['mtta'];
  if (value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new FoundationError('overview: mtta is not a duration');
  return Math.round(n);
}

/** The last certificate result of a (check, environment) pair: the service of the check, when, and the days left it reported then. */
export interface CertificateLook {
  readonly serviceId: string;
  readonly at: Date;
  readonly daysLeft: number;
}

/** Days left of a certificate counted on to `now` (fractional). */
const daysLeftNow = (look: CertificateLook, now: Date): number => look.daysLeft - (now.getTime() - look.at.getTime()) / DAY_MS;

/** Certificates whose days left, counted on to `now`, are at most `days` (an expired one too). */
export function expiringCount(looks: readonly CertificateLook[], now: Date, days: number): number {
  return looks.filter((look) => daysLeftNow(look, now) <= days).length;
}

/** Per service: whole days left (rounded down, negative once expired) of its certificate that expires first, counted on to `now`. */
export function daysLeftByService(looks: readonly CertificateLook[], now: Date): Map<string, number> {
  const out = new Map<string, number>();
  for (const look of looks) {
    const days = Math.floor(daysLeftNow(look, now));
    const seen = out.get(look.serviceId);
    if (seen === undefined || days < seen) out.set(look.serviceId, days);
  }
  return out;
}

/**
 * The last result with a number of days left of every SSL check of the services shown in every environment shown where it runs
 * (the service has the environment, and the own list of the check names it or is null), not older than `since`.
 */
export async function readCertificates(tenant: Tenant, serviceIds: readonly string[], envIds: readonly string[], since: Date): Promise<CertificateLook[]> {
  if (serviceIds.length === 0 || envIds.length === 0) return [];
  const rows = await tenant.query(
    `SELECT c.service_id::text AS service_id, r.time, r.days_left
       FROM public.checks AS c
       CROSS JOIN unnest($3::uuid[]) AS shown_env
       CROSS JOIN LATERAL (
         SELECT x.time, x.payload->'details'->>'days_left' AS days_left
           FROM public.check_results_of_org AS x
          WHERE x.org_id = c.org_id AND x.check_id = c.id AND x.env_id = shown_env AND x.time >= $4
            AND jsonb_typeof(x.payload->'details'->'days_left') = 'number'
          ORDER BY x.time DESC LIMIT 1
       ) AS r
      WHERE c.org_id = $1 AND c.kind = 'ssl' AND c.service_id = ANY ($2::uuid[]) AND (c.env_ids IS NULL OR shown_env = ANY (c.env_ids))
        AND EXISTS (SELECT 1 FROM public.service_envs AS se WHERE se.org_id = c.org_id AND se.service_id = c.service_id AND se.env_id = shown_env)
      LIMIT $5`,
    [tenant.orgId, [...serviceIds], [...envIds], since, MAX_SSL_PAIRS],
  );
  return rows.flatMap((row) => {
    const daysLeft = Number(row['days_left']);
    return Number.isFinite(daysLeft) ? [{ serviceId: str(row['service_id'], 'service id'), at: dateOf(row['time'], 'result time'), daysLeft }] : [];
  });
}

/** The usual response time of a service and its slow answers (milliseconds), null without an answer with a latency. */
export interface UsualLatency {
  readonly usual: number | null;
  readonly slow: number | null;
}

/**
 * Per service: the median and the p95 latency of the UTC days since `from` (a UTC midnight) of its checks in the environments shown
 * (T-553, SV1/SV2 "обычно", "медленные ответы до"). One statement for every service: the daily histograms (uptime_daily, the same
 * histogram as the hourly aggregate, results with a latency only, T-323) are added up per service and bucket in the database, and only
 * the buckets that hold an answer come back, so the answer is a few rows per service. The cap of a percentile is the slowest answer of
 * the same days. Days, not hours: on a company of 1000 services and 3000 checks in two environments the hourly rows of 7 days (1M wide
 * rows) took 16 s, the daily ones 1 s (T-553 query plan).
 */
export async function readUsualLatency(tenant: Tenant, serviceIds: readonly string[], envIds: readonly string[], from: Date): Promise<Map<string, UsualLatency>> {
  const out = new Map<string, UsualLatency>();
  if (serviceIds.length === 0 || envIds.length === 0) return out;
  const rows = await tenant.query(
    // No column list after the alias (the SQL guard refuses a name before "("): the count is bin.bin, its place bin.ordinality.
    `SELECT c.service_id::text AS service_id, bin.ordinality::int AS i, sum(bin.bin)::float8 AS n, max(h.latency_max)::float8 AS peak
       FROM public.uptime_daily_of_org AS h
       JOIN public.checks AS c ON c.org_id = h.org_id AND c.id = h.check_id
       CROSS JOIN LATERAL unnest(h.latency_histogram) WITH ORDINALITY AS bin
      WHERE h.org_id = $1 AND h.bucket >= $2 AND h.env_id = ANY ($3::uuid[]) AND c.service_id = ANY ($4::uuid[]) AND bin.bin > 0
      GROUP BY c.service_id, bin.ordinality`,
    [tenant.orgId, from, [...envIds], [...serviceIds]],
  );
  const added = new Map<string, { histogram: number[]; peak: number | null }>();
  for (const row of rows) {
    const id = str(row['service_id'], 'service id');
    const index = Number(row['i']) - 1; // ORDINALITY counts from 1, the histogram from 0 (the bucket below 0)
    const count = Number(row['n']);
    if (!Number.isInteger(index) || index < 0 || !Number.isFinite(count)) throw new FoundationError('overview: a latency bucket is broken');
    const entry = added.get(id) ?? { histogram: [], peak: null };
    entry.histogram[index] = count;
    const peak = row['peak'];
    if (peak !== null && peak !== undefined && Number.isFinite(Number(peak))) entry.peak = Math.max(entry.peak ?? 0, Number(peak));
    added.set(id, entry);
  }
  for (const [id, { histogram, peak }] of added) {
    const dense = Array.from(histogram, (n) => n ?? 0);
    out.set(id, { usual: percentileOf(dense, 0.5, peak), slow: percentileOf(dense, 0.95, peak) });
  }
  return out;
}

/** The strictest target (percent) of the SLOs that name a service shown; null without one. */
export async function readSloTarget(tenant: Tenant, serviceIds: readonly string[]): Promise<number | null> {
  if (serviceIds.length === 0) return null;
  const rows = await tenant.query(`SELECT max(target)::float8 AS target FROM public.slos WHERE org_id = $1 AND service_ids && $2::uuid[]`, [tenant.orgId, [...serviceIds]]);
  const value = rows[0]?.['target'];
  if (value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new FoundationError('overview: an SLO target is not a percent');
  return n;
}
