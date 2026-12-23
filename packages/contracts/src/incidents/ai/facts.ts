// The data of ONE incident that a model may see (BUSINESS_LOGIC 11: "the model sees only the data of this incident"), read in the
// transaction of its company with the caller's query function (the API's tenant query or the worker's; this package has no database
// client). Shared by the summary (apps/worker/src/ai) and the postmortem draft (apps/api/src/modules/incidents), so the two never differ.
//
// What goes in: the incident (number, title, severity, status, times, level), its environment name, its root service (name, type) and
// root check (kind), its timeline (event type, time, "person" or "system", and per type a few fields: a note's text, a status page
// message, a deploy version, a reason, a level), its grouped alerts (service and check kind, times, count), the last failures of its
// root check inside the incident (time, location, HTTP status, latency, error text) and the deploys linked to it ("possibly caused by
// deploy X", BUSINESS_LOGIC 10). Free text is cleaned by `scrub` (no e-mails, phones, credentials, opaque keys).
// What never goes in: ids of people (acked_by, actor ids), who deployed (deploys.deployed_by), check configs (they hold secret references
// and headers), any other incident. Similar incidents are only SOURCES for the reader of the summary (ids and numbers), never prompt data.
import { type AiSource, LIMITS } from './model.ts';
import { label, scrub } from './scrub.ts';

export type Query = (sql: string, values?: readonly unknown[]) => Promise<Record<string, unknown>[]>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FactEvent {
  readonly at: string;
  readonly type: string;
  readonly by: 'person' | 'system';
  readonly text?: string;
  readonly deploy?: string;
  readonly reason?: string;
  readonly state?: string;
  readonly level?: number;
  readonly service?: string;
}

export interface IncidentFacts {
  readonly incident: {
    readonly number: number;
    readonly title: string;
    readonly kind: string;
    readonly severity: string;
    readonly status: string;
    readonly started_at: string;
    readonly acked_at: string | null;
    readonly resolved_at: string | null;
    readonly escalation_level: number;
    readonly environment: string | null;
    readonly service: { readonly name: string; readonly type: string } | null;
    readonly check: string | null;
  };
  readonly events: readonly FactEvent[];
  readonly alerts: readonly { readonly service: string | null; readonly check: string | null; readonly first_at: string; readonly last_at: string; readonly count: number }[];
  readonly failures: readonly { readonly at: string; readonly location: string; readonly status: number | null; readonly latency_ms: number | null; readonly error: string }[];
  readonly deploys: readonly { readonly service: string | null; readonly version: string; readonly at: string }[];
}

/** The facts with what the reader of the result needs besides them (never sent to a model). */
export interface FactsBundle {
  readonly facts: IncidentFacts;
  readonly status: string;
  /** The newest event read (ISO), null: none. */
  readonly eventsAt: string | null;
  /** Root check, linked deploys, similar incidents (when asked): the `sources` of a summary. */
  readonly sources: readonly AiSource[];
}

const iso = (v: unknown): string | null => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  return null;
};
const int = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  return Number.isSafeInteger(n) ? n : null;
};
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

const INCIDENT_SQL = `SELECT i.id, i.number, i.kind, i.title, i.severity, i.status, i.started_at, i.acked_at, i.resolved_at, i.escalation_level,
       i.env_id, i.root_check_id, e.name AS env_name, s.name AS service_name, s.type AS service_type, c.kind AS check_kind
  FROM incidents i
  LEFT JOIN environments e ON e.org_id = i.org_id AND e.id = i.env_id
  LEFT JOIN services s ON s.org_id = i.org_id AND s.id = i.root_service_id
  LEFT JOIN checks c ON c.org_id = i.org_id AND c.id = i.root_check_id
 WHERE i.org_id = $1 AND i.id = $2`;

// The newest events, only the fields used, each cut in SQL (data may be up to 64 KB).
const EVENTS_SQL = `SELECT at, type, actor_id IS NOT NULL AS by_person,
       left(data->>'text', 2000) AS text, left(data->>'message', 2000) AS message, left(data->>'reason', 300) AS reason,
       left(data->>'state', 40) AS state, left(data->>'kind', 40) AS note_kind, left(data->>'deployId', 40) AS deploy_id,
       left(data->>'version', 100) AS version, left(data->>'level', 12) AS level,
       left(coalesce(data->>'serviceId', data->>'service_id'), 40) AS service_id
  FROM incident_events WHERE org_id = $1 AND incident_id = $2 ORDER BY at DESC, id DESC LIMIT $3`;

const ALERTS_SQL = `SELECT a.first_at, a.last_at, a.count, c.kind AS check_kind, s.name AS service_name
  FROM incident_alerts a
  LEFT JOIN checks c ON c.org_id = a.org_id AND c.id = a.check_id
  LEFT JOIN services s ON s.org_id = c.org_id AND s.id = c.service_id
 WHERE a.org_id = $1 AND a.incident_id = $2 ORDER BY a.last_at DESC LIMIT $3`;

const FAILURES_SQL = `SELECT time, location, status, latency_ms, left(error, 2000) AS error FROM check_results_of_org
 WHERE check_id = $1 AND env_id = $2 AND outcome = 'fail' AND time >= $3 AND time <= $4 ORDER BY time DESC LIMIT $5`;

const DEPLOYS_SQL = `SELECT d.id, d.version, d.at, s.name AS service_name FROM deploys d
  LEFT JOIN services s ON s.org_id = d.org_id AND s.id = d.service_id
 WHERE d.org_id = $1 AND d.id = ANY ($2::uuid[]) ORDER BY d.at DESC, d.id DESC LIMIT $3`;

const SERVICES_SQL = `SELECT id, name FROM services WHERE org_id = $1 AND id = ANY ($2::uuid[])`;

const SIMILAR_SQL = `SELECT id, number FROM incidents
 WHERE org_id = $1 AND id <> $2 AND root_check_id = $3 AND env_id = $4 AND started_at >= $5 AND started_at < $6
 ORDER BY started_at DESC, id DESC LIMIT $7`;

/** How far back a similar incident (same root check and environment) may have started. */
export const SIMILAR_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** The failures read start this long before the incident (the rounds that opened it). */
const FAILURE_LEAD_MS = 5 * 60 * 1000;

export interface ReadOptions {
  /** Also list similar incidents as sources (the summary; the draft does not need them). */
  readonly similar: boolean;
  /** The time "now" for an open incident's window (ms). */
  readonly now: number;
}

/** The facts of the incident `incidentId` of company `orgId`, or null when there is no such incident. */
export async function readIncidentFacts(query: Query, orgId: string, incidentId: string, options: ReadOptions): Promise<FactsBundle | null> {
  const row = (await query(INCIDENT_SQL, [orgId, incidentId]))[0];
  if (row === undefined) return null;
  const startedAt = iso(row['started_at']);
  const status = str(row['status']) ?? 'unknown';
  if (startedAt === null) return null;
  const resolvedAt = iso(row['resolved_at']);
  const envId = str(row['env_id']);
  const checkId = str(row['root_check_id']);
  const serviceName = str(row['service_name']);
  const checkKind = str(row['check_kind']);

  const eventRows = (await query(EVENTS_SQL, [orgId, incidentId, LIMITS.events])).reverse();
  const groupedIds = [...new Set(eventRows.flatMap((e) => (e['type'] === 'grouped' && typeof e['service_id'] === 'string' && UUID.test(e['service_id']) ? [e['service_id'].toLowerCase()] : [])))].slice(0, 50);
  const names = new Map<string, string>();
  if (groupedIds.length > 0) {
    for (const s of await query(SERVICES_SQL, [orgId, groupedIds])) if (typeof s['id'] === 'string' && typeof s['name'] === 'string') names.set(s['id'], s['name']);
  }
  const deployIds = [
    ...new Set(eventRows.flatMap((e) => (e['type'] === 'note' && e['note_kind'] === 'possible_deploy' && typeof e['deploy_id'] === 'string' && UUID.test(e['deploy_id']) ? [e['deploy_id'].toLowerCase()] : []))),
  ];
  const events: FactEvent[] = [];
  let eventsAt: string | null = null;
  for (const e of eventRows) {
    const at = iso(e['at']);
    const type = str(e['type']);
    if (at === null || type === null) continue;
    eventsAt = at;
    const base = { at, type, by: e['by_person'] === true ? ('person' as const) : ('system' as const) };
    const level = int(e['level']);
    if (type === 'note' && e['note_kind'] === 'possible_deploy') events.push({ ...base, deploy: scrub(e['version'], 100) });
    else if (type === 'note') events.push({ ...base, text: scrub(e['text'], LIMITS.text) });
    else if (type === 'status_page') events.push({ ...base, text: scrub(e['message'], LIMITS.text), ...(typeof e['state'] === 'string' ? { state: label(e['state'], 40) } : {}) });
    else if (type === 'grouped') {
      const id = typeof e['service_id'] === 'string' ? e['service_id'].toLowerCase() : '';
      events.push({ ...base, ...(names.has(id) ? { service: label(names.get(id), 120) } : {}) });
    } else {
      events.push({
        ...base,
        ...(typeof e['reason'] === 'string' ? { reason: scrub(e['reason'], 200) } : {}),
        ...(level === null ? {} : { level }),
      });
    }
  }

  const alerts = (await query(ALERTS_SQL, [orgId, incidentId, LIMITS.alerts])).flatMap((a) => {
    const first = iso(a['first_at']);
    const last = iso(a['last_at']);
    const count = int(a['count']);
    return first === null || last === null || count === null ? [] : [{ service: str(a['service_name']) === null ? null : label(a['service_name'], 120), check: str(a['check_kind']), first_at: first, last_at: last, count }];
  });

  let failures: IncidentFacts['failures'] = [];
  if (checkId !== null && envId !== null) {
    const from = new Date(Date.parse(startedAt) - FAILURE_LEAD_MS);
    const to = new Date(resolvedAt === null ? options.now : Date.parse(resolvedAt));
    failures = (await query(FAILURES_SQL, [checkId, envId, from, to, LIMITS.failures])).flatMap((f) => {
      const at = iso(f['time']);
      return at === null ? [] : [{ at, location: label(f['location'], 80), status: int(f['status']), latency_ms: int(f['latency_ms']), error: scrub(f['error'], LIMITS.text) }];
    });
  }

  const deployRows = deployIds.length === 0 ? [] : await query(DEPLOYS_SQL, [orgId, deployIds, LIMITS.deploys]);
  const deploys = deployRows.flatMap((d) => {
    const at = iso(d['at']);
    const id = str(d['id']);
    return at === null || id === null ? [] : [{ id, service: str(d['service_name']) === null ? null : label(d['service_name'], 120), version: scrub(d['version'], 100), at }];
  });

  const sources: AiSource[] = [];
  if (checkId !== null && UUID.test(checkId)) sources.push({ kind: 'check', id: checkId, label: label([serviceName, checkKind].filter((s) => s !== null).join(' · ') || 'check', 200) });
  for (const d of deploys) if (UUID.test(d.id)) sources.push({ kind: 'deploy', id: d.id, label: label(d.service === null ? d.version : `${d.service} ${d.version}`, 200) });
  if (options.similar && checkId !== null && envId !== null) {
    const started = Date.parse(startedAt);
    for (const s of await query(SIMILAR_SQL, [orgId, incidentId, checkId, envId, new Date(started - SIMILAR_WINDOW_MS), new Date(started), LIMITS.similar])) {
      const n = int(s['number']);
      if (typeof s['id'] === 'string' && UUID.test(s['id']) && n !== null) sources.push({ kind: 'incident', id: s['id'], label: `INC-${String(n)}` });
    }
  }

  const facts: IncidentFacts = {
    incident: {
      number: int(row['number']) ?? 0,
      title: scrub(row['title'], LIMITS.title),
      kind: str(row['kind']) ?? 'check',
      severity: str(row['severity']) ?? 'critical',
      status,
      started_at: startedAt,
      acked_at: iso(row['acked_at']),
      resolved_at: resolvedAt,
      escalation_level: int(row['escalation_level']) ?? 0,
      environment: str(row['env_name']) === null ? null : label(row['env_name'], 120),
      service: serviceName === null ? null : { name: label(serviceName, 120), type: str(row['service_type']) ?? 'unknown' },
      check: checkKind,
    },
    events,
    alerts,
    failures,
    deploys: deploys.map(({ service, version, at }) => ({ service, version, at })),
  };
  return { facts, status, eventsAt, sources };
}
